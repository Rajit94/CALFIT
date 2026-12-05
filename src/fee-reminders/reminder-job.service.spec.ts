import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeReminderDb } from '../../test/support/fake-reminder-db.js';
import type { Row } from '../../test/support/fake-gym-db.js';
import { WhatsAppSender } from '../whatsapp/whatsapp-sender.js';
import type { WhatsAppProviderName, WhatsAppSendResult, WhatsAppTemplateMessage } from '../whatsapp/whatsapp-sender.js';
import type { ReminderAvailability } from './reminder-availability.service.js';
import { ReminderJobService, isTransientDbError, withRetry, withinWindow } from './reminder-job.service.js';
import { acquireLease } from './reminder-lease.js';
import { ReminderQueueService } from './reminder-queue.service.js';
import { ReminderSendService } from './reminder-send.service.js';

const NOW = new Date('2026-12-04T04:30:00.000Z'); // 10:00 IST, 4 December
const TODAY = '2026-12-04';
const day = (date: string) => new Date(`${date}T00:00:00.000Z`);
const AVAILABLE: ReminderAvailability = {
  available: true,
  templates: {
    FEE_REMINDER_BEFORE: { id: 'tpl-before', name: 'fee_before', language: 'en' },
    FEE_REMINDER_DUE: { id: 'tpl-due', name: 'fee_due', language: 'en' },
    FEE_REMINDER_OVERDUE: { id: 'tpl-overdue', name: 'fee_overdue', language: 'en' },
  },
};

class FakeSender extends WhatsAppSender {
  readonly provider: WhatsAppProviderName = 'console';
  readonly sent: WhatsAppTemplateMessage[] = [];
  isConfigured(): boolean {
    return true;
  }
  async send(message: WhatsAppTemplateMessage): Promise<WhatsAppSendResult> {
    this.sent.push(message);
    return { outcome: 'ACCEPTED', providerMessageId: `prov-${this.sent.length}` };
  }
}

function setup() {
  const db = makeReminderDb();
  const owner = db.seed.user({ name: 'Owner' });
  const sender = new FakeSender();
  const queue = new ReminderQueueService(db.prisma as never);
  const send = new ReminderSendService(db.prisma as never, sender);
  let enabled: unknown = true;
  let availability: ReminderAvailability = AVAILABLE;
  const config = { get: () => enabled };
  const checker = { check: async () => availability };
  const job = new ReminderJobService(db.prisma as never, config as never, checker as never, queue, send);
  const waits: number[] = [];
  const sleep = async (ms: number) => {
    waits.push(ms);
  };
  const tick = (now: Date = NOW) => job.tick(now, { sleep, clock: () => now });

  // A gym with reminders on (unless told otherwise) and one member whose fee is due today.
  const gym = (id: string, over: { enabled?: boolean } = {}) => {
    const g = db.seed.gym({ id, createdById: owner.id });
    db.seed.sub({ gymId: g.id, status: 'TRIAL', monthlyMessageLimit: 1000 });
    db.seed.settings({ gymId: g.id, whatsappEnabled: over.enabled ?? true });
    const user = db.seed.user({ status: 'ACTIVE', deletedAt: null, phoneVerifiedAt: day('2026-10-01'), dateOfBirth: day('1995-05-20') });
    const membership = db.seed.member({ gymId: g.id, userId: user.id, role: 'MEMBER', status: 'ACTIVE', whatsappConsent: true });
    db.seed.fee({ gymId: g.id, gymMemberId: membership.id, dueDate: TODAY });
    return { gym: g, user, membership };
  };
  const setEnabled = (value: unknown) => {
    enabled = value;
  };
  const setAvailability = (value: ReminderAvailability) => {
    availability = value;
  };
  const statuses = (gymId: string) => db.state.logs.filter((l) => l.gymId === gymId).map((l) => l.status);
  return { db, sender, queue, send, job, tick, waits, gym, setEnabled, setAvailability, statuses };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const G1 = '11111111-0000-4000-8000-000000000001';
const G2 = '22222222-0000-4000-8000-000000000002';
const G3 = '33333333-0000-4000-8000-000000000003';

describe('a tick', () => {
  it('queues and sends for every gym with reminders on, and none other, then releases the lease', async () => {
    const { db, sender, tick, gym, statuses } = setup();
    gym(G1);
    gym(G2);
    gym(G3, { enabled: false });

    expect(await tick()).toEqual({ status: 'DONE', gyms: 2, failedGyms: 0, recovered: { unknown: 0, expired: 0 } });
    expect([statuses(G1), statuses(G2), statuses(G3)]).toEqual([['SENT'], ['SENT'], []]);
    expect(sender.sent).toHaveLength(2);
    expect(db.state.locks).toMatchObject([{ name: 'fee_reminders', fenceToken: 1, lockedUntil: null }]);
  });

  it('changes nothing on a second tick the same IST day', async () => {
    const { db, sender, tick, gym } = setup();
    gym(G1);
    await tick();
    const before = db.state.logs.length;
    expect(await tick(new Date(NOW.getTime() + 15 * 60_000))).toMatchObject({ status: 'DONE', gyms: 1, failedGyms: 0 });
    expect([db.state.logs.length, sender.sent.length]).toEqual([before, 1]);
  });

  it('does nothing unless FEE_REMINDERS_JOB_ENABLED is exactly true', async () => {
    for (const value of [false, undefined, 'true', 1]) {
      const { db, tick, gym, setEnabled } = setup();
      gym(G1);
      setEnabled(value);
      expect(await tick()).toEqual({ status: 'DISABLED' });
      expect([db.state.logs.length, db.state.locks.length]).toEqual([0, 0]);
    }
  });

  it('does nothing outside 10:00 to 19:59 IST', async () => {
    const { db, tick, gym } = setup();
    gym(G1);
    expect(await tick(new Date('2026-12-04T04:29:59.000Z'))).toEqual({ status: 'OUTSIDE_WINDOW' }); // 09:59:59 IST
    expect(await tick(new Date('2026-12-04T14:30:00.000Z'))).toEqual({ status: 'OUTSIDE_WINDOW' }); // 20:00 IST
    expect(db.state.logs).toEqual([]);
    expect(await tick(new Date('2026-12-04T14:15:00.000Z'))).toMatchObject({ status: 'DONE' }); // 19:45 IST
  });

  it('does nothing while another instance holds the lease', async () => {
    const { db, tick, gym } = setup();
    gym(G1);
    await acquireLease(db.prisma as never, 'fee_reminders', 'another-instance', 5 * 60_000);
    expect(await tick()).toEqual({ status: 'LEASE_HELD' });
    expect(db.state.logs).toEqual([]);
    expect(db.state.locks[0]?.holder).toBe('another-instance');
  });

  it('queues and sends nothing while reminders are unavailable, and still releases the lease', async () => {
    const { db, tick, gym, setAvailability } = setup();
    gym(G1);
    setAvailability({ available: false, reason: 'TEMPLATES_NOT_APPROVED' });
    expect(await tick()).toEqual({ status: 'UNAVAILABLE', reason: 'TEMPLATES_NOT_APPROVED' });
    expect(db.state.logs).toEqual([]);
    expect(db.state.locks[0]?.lockedUntil).toBeNull();
  });

  it('goes on with the next gym when one fails, and that gym is retried at the next tick', async () => {
    const { queue, tick, gym, statuses } = setup();
    gym(G1);
    gym(G2);
    const original = queue.queueForGym.bind(queue);
    let failOnce = true;
    vi.spyOn(queue, 'queueForGym').mockImplementation(async (gymId, options) => {
      if (gymId === G1 && failOnce) {
        failOnce = false;
        throw new Error('boom');
      }
      return original(gymId, options);
    });

    expect(await tick()).toMatchObject({ status: 'DONE', gyms: 2, failedGyms: 1 });
    expect([statuses(G1), statuses(G2)]).toEqual([[], ['SENT']]);
    expect(await tick(new Date(NOW.getTime() + 15 * 60_000))).toMatchObject({ status: 'DONE', failedGyms: 0 });
    expect(statuses(G1)).toEqual(['SENT']);
  });

  it('stops at once when the lease is lost between gyms', async () => {
    const { db, tick, gym, statuses } = setup();
    gym(G1);
    gym(G2);
    const sendOriginal = db.models.whatsAppMessageLog.updateMany;
    let taken = false;
    db.models.whatsAppMessageLog.updateMany = async (args: Row) => {
      const result = await sendOriginal(args);
      if (!taken && args.data.status === 'SENT') {
        taken = true; // another instance takes the lease over while G1 is finishing
        const lock = db.state.locks[0];
        if (lock) Object.assign(lock, { holder: 'another-instance', fenceToken: lock.fenceToken + 1 });
      }
      return result;
    };

    expect(await tick()).toMatchObject({ status: 'LEASE_LOST', gyms: 1, failedGyms: 0 }); // not counted as a gym failure
    expect([statuses(G1), statuses(G2)]).toEqual([['SENT'], []]);
    expect(db.state.locks[0]?.holder).toBe('another-instance'); // not released: it is not ours any more
  });

  it('checks the lease after each gym, and does not start the next gym once it is lost', async () => {
    const { db, tick, gym, statuses } = setup();
    gym(G1);
    gym(G2);
    const createAudit = db.models.auditLog.create;
    db.models.auditLog.create = async (args: Row) => {
      const row = await createAudit(args);
      if (args.data.action === 'fee_reminders.sent') {
        // G1 is completely done; its lease expires and another instance takes it over before the renewal.
        const lock = db.state.locks[0];
        if (lock) Object.assign(lock, { holder: 'another-instance', fenceToken: lock.fenceToken + 1 });
      }
      return row;
    };
    expect(await tick()).toMatchObject({ status: 'LEASE_LOST', gyms: 1, failedGyms: 0 });
    expect([statuses(G1), statuses(G2)]).toEqual([['SENT'], []]);
  });

  it('recovers stale and expired reminders before queueing', async () => {
    const { db, tick, gym } = setup();
    const { gym: g, membership } = gym(G1);
    db.seed.usage({ gymId: g.id, period: '2026-12', sentCount: 2 });
    const stale = db.seed.log({ gymId: g.id, gymMemberId: membership.id, type: 'FEE_REMINDER_DUE', status: 'SENDING', reminderDate: day('2026-12-03'), queuedAt: new Date(NOW.getTime() - 3_600_000), sentAt: new Date(NOW.getTime() - 20 * 60_000) });
    const old = db.seed.log({ gymId: g.id, gymMemberId: 'someone-else', type: 'FEE_REMINDER_DUE', status: 'QUEUED', reminderDate: day('2026-12-02'), queuedAt: new Date(NOW.getTime() - 2 * 86_400_000) });

    expect(await tick()).toMatchObject({ status: 'DONE', recovered: { unknown: 1, expired: 1 } });
    expect([stale.errorCode, old.errorCode]).toEqual(['UNKNOWN_OUTCOME', 'EXPIRED']);
    const usage = db.state.usage.find((u) => u.gymId === g.id && u.period === '2026-12');
    expect([usage?.sentCount, usage?.failedCount]).toEqual([2, 1]); // +1 queued today, -1 expired; one unknown failure
  });
});

describe('retrying transient database errors', () => {
  const transient = Object.assign(new Error('write conflict'), { code: 'P2034' });

  it('retries up to twice, after 1 s and then 3 s', async () => {
    const waits: number[] = [];
    let calls = 0;
    const step = async () => {
      calls += 1;
      if (calls < 3) throw transient;
      return 'done';
    };
    expect(await withRetry(step, async (ms) => void waits.push(ms))).toBe('done');
    expect([calls, waits]).toEqual([3, [1_000, 3_000]]);
  });

  it('gives up after three attempts, and never retries other errors', async () => {
    const waits: number[] = [];
    let calls = 0;
    await expect(
      withRetry(async () => {
        calls += 1;
        throw transient;
      }, async (ms) => void waits.push(ms)),
    ).rejects.toBe(transient);
    expect([calls, waits]).toEqual([3, [1_000, 3_000]]);

    calls = 0;
    const other = Object.assign(new Error('unique'), { code: 'P2002' });
    await expect(
      withRetry(async () => {
        calls += 1;
        throw other;
      }, async () => undefined),
    ).rejects.toBe(other);
    expect(calls).toBe(1);
  });

  it('a tick retries a gym step after a transient error', async () => {
    const { queue, tick, gym, statuses, waits } = setup();
    gym(G1);
    const original = queue.queueForGym.bind(queue);
    let failures = 1;
    vi.spyOn(queue, 'queueForGym').mockImplementation(async (gymId, options) => {
      if (failures > 0) {
        failures -= 1;
        throw transient;
      }
      return original(gymId, options);
    });
    expect(await tick()).toMatchObject({ status: 'DONE', failedGyms: 0 });
    expect([statuses(G1), waits]).toEqual([['SENT'], [1_000]]);
  });

  it('knows the transient codes', () => {
    expect(['P2028', 'P2034', 'P1001', 'P1017'].map((code) => isTransientDbError({ code }))).toEqual([true, true, true, true]);
    expect([isTransientDbError({ code: 'P2002' }), isTransientDbError(new Error('x')), isTransientDbError(null)]).toEqual([false, false, false]);
  });
});

describe('the IST window', () => {
  it('is 10:00 to 19:59 IST', () => {
    expect(
      ['2026-12-04T04:29:59Z', '2026-12-04T04:30:00Z', '2026-12-04T14:29:59Z', '2026-12-04T14:30:00Z'].map((t) => withinWindow(new Date(t))),
    ).toEqual([false, true, true, false]);
  });
});
