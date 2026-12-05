import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { failure } from '../../test/support/failure.js';
import { makeReminderDb } from '../../test/support/fake-reminder-db.js';
import type { Row } from '../../test/support/fake-gym-db.js';
import { GymAccessService } from '../gyms/gym-access.service.js';
import type { ReminderAvailability } from './reminder-availability.service.js';
import { ReminderPreviewService } from './reminder-preview.service.js';
import { ReminderQueueService } from './reminder-queue.service.js';

const NOW = new Date('2026-12-04T03:00:00.000Z'); // 08:30 IST, 4 December: before today's run
const TODAY = '2026-12-04';
const day = (date: string) => new Date(`${date}T00:00:00.000Z`);
const TEMPLATES = {
  FEE_REMINDER_BEFORE: { id: 'tpl-before', name: 'fee_before', language: 'en' },
  FEE_REMINDER_DUE: { id: 'tpl-due', name: 'fee_due', language: 'en' },
  FEE_REMINDER_OVERDUE: { id: 'tpl-overdue', name: 'fee_overdue', language: 'en' },
};

function setup(options: { enabled?: boolean; limit?: number } = {}) {
  const db = makeReminderDb();
  const owner = db.seed.user({ name: 'Owner' });
  const trainer = db.seed.user({ name: 'Coach' });
  const gym = db.seed.gym({ createdById: owner.id });
  const sub = db.seed.sub({ gymId: gym.id, status: 'TRIAL', monthlyMessageLimit: options.limit ?? 1000 });
  const settings = db.seed.settings({ gymId: gym.id, whatsappEnabled: options.enabled ?? true });
  db.seed.member({ gymId: gym.id, userId: owner.id, role: 'OWNER' });
  db.seed.member({ gymId: gym.id, userId: trainer.id, role: 'TRAINER' });
  let availability: ReminderAvailability = { available: true, templates: TEMPLATES };
  const checker = { check: async () => availability };
  const access = new GymAccessService(db.prisma as never);
  const service = new ReminderPreviewService(db.prisma as never, access, checker as never);
  const queue = new ReminderQueueService(db.prisma as never);
  const member = (over: { user?: Row; member?: Row } = {}) => {
    const user = db.seed.user({ status: 'ACTIVE', deletedAt: null, phoneVerifiedAt: day('2026-10-01'), dateOfBirth: day('1995-05-20'), ...over.user });
    return db.seed.member({ gymId: gym.id, userId: user.id, role: 'MEMBER', status: 'ACTIVE', whatsappConsent: true, ...over.member });
  };
  const fee = (gymMemberId: string, dueDate: string, over: Row = {}) => db.seed.fee({ gymId: gym.id, gymMemberId, dueDate, ...over });
  const setAvailability = (value: ReminderAvailability) => {
    availability = value;
  };
  return { db, gym, sub, settings, owner, trainer, service, queue, member, fee, setAvailability };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the reminder preview', () => {
  it('counts what today\'s run would queue, by type, and why the rest would not be', async () => {
    const { gym, owner, service, member, fee } = setup();
    fee(member().id, '2026-12-07'); // before due
    fee(member().id, TODAY); // due
    fee(member().id, '2026-12-01'); // overdue #1
    fee(member({ member: { whatsappConsent: false } }).id, TODAY);
    fee(member({ user: { dateOfBirth: day('2012-01-01') } }).id, TODAY);

    expect(await service.preview(owner.id, gym.id)).toEqual({
      date: TODAY,
      whatsappEnabled: true,
      available: true,
      unavailableReason: null,
      queuedToday: false,
      wouldQueue: 3,
      byType: { FEE_REMINDER_BEFORE: 1, FEE_REMINDER_DUE: 1, FEE_REMINDER_OVERDUE: 1 },
      skipped: { NO_CONSENT: 1, UNDER_18: 1 },
      usage: { month: '2026-12', limit: 1000, used: 0, remaining: 1000 },
    });
  });

  it('equals what the queue then actually queues, and afterwards reports queuedToday with everything already sent', async () => {
    const { db, gym, owner, service, queue, member, fee } = setup({ limit: 2 });
    fee(member().id, TODAY);
    fee(member().id, '2026-12-01');
    fee(member().id, '2026-12-07');
    const before = await service.preview(owner.id, gym.id);
    expect([before.wouldQueue, before.skipped]).toEqual([2, { QUOTA_EXCEEDED: 1 }]);

    const queued = await queue.queueForGym(gym.id, { now: new Date('2026-12-04T04:30:00.000Z'), templates: TEMPLATES });
    expect(queued).toEqual({ status: 'QUEUED', queued: before.wouldQueue, skipped: before.skipped });

    const after = await service.preview(owner.id, gym.id);
    expect(after).toMatchObject({ queuedToday: true, wouldQueue: 0, skipped: { ALREADY_SENT: 2, QUOTA_EXCEEDED: 1 } });
    expect(after.usage).toEqual({ month: '2026-12', limit: 2, used: 2, remaining: 0 });
    expect(db.state.logs).toHaveLength(2);
  });

  it('plans as if reminders were on while they are off, and says they are off', async () => {
    const { gym, owner, service, member, fee } = setup({ enabled: false });
    fee(member().id, TODAY);
    expect(await service.preview(owner.id, gym.id)).toMatchObject({ whatsappEnabled: false, wouldQueue: 1, skipped: {} });
  });

  it('still counts gym reasons: suspended or read-only gyms would queue nothing', async () => {
    const { gym, sub, owner, service, member, fee } = setup();
    fee(member().id, TODAY);
    sub.status = 'READ_ONLY';
    expect(await service.preview(owner.id, gym.id)).toMatchObject({ wouldQueue: 0, skipped: { GYM_NOT_ALLOWED: 1 } });
  });

  it('reports why reminders are unavailable', async () => {
    const { gym, owner, service, setAvailability } = setup();
    setAvailability({ available: false, reason: 'PROVIDER_UNAVAILABLE' });
    expect(await service.preview(owner.id, gym.id)).toMatchObject({ available: false, unavailableReason: 'PROVIDER_UNAVAILABLE' });
  });

  it('writes nothing and takes no lock, even without a settings row (the defaults apply)', async () => {
    const { db, gym, settings, owner, service, member, fee } = setup();
    db.state.settings.splice(db.state.settings.indexOf(settings), 1);
    fee(member().id, '2026-12-07'); // matches the default 3 days before
    const audits = db.state.audits.length;

    expect(await service.preview(owner.id, gym.id)).toMatchObject({ whatsappEnabled: false, wouldQueue: 1 });
    expect(db.state.settings.filter((s) => s.gymId === gym.id)).toEqual([]);
    expect([db.state.logs.length, db.state.usage.length, db.state.audits.length]).toEqual([0, 0, audits]);
    expect(db.control.rawCalls).toEqual([]);
  });

  it('is for the gym owner only', async () => {
    const { gym, trainer, service } = setup();
    expect((await failure(service.preview(trainer.id, gym.id))).status).toBe(403);
  });
});
