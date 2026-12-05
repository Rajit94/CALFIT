import { describe, expect, it } from 'vitest';
import { FakeUniqueError } from '../../test/support/fake-gym-db.js';
import { makeReminderDb } from '../../test/support/fake-reminder-db.js';
import type { Row } from '../../test/support/fake-gym-db.js';
import {
  FEE_REMINDERS_QUEUED_ACTION,
  REMINDER_QUEUE_TX_OPTIONS,
  ReminderAllowanceChangedError,
  ReminderQueueService,
  candidateDueDates,
} from './reminder-queue.service.js';

const NOW = new Date('2026-12-04T04:30:00.000Z'); // 10:00 IST, 4 December
const TODAY = '2026-12-04';
const TEMPLATES = {
  FEE_REMINDER_BEFORE: { id: 'tpl-before' },
  FEE_REMINDER_DUE: { id: 'tpl-due' },
  FEE_REMINDER_OVERDUE: { id: 'tpl-overdue' },
};
const day = (date: string) => new Date(`${date}T00:00:00.000Z`);

function setup(options: { enabled?: boolean; limit?: number } = {}) {
  const db = makeReminderDb();
  const owner = db.seed.user({ name: 'Owner' });
  const gym = db.seed.gym({ createdById: owner.id });
  const sub = db.seed.sub({ gymId: gym.id, status: 'TRIAL', monthlyMessageLimit: options.limit ?? 1000 });
  const settings = db.seed.settings({ gymId: gym.id, whatsappEnabled: options.enabled ?? true });
  db.seed.member({ gymId: gym.id, userId: owner.id, role: 'OWNER' });
  const service = new ReminderQueueService(db.prisma as never);

  // An adult member with an active account, a verified phone and WhatsApp consent, unless overridden.
  const member = (over: { user?: Row; member?: Row } = {}) => {
    const user = db.seed.user({
      status: 'ACTIVE',
      deletedAt: null,
      phoneVerifiedAt: new Date('2026-10-01T00:00:00.000Z'),
      dateOfBirth: day('1995-05-20'),
      ...over.user,
    });
    const membership = db.seed.member({ gymId: gym.id, userId: user.id, role: 'MEMBER', status: 'ACTIVE', whatsappConsent: true, ...over.member });
    return { user, membership };
  };
  const fee = (gymMemberId: string, dueDate: string, over: Row = {}) => db.seed.fee({ gymId: gym.id, gymMemberId, dueDate, ...over });
  const queue = (now: Date = NOW) => service.queueForGym(gym.id, { now, templates: TEMPLATES });
  const summaries = () => db.state.audits.filter((a) => a.action === FEE_REMINDERS_QUEUED_ACTION);
  const usage = (period = '2026-12') => db.state.usage.find((u) => u.gymId === gym.id && u.period === period)?.sentCount;
  return { db, gym, sub, settings, service, member, fee, queue, summaries, usage };
}

describe('queueing a gym\'s reminders for an IST day', () => {
  it('queues one row per reminder, reserves the allowance and writes one counts-only summary, together', async () => {
    const { db, gym, member, fee, queue, summaries, usage } = setup();
    const asha = member();
    const ravi = member();
    const meena = member();
    const before = fee(asha.membership.id, '2026-12-07'); // default: 3 days before
    const due = fee(ravi.membership.id, TODAY);
    const overdue = fee(meena.membership.id, '2026-12-01', { amountPaid: 400, status: 'PARTIAL' }); // 3 days late: overdue #1

    expect(await queue()).toEqual({ status: 'QUEUED', queued: 3, skipped: {} });

    const row = (feeId: string) => db.state.logs.find((l) => l.memberFeeId === feeId);
    expect(row(before.id)).toMatchObject({
      gymId: gym.id,
      gymMemberId: asha.membership.id,
      memberFeeId: before.id,
      templateId: 'tpl-before',
      toPhone: asha.user.phone,
      type: 'FEE_REMINDER_BEFORE',
      category: 'UTILITY',
      status: 'QUEUED',
      dedupeKey: `fee:${before.id}:BEFORE:2026-12-07`,
      reminderDate: day(TODAY),
      queuedAt: NOW,
    });
    expect(row(due.id)).toMatchObject({ type: 'FEE_REMINDER_DUE', templateId: 'tpl-due', dedupeKey: `fee:${due.id}:DUE:${TODAY}` });
    expect(row(overdue.id)).toMatchObject({
      type: 'FEE_REMINDER_OVERDUE',
      templateId: 'tpl-overdue',
      dedupeKey: `fee:${overdue.id}:OVERDUE1:2026-12-01`,
    });
    expect(db.state.logs).toHaveLength(3);
    expect(usage()).toBe(3);

    const [summary, ...more] = summaries();
    expect(more).toHaveLength(0);
    expect(summary).toMatchObject({
      actorId: null,
      gymId: gym.id,
      entityType: 'fee_reminders',
      entityId: gym.id,
      metadata: { date: TODAY, queued: 3, skipped: {} },
      createdAt: NOW,
    });
    // No phone numbers, names or amounts anywhere in the audit row.
    const text = JSON.stringify(summary?.metadata);
    for (const secret of [asha.user.phone, ravi.user.phone, 'Test User', '1000', '400']) expect(text.includes(secret)).toBe(false);
  });

  it('adds to this IST month\'s usage row, and starts a new row in a new IST month', async () => {
    const { db, gym, member, fee, queue, usage } = setup();
    db.seed.usage({ gymId: gym.id, period: '2026-12', sentCount: 10 });
    db.seed.usage({ gymId: gym.id, period: '2026-11', sentCount: 1000 }); // last month is full
    fee(member().membership.id, TODAY);
    await queue();
    expect(usage('2026-12')).toBe(11);

    fee(member().membership.id, '2027-01-01');
    await queue(new Date('2026-12-31T18:30:00.000Z')); // 00:00 IST, 1 January
    expect(usage('2027-01')).toBe(1);
    expect(usage('2026-12')).toBe(11);
  });

  it('takes the reminder lock first, after the guard, and never locks the gyms row', async () => {
    const { db, gym, member, fee, service } = setup();
    fee(member().membership.id, TODAY);
    const order: string[] = [];
    await service.queueForGym(gym.id, {
      now: NOW,
      templates: TEMPLATES,
      guard: async () => {
        order.push('guard');
        expect(db.control.rawCalls).toEqual([]);
      },
    });
    const calls = db.control.rawCalls;
    expect(order).toEqual(['guard']);
    expect(calls[0]).toContain('INSERT INTO "gym_reminder_settings"');
    expect(calls[1]).toContain('FROM "gym_reminder_settings"');
    expect(calls[1]).toContain('FOR UPDATE');
    expect(calls[2]).toContain('INSERT INTO "gym_message_usage"');
    expect(calls).toHaveLength(3);
    expect(calls.some((c) => c.includes('"gyms"'))).toBe(false);
  });

  it('runs in one transaction with longer time limits', async () => {
    const { db, member, fee, queue } = setup();
    fee(member().membership.id, TODAY);
    const seen: unknown[] = [];
    const original = db.prisma.$transaction;
    db.prisma.$transaction = (fn, options) => {
      seen.push(options);
      return original(fn, options);
    };
    await queue();
    expect(seen).toEqual([REMINDER_QUEUE_TX_OPTIONS]);
  });
});

describe('once per gym per IST day', () => {
  it('queues nothing more once a summary for the IST day is committed, even after a settings change', async () => {
    const { db, settings, member, fee, queue } = setup();
    fee(member().membership.id, TODAY);
    expect((await queue()).status).toBe('QUEUED');
    settings.remindBeforeDays = 2;
    fee(member().membership.id, '2026-12-06'); // would match the new setting
    expect(await queue(new Date('2026-12-04T18:29:59.000Z'))).toEqual({ status: 'ALREADY_DONE' }); // 23:59:59 IST
    expect(db.state.logs).toHaveLength(1);
    expect(db.state.audits.filter((a) => a.action === FEE_REMINDERS_QUEUED_ACTION)).toHaveLength(1);
  });

  it('runs again on the next IST day', async () => {
    const { member, fee, queue } = setup();
    fee(member().membership.id, TODAY);
    fee(member().membership.id, '2026-12-05');
    expect((await queue()).status).toBe('QUEUED');
    expect(await queue(new Date('2026-12-04T18:30:00.000Z'))).toEqual({ status: 'QUEUED', queued: 1, skipped: {} }); // 00:00 IST
  });

  it('never queues the same fee and slot twice, even when settings move a fee into the same slot on another day', async () => {
    const { db, settings, member, fee, queue } = setup();
    const f = fee(member().membership.id, '2026-12-07');
    expect(await queue()).toMatchObject({ status: 'QUEUED', queued: 1 }); // 3 days before
    settings.remindBeforeDays = 2;
    expect(await queue(new Date('2026-12-05T04:30:00.000Z'))).toEqual({ status: 'NOTHING_QUEUED', skipped: { ALREADY_SENT: 1 } });
    expect(db.state.logs.map((l) => l.dedupeKey)).toEqual([`fee:${f.id}:BEFORE:2026-12-07`]);
  });

  it('writes nothing when nothing is queued, so a later run the same IST day can still queue', async () => {
    const { db, member, fee, queue, summaries, usage } = setup();
    const late = member({ member: { whatsappConsent: false } });
    fee(late.membership.id, TODAY);
    expect(await queue()).toEqual({ status: 'NOTHING_QUEUED', skipped: { NO_CONSENT: 1 } });
    expect([db.state.logs.length, summaries().length, usage()]).toEqual([0, 0, undefined]);

    late.membership.whatsappConsent = true; // consent given later the same IST day
    expect(await queue(new Date('2026-12-04T10:00:00.000Z'))).toMatchObject({ status: 'QUEUED', queued: 1 });
  });
});

describe('who and what is reminded', () => {
  it('counts every recipient reason, and ignores paid, waived and non-matching fees and inactive memberships', async () => {
    const { db, gym, member, fee, queue } = setup();
    fee(member({ member: { whatsappConsent: false } }).membership.id, TODAY);
    fee(member({ user: { phoneVerifiedAt: null } }).membership.id, TODAY);
    fee(member({ user: { status: 'SUSPENDED' } }).membership.id, TODAY);
    fee(member({ user: { dateOfBirth: null } }).membership.id, TODAY);
    fee(member({ user: { dateOfBirth: day('2010-01-01') } }).membership.id, TODAY); // 16
    const imported = db.seed.member({ gymId: gym.id, userId: null, invitedPhone: '+919000000009', role: 'MEMBER', status: 'ACTIVE', whatsappConsent: true });
    fee(imported.id, TODAY);
    const ok = member();
    fee(ok.membership.id, TODAY, { amount: 500, amountPaid: 500, status: 'PAID' });
    fee(ok.membership.id, TODAY, { status: 'WAIVED' });
    fee(ok.membership.id, '2026-12-05'); // matches no slot today
    fee(member({ member: { status: 'REMOVED' } }).membership.id, TODAY);
    fee(member({ member: { role: 'TRAINER' } }).membership.id, TODAY);

    expect(await queue()).toEqual({
      status: 'NOTHING_QUEUED',
      skipped: { NO_ACCOUNT: 1, NO_CONSENT: 1, ACCOUNT_INACTIVE: 1, PHONE_NOT_VERIFIED: 1, NO_DATE_OF_BIRTH: 1, UNDER_18: 1 },
    });
    expect(db.state.logs).toHaveLength(0);
  });

  it('does not remind a fee that is fully paid even if its stored status still says PENDING', async () => {
    const { db, member, fee, queue } = setup();
    fee(member().membership.id, TODAY, { amount: 1000, amountPaid: 1000, status: 'PENDING' });
    expect(await queue()).toEqual({ status: 'NOTHING_QUEUED', skipped: {} });
    expect(db.state.logs).toHaveLength(0);
  });

  it('sends one reminder per membership per IST day, overdue first, and respects a slot already used today', async () => {
    const { db, gym, member, fee, queue } = setup();
    const a = member();
    fee(a.membership.id, TODAY);
    const late = fee(a.membership.id, '2026-12-01');
    const b = member();
    fee(b.membership.id, TODAY);
    db.seed.log({ gymId: gym.id, gymMemberId: b.membership.id, reminderDate: day(TODAY), dedupeKey: 'fee:other:DUE:2026-12-04', type: 'FEE_REMINDER_DUE' });

    expect(await queue()).toEqual({ status: 'QUEUED', queued: 1, skipped: { MEMBER_DAILY_LIMIT: 2 } });
    expect(db.state.logs.filter((l) => l.status === 'QUEUED').map((l) => l.memberFeeId)).toEqual([late.id]);
  });

  it('fills the monthly allowance in priority order and counts the rest', async () => {
    const { member, fee, queue, usage } = setup({ limit: 2 });
    fee(member().membership.id, '2026-12-07');
    fee(member().membership.id, TODAY);
    fee(member().membership.id, '2026-12-01');
    expect(await queue()).toEqual({ status: 'QUEUED', queued: 2, skipped: { QUOTA_EXCEEDED: 1 } });
    expect(usage()).toBe(2);
  });

  it('queues nothing and writes nothing at the monthly limit', async () => {
    const { db, gym, member, fee, queue, summaries, usage } = setup({ limit: 5 });
    db.seed.usage({ gymId: gym.id, period: '2026-12', sentCount: 5 });
    fee(member().membership.id, TODAY);
    expect(await queue()).toEqual({ status: 'NOTHING_QUEUED', skipped: { QUOTA_EXCEEDED: 1 } });
    expect([db.state.logs.length, summaries().length, usage()]).toEqual([0, 0, 5]);
  });

  it('queues nothing for a gym that is not enabled, suspended, read-only or without a subscription', async () => {
    for (const change of [
      (s: ReturnType<typeof setup>) => (s.settings.whatsappEnabled = false),
      (s: ReturnType<typeof setup>) => (s.gym.status = 'SUSPENDED'),
      (s: ReturnType<typeof setup>) => (s.sub.status = 'READ_ONLY'),
      (s: ReturnType<typeof setup>) => s.db.state.subs.splice(s.db.state.subs.indexOf(s.sub), 1),
    ]) {
      const s = setup();
      s.fee(s.member().membership.id, TODAY);
      change(s);
      const result = await s.queue();
      expect(result.status).toBe('NOTHING_QUEUED');
      expect([s.db.state.logs.length, s.summaries().length, s.usage()]).toEqual([0, 0, undefined]);
    }
  });

  it('creates a missing settings row with reminders off, and so queues nothing', async () => {
    const { db, gym, settings, member, fee, queue } = setup();
    db.state.settings.splice(db.state.settings.indexOf(settings), 1);
    fee(member().membership.id, TODAY);
    expect(await queue()).toEqual({ status: 'NOTHING_QUEUED', skipped: { GYM_NOT_ENABLED: 1 } });
    expect(db.state.settings.filter((s) => s.gymId === gym.id)).toMatchObject([{ whatsappEnabled: false }]);
  });
});

describe('all or nothing', () => {
  it('rolls the whole gym back when any write fails, and a retry the same IST day succeeds', async () => {
    const { db, member, fee, queue, summaries, usage } = setup();
    fee(member().membership.id, TODAY);
    db.control.failAuditAction = FEE_REMINDERS_QUEUED_ACTION;
    await expect(queue()).rejects.toThrow('audit insert failed');
    expect([db.state.logs.length, summaries().length, usage()]).toEqual([0, 0, undefined]);

    db.control.failAuditAction = null;
    expect(await queue()).toMatchObject({ status: 'QUEUED', queued: 1 });
    expect([db.state.logs.length, summaries().length, usage()]).toEqual([1, 1, 1]);
  });

  it('rolls back on a unique violation (a reminder inserted by someone else meanwhile)', async () => {
    const { db, member, fee, queue, summaries } = setup();
    const m = member();
    fee(m.membership.id, TODAY);
    const original = db.models.whatsAppMessageLog.createMany;
    db.models.whatsAppMessageLog.createMany = async () => {
      throw new FakeUniqueError();
    };
    await expect(queue()).rejects.toThrow('Unique constraint failed');
    expect([db.state.logs.length, summaries().length, db.state.usage.length]).toEqual([0, 0, 0]);
    db.models.whatsAppMessageLog.createMany = original;
    expect(await queue()).toMatchObject({ status: 'QUEUED', queued: 1 });
  });

  it('refuses to pass the monthly limit if the counter grew meanwhile, and rolls back', async () => {
    const { db, gym, member, fee, queue, summaries, usage } = setup({ limit: 3 });
    const row = db.seed.usage({ gymId: gym.id, period: '2026-12', sentCount: 1 });
    fee(member().membership.id, TODAY);
    fee(member().membership.id, '2026-12-01');
    db.control.beforeReserve = () => {
      row.sentCount = 2; // someone else used one
    };
    await expect(queue()).rejects.toBeInstanceOf(ReminderAllowanceChangedError);
    expect([db.state.logs.length, summaries().length, usage()]).toEqual([0, 0, 1]);
  });

  it('writes nothing and takes no lock when the guard refuses', async () => {
    const { db, gym, member, fee, service } = setup();
    fee(member().membership.id, TODAY);
    const refused = service.queueForGym(gym.id, {
      now: NOW,
      templates: TEMPLATES,
      guard: async () => {
        throw new Error('lease lost');
      },
    });
    await expect(refused).rejects.toThrow('lease lost');
    expect([db.control.rawCalls.length, db.state.logs.length, db.state.audits.length]).toEqual([0, 0, 0]);
  });
});

describe('candidate due dates', () => {
  it('covers before-due, today and every overdue repeat, sorted', () => {
    expect(candidateDueDates({ remindBeforeDays: 3, overdueRepeatEveryDays: 3, maxOverdueReminders: 3 }, TODAY)).toEqual([
      '2026-11-25', '2026-11-28', '2026-12-01', '2026-12-04', '2026-12-07',
    ]);
    expect(candidateDueDates({ remindBeforeDays: 0, overdueRepeatEveryDays: 14, maxOverdueReminders: 0 }, '2027-01-01')).toEqual(['2027-01-01']);
    expect(candidateDueDates({ remindBeforeDays: 7, overdueRepeatEveryDays: 1, maxOverdueReminders: 2 }, '2026-12-31')).toEqual([
      '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-07',
    ]);
  });
});
