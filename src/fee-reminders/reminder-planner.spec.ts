import { describe, expect, it } from 'vitest';
import { REMINDER_SKIP_REASONS } from './reminder-constants.js';
import type { ReminderSkipReason } from './reminder-constants.js';
import { emptySkipCounts, planReminders } from './reminder-planner.js';
import type { ReminderPlanFee, ReminderPlanInput } from './reminder-planner.js';

const TODAY = '2026-12-04';
// Default schedule: before = due on 12-07, due = 12-04, overdue 1/2/3 = due on 12-01 / 11-28 / 11-25.
const ON = { BEFORE: '2026-12-07', DUE: '2026-12-04', OVERDUE1: '2026-12-01', OVERDUE2: '2026-11-28', OVERDUE3: '2026-11-25' };

let next = 0;
function item(member: string, dueDate: string, over: { fee?: object; membership?: object; account?: object | null } = {}): ReminderPlanFee {
  next += 1;
  return {
    fee: { id: `fee-${String(next).padStart(3, '0')}`, status: 'PENDING', amountPaise: 100_000, paidPaise: 0, dueDate, ...over.fee },
    membership: { id: member, role: 'MEMBER', status: 'ACTIVE', whatsappConsent: true, userId: `user-${member}`, ...over.membership },
    account:
      over.account === null
        ? null
        : { status: 'ACTIVE', deletedAt: null, phoneVerifiedAt: new Date('2026-01-01T00:00:00Z'), dateOfBirth: '1990-01-01', ...over.account },
  };
}

function plan(fees: ReminderPlanFee[], over: Partial<ReminderPlanInput> = {}) {
  return planReminders({
    today: TODAY,
    gym: { status: 'ACTIVE', subscriptionStatus: 'ACTIVE', whatsappEnabled: true },
    settings: { remindBeforeDays: 3, remindOnDueDate: true, remindWhenOverdue: true, overdueRepeatEveryDays: 3, maxOverdueReminders: 3 },
    fees,
    sentKeys: new Set(),
    membershipsWithReminderToday: new Set(),
    remainingAllowance: 1000,
    ...over,
  });
}
const nonZero = (skipped: Record<ReminderSkipReason, number>) => Object.fromEntries(Object.entries(skipped).filter(([, n]) => n > 0));
const total = (skipped: Record<ReminderSkipReason, number>) => Object.values(skipped).reduce((a, b) => a + b, 0);

describe('skip reasons', () => {
  it('has exactly the 12 approved reasons, all starting at zero', () => {
    expect(REMINDER_SKIP_REASONS).toEqual([
      'GYM_NOT_ENABLED', 'GYM_NOT_ALLOWED', 'NOT_ACTIVE_MEMBER', 'NO_ACCOUNT', 'NO_CONSENT', 'ACCOUNT_INACTIVE',
      'PHONE_NOT_VERIFIED', 'NO_DATE_OF_BIRTH', 'UNDER_18', 'ALREADY_SENT', 'MEMBER_DAILY_LIMIT', 'QUOTA_EXCEEDED',
    ]);
    expect(Object.keys(emptySkipCounts())).toEqual([...REMINDER_SKIP_REASONS]);
    expect(Object.values(emptySkipCounts()).every((n) => n === 0)).toBe(true);
  });

  it('produces every one of the 12 reasons from the planner', () => {
    const seen = new Set<string>();
    const record = (skipped: Record<ReminderSkipReason, number>) => Object.keys(nonZero(skipped)).forEach((r) => seen.add(r));
    record(plan([item('m', ON.DUE)], { gym: { status: 'ACTIVE', subscriptionStatus: 'ACTIVE', whatsappEnabled: false } }).skipped);
    record(plan([item('m', ON.DUE)], { gym: { status: 'SUSPENDED', subscriptionStatus: 'ACTIVE', whatsappEnabled: true } }).skipped);
    const recipients = plan([
      item('a', ON.DUE, { membership: { status: 'REMOVED' } }),
      item('b', ON.DUE, { membership: { userId: null }, account: null }),
      item('c', ON.DUE, { membership: { whatsappConsent: false } }),
      item('d', ON.DUE, { account: { status: 'SUSPENDED' } }),
      item('e', ON.DUE, { account: { phoneVerifiedAt: null } }),
      item('f', ON.DUE, { account: { dateOfBirth: null } }),
      item('g', ON.DUE, { account: { dateOfBirth: '2012-05-05' } }),
    ]);
    record(recipients.skipped);
    const sent = item('h', ON.DUE);
    record(plan([sent], { sentKeys: new Set([`fee:${sent.fee.id}:DUE:${ON.DUE}`]) }).skipped);
    record(plan([item('i', ON.DUE)], { membershipsWithReminderToday: new Set(['i']) }).skipped);
    record(plan([item('j', ON.DUE)], { remainingAllowance: 0 }).skipped);
    expect([...seen].sort()).toEqual([...REMINDER_SKIP_REASONS].sort());
  });
});

describe('planReminders', () => {
  it('queues a reminder with its key and dates, and nothing for fees with no slot today or nothing owed', () => {
    const due = item('m1', ON.DUE);
    const result = plan([
      due,
      item('m2', '2026-12-05'), // no slot today
      item('m3', ON.DUE, { fee: { status: 'PAID', paidPaise: 100_000 } }),
      item('m4', ON.DUE, { fee: { status: 'WAIVED' } }),
      item('m5', ON.DUE, { fee: { status: 'PARTIAL', paidPaise: 120_000 } }), // overpaid
    ]);
    expect(result.toQueue).toEqual([
      { feeId: due.fee.id, gymMemberId: 'm1', type: 'FEE_REMINDER_DUE', overdueNumber: null, dedupeKey: `fee:${due.fee.id}:DUE:${ON.DUE}`, reminderDate: TODAY, dueDate: ON.DUE },
    ]);
    expect(total(result.skipped)).toBe(0); // settled fees and fees with no slot today are not counted anywhere
  });

  it('gives a membership one reminder a day: overdue first, then the oldest due date', () => {
    const before = item('m', ON.BEFORE);
    const dueToday = item('m', ON.DUE);
    const overdue1 = item('m', ON.OVERDUE1);
    const overdue2 = item('m', ON.OVERDUE2);
    const result = plan([before, dueToday, overdue1, overdue2]);
    expect(result.toQueue.map((r) => [r.feeId, r.type, r.overdueNumber])).toEqual([[overdue2.fee.id, 'FEE_REMINDER_OVERDUE', 2]]);
    expect(nonZero(result.skipped)).toEqual({ MEMBER_DAILY_LIMIT: 3 });

    // Without overdue fees: due today beats before due.
    expect(plan([item('n', ON.BEFORE), item('n', ON.DUE)]).toQueue.map((r) => r.type)).toEqual(['FEE_REMINDER_DUE']);
  });

  it('breaks ties between fees of one membership by fee id', () => {
    const a = item('m', ON.DUE);
    const b = item('m', ON.DUE);
    expect(plan([b, a]).toQueue.map((r) => r.feeId)).toEqual([a.fee.id]);
  });

  it('skips every fee of a membership whose slot for today is already used', () => {
    const result = plan([item('m', ON.DUE), item('m', ON.OVERDUE1), item('n', ON.DUE)], { membershipsWithReminderToday: new Set(['m']) });
    expect(result.toQueue.map((r) => r.gymMemberId)).toEqual(['n']);
    expect(nonZero(result.skipped)).toEqual({ MEMBER_DAILY_LIMIT: 2 });
  });

  it('skips reminders whose dedupe key is already used, and still lets the membership use its slot', () => {
    const sent = item('m', ON.OVERDUE1);
    const other = item('m', ON.DUE);
    const result = plan([sent, other], { sentKeys: new Set([`fee:${sent.fee.id}:OVERDUE1:${ON.OVERDUE1}`]) });
    expect(result.toQueue.map((r) => r.feeId)).toEqual([other.fee.id]);
    expect(nonZero(result.skipped)).toEqual({ ALREADY_SENT: 1 });
  });

  it('fills the allowance in priority order: overdue, due today, before due, then oldest due date, then membership', () => {
    const fees = [
      item('m-before', ON.BEFORE),
      item('m-due-b', ON.DUE),
      item('m-due-a', ON.DUE),
      item('m-overdue1', ON.OVERDUE1),
      item('m-overdue3', ON.OVERDUE3),
    ];
    const order = plan(fees).toQueue.map((r) => r.gymMemberId);
    expect(order).toEqual(['m-overdue3', 'm-overdue1', 'm-due-a', 'm-due-b', 'm-before']);

    const two = plan(fees, { remainingAllowance: 2 });
    expect(two.toQueue.map((r) => r.gymMemberId)).toEqual(['m-overdue3', 'm-overdue1']);
    expect(nonZero(two.skipped)).toEqual({ QUOTA_EXCEEDED: 3 });

    const none = plan(fees, { remainingAllowance: 0 });
    expect([none.toQueue, nonZero(none.skipped)]).toEqual([[], { QUOTA_EXCEEDED: 5 }]);
    expect(plan(fees, { remainingAllowance: -4 }).toQueue).toEqual([]);
  });

  it('counts every fee under the gym reason and queues nothing when the gym may not send', () => {
    const fees = [item('a', ON.DUE), item('b', ON.OVERDUE1, { membership: { whatsappConsent: false } }), item('c', '2026-12-05')];
    for (const [gym, reason] of [
      [{ status: 'ACTIVE', subscriptionStatus: 'ACTIVE', whatsappEnabled: false }, 'GYM_NOT_ENABLED'],
      [{ status: 'ACTIVE', subscriptionStatus: 'READ_ONLY', whatsappEnabled: true }, 'GYM_NOT_ALLOWED'],
      [{ status: 'SUSPENDED', subscriptionStatus: 'TRIAL', whatsappEnabled: true }, 'GYM_NOT_ALLOWED'],
      [{ status: 'ACTIVE', subscriptionStatus: null, whatsappEnabled: true }, 'GYM_NOT_ALLOWED'],
    ] as const) {
      const result = plan(fees, { gym });
      expect([reason, result.toQueue, nonZero(result.skipped)]).toEqual([reason, [], { [reason]: 2 }]);
    }
  });

  it('accounts for every fee that is due a reminder today exactly once', () => {
    const fees = [
      item('a', ON.DUE), item('a', ON.OVERDUE1), item('b', ON.BEFORE, { membership: { whatsappConsent: false } }),
      item('c', ON.OVERDUE2, { account: { dateOfBirth: '2010-01-01' } }), item('d', ON.OVERDUE3), item('e', ON.DUE),
      item('f', '2026-12-06'),
    ];
    const result = plan(fees, { remainingAllowance: 1 });
    expect(result.toQueue.length + total(result.skipped)).toBe(6); // the 12-06 fee has no slot today
    expect(nonZero(result.skipped)).toEqual({ NO_CONSENT: 1, UNDER_18: 1, MEMBER_DAILY_LIMIT: 1, QUOTA_EXCEEDED: 2 });
  });

  it('gives the same result whatever order the fees arrive in', () => {
    const fees = [
      item('a', ON.DUE), item('a', ON.OVERDUE1), item('b', ON.BEFORE), item('c', ON.OVERDUE2), item('d', ON.DUE),
      item('d', ON.DUE), item('e', ON.OVERDUE3), item('f', ON.BEFORE, { membership: { whatsappConsent: false } }),
    ];
    const expected = plan(fees, { remainingAllowance: 3 });
    let seed = 7;
    const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let round = 0; round < 20; round += 1) {
      const shuffled = [...fees].sort(() => random() - 0.5);
      expect(plan(shuffled, { remainingAllowance: 3 })).toEqual(expected);
    }
  });

  it('puts no phone numbers, names or amounts in its output', () => {
    const result = plan([item('m', ON.DUE, { fee: { amountPaise: 123_456 } })]);
    expect(Object.keys(result.toQueue[0] ?? {}).sort()).toEqual(['dedupeKey', 'dueDate', 'feeId', 'gymMemberId', 'overdueNumber', 'reminderDate', 'type']);
    expect(JSON.stringify(result)).not.toMatch(/123456|1234\.56|\+91/);
  });
});
