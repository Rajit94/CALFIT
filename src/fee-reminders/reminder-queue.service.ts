import { Injectable } from '@nestjs/common';
import { addDays } from '../common/date-only.js';
import { istDayStart } from '../common/ist-boundaries.js';
import { fromDateOnly, istDateString, toDateOnly } from '../common/profile/age.js';
import { toPaise } from '../fees/money.js';
import { effectiveSubscriptionStatus } from '../gyms/trial.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { REMINDER_SKIP_REASONS, REMINDER_TEMPLATE_CATEGORY } from './reminder-constants.js';
import type { FeeReminderType, ReminderSkipReason } from './reminder-constants.js';
import { lockReminderSettings } from './reminder-lock.js';
import { planReminders } from './reminder-planner.js';
import type { ReminderPlanFee, ReminderPlanInput } from './reminder-planner.js';
import type { ReminderScheduleSettings } from './reminder-schedule.js';

// Step 5: turns one gym's reminders for one IST day into QUEUED whatsapp_message_logs rows. Nothing is sent here.
//
// One transaction per gym, all or nothing: the message rows, the allowance reservation and the summary audit row
// are committed together, or none of them is. Any error rolls the whole gym back and the caller may simply try
// again later the same IST day.
//
// Under the reminder lock (reminder-lock.ts):
//   - a committed fee_reminders.queued summary for this IST day means the gym is done: nothing more is queued for
//     it today, so two runs at once, or a run after a crash after commit, queue nothing twice;
//   - settings are read once, so a run sees a settings change wholly before or wholly after it;
//   - the allowance is reserved with a conditional update that refuses to pass the monthly limit.
// The unique dedupe key and the unique membership-day slot are the database's final word against duplicates.
//
// A gym with nothing to queue writes nothing, not even a summary, so a later run the same IST day may still queue
// what has become due since (for example a member who has just given consent). Missed days are never made up:
// the planner only matches reminders whose date is exactly today.
//
// gym_message_usage.sentCount counts the allowance reserved or used this IST month: +1 for every queued message.
// Steps 6 and 7 give it back for messages that are never sent.

export const FEE_REMINDERS_QUEUED_ACTION = 'fee_reminders.queued';
export const FEE_REMINDERS_ENTITY_TYPE = 'fee_reminders';

// Longer than Prisma's defaults (2 s to start, 5 s to run): a gym may wait for the lock behind a settings change
// or another run, and a large gym inserts many rows.
export const REMINDER_QUEUE_TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 };

export type ReminderQueueDb = Pick<
  PrismaService,
  | 'gym'
  | 'gymSubscription'
  | 'gymReminderSettings'
  | 'gymMessageUsage'
  | 'memberFee'
  | 'whatsAppMessageLog'
  | 'auditLog'
  | '$queryRaw'
  | '$executeRaw'
>;

export interface QueueOptions {
  now: Date; // decides the IST day; also the queued and audit timestamps
  templates: Readonly<Record<FeeReminderType, { id: string }>>; // from ReminderAvailabilityService.check()
  // Runs first inside the transaction, before the reminder lock. The scheduled job (Step 7) uses it to check its
  // lease (FOR SHARE); throwing rolls everything back.
  guard?: (tx: ReminderQueueDb) => Promise<void>;
}

export type QueueResult =
  | { status: 'ALREADY_DONE' } // a summary for this IST day is already committed
  | { status: 'NOTHING_QUEUED'; skipped: Partial<Record<ReminderSkipReason, number>> } // nothing written
  | { status: 'QUEUED'; queued: number; skipped: Partial<Record<ReminderSkipReason, number>> };

// The conditional reservation found less allowance than the plan, which was made under the lock from the same
// counter. Only possible if something outside reminder code added to sentCount; the gym is rolled back.
export class ReminderAllowanceChangedError extends Error {
  constructor() {
    super('The monthly WhatsApp allowance changed while reminders were being queued');
    this.name = 'ReminderAllowanceChangedError';
  }
}

@Injectable()
export class ReminderQueueService {
  constructor(private readonly prisma: PrismaService) {}

  queueForGym(gymId: string, options: QueueOptions): Promise<QueueResult> {
    return this.prisma.$transaction((tx) => queueInTransaction(tx, gymId, options), REMINDER_QUEUE_TX_OPTIONS);
  }
}

export async function queueInTransaction(tx: ReminderQueueDb, gymId: string, options: QueueOptions): Promise<QueueResult> {
  const { now, templates } = options;
  if (options.guard) await options.guard(tx);
  await lockReminderSettings(tx, gymId);

  const today = istDateString(now);
  const month = today.slice(0, 7);

  // 1. Done for today? Read under the lock, so a run that committed first is always seen.
  const done = await tx.auditLog.findFirst({
    where: {
      gymId,
      action: FEE_REMINDERS_QUEUED_ACTION,
      createdAt: { gte: istDayStart(today), lt: istDayStart(addDays(today, 1)) },
    },
    select: { id: true },
  });
  if (done) return { status: 'ALREADY_DONE' };

  // 2-4. Everything the plan needs, read under the lock.
  const { input, phones, limit } = await readPlanInput(tx, gymId, today, null, now);
  const plan = planReminders(input);
  const skipped = nonZero(plan.skipped);
  if (plan.toQueue.length === 0) return { status: 'NOTHING_QUEUED', skipped };

  // 5. The messages, the allowance and the summary, together.
  await tx.whatsAppMessageLog.createMany({
    data: plan.toQueue.map((reminder) => {
      const toPhone = phones.get(reminder.gymMemberId);
      if (!toPhone) throw new Error('Planned reminder without a phone number'); // the planner requires an account
      return {
        gymId,
        gymMemberId: reminder.gymMemberId,
        memberFeeId: reminder.feeId,
        templateId: templates[reminder.type].id,
        toPhone, // checked again, and refreshed, when the message is sent (Step 6)
        type: reminder.type,
        category: REMINDER_TEMPLATE_CATEGORY,
        status: 'QUEUED',
        dedupeKey: reminder.dedupeKey,
        reminderDate: fromDateOnly(reminder.reminderDate),
        queuedAt: now,
      };
    }),
  });
  await reserveAllowance(tx, gymId, month, plan.toQueue.length, limit);
  await tx.auditLog.create({
    data: {
      actorId: null,
      gymId,
      action: FEE_REMINDERS_QUEUED_ACTION,
      entityType: FEE_REMINDERS_ENTITY_TYPE,
      entityId: gymId,
      // Counts only: no phone numbers, names, amounts or message text.
      metadata: { date: today, queued: plan.toQueue.length, skipped },
      createdAt: now,
    },
  });
  return { status: 'QUEUED', queued: plan.toQueue.length, skipped };
}

export type PlanReadDb = Pick<
  PrismaService,
  'gym' | 'gymSubscription' | 'gymReminderSettings' | 'gymMessageUsage' | 'memberFee' | 'whatsAppMessageLog'
>;

export type PlanSettings = ReminderScheduleSettings & { whatsappEnabled: boolean };

export interface PlanRead {
  input: ReminderPlanInput;
  phones: Map<string, string>; // membership id -> verified phone, never logged
  limit: number; // this month's allowance
  used: number; // sentCount for this IST month
}

// Everything the planner needs for one gym on one IST day: the gym, its subscription, settings, this month's usage,
// the unpaid fees of active members whose due date can match, and the reminders that already exist. Reads only.
// The queue calls it under the reminder lock (its settings row then always exists: whenMissing null means throw);
// the preview calls it without a lock and passes the defaults for a missing settings row.
export async function readPlanInput(
  tx: PlanReadDb,
  gymId: string,
  today: string,
  whenMissing: PlanSettings | null,
  now = new Date(), // decides whether the gym's trial has ended
): Promise<PlanRead> {
  const month = today.slice(0, 7);

  // The gym, its subscription, settings and this month's usage.
  const gym = await tx.gym.findUnique({ where: { id: gymId }, select: { status: true } });
  if (!gym) throw new Error('Gym not found');
  const subscription = await tx.gymSubscription.findUnique({
    where: { gymId },
    select: { status: true, trialEndsAt: true, monthlyMessageLimit: true },
  });
  const stored = await tx.gymReminderSettings.findUnique({
    where: { gymId },
    select: {
      whatsappEnabled: true,
      remindBeforeDays: true,
      remindOnDueDate: true,
      remindWhenOverdue: true,
      overdueRepeatEveryDays: true,
      maxOverdueReminders: true,
    },
  });
  const settings = stored ?? whenMissing;
  if (!settings) throw new Error('Reminder settings not found'); // the queue's lock has just created it if it was missing
  const usage = await tx.gymMessageUsage.findUnique({
    where: { gymId_period: { gymId, period: month } },
    select: { sentCount: true },
  });
  const limit = subscription?.monthlyMessageLimit ?? 0;
  const used = usage?.sentCount ?? 0;

  // Unpaid fees of active members whose due date can match a reminder today. The planner decides exactly.
  const fees = await tx.memberFee.findMany({
    where: {
      gymId,
      status: { in: ['PENDING', 'PARTIAL', 'OVERDUE'] },
      dueDate: { in: candidateDueDates(settings, today).map(fromDateOnly) },
      gymMember: { role: 'MEMBER', status: 'ACTIVE' },
    },
    select: {
      id: true,
      status: true,
      amount: true,
      amountPaid: true,
      dueDate: true,
      gymMember: {
        select: {
          id: true,
          role: true,
          status: true,
          whatsappConsent: true,
          userId: true,
          user: { select: { status: true, deletedAt: true, phone: true, phoneVerifiedAt: true, dateOfBirth: true } },
        },
      },
    },
    orderBy: { id: 'asc' },
  });

  const phones = new Map<string, string>();
  const planFees: ReminderPlanFee[] = fees.map((fee) => {
    const { user, ...membership } = fee.gymMember;
    if (user) phones.set(membership.id, user.phone);
    return {
      fee: { id: fee.id, status: fee.status, amountPaise: toPaise(fee.amount), paidPaise: toPaise(fee.amountPaid), dueDate: toDateOnly(fee.dueDate) },
      membership,
      account: user
        ? {
            status: user.status,
            deletedAt: user.deletedAt,
            phoneVerifiedAt: user.phoneVerifiedAt,
            dateOfBirth: user.dateOfBirth ? toDateOnly(user.dateOfBirth) : null,
          }
        : null,
    };
  });

  // Reminders that already exist: the same fee and slot (any status), and memberships whose slot today is used.
  const feeIds = fees.map((fee) => fee.id);
  const membershipIds = [...new Set(fees.map((fee) => fee.gymMember.id))];
  const existing = feeIds.length
    ? await tx.whatsAppMessageLog.findMany({
        where: { memberFeeId: { in: feeIds }, dedupeKey: { not: null } },
        select: { dedupeKey: true },
      })
    : [];
  const slotsUsed = membershipIds.length
    ? await tx.whatsAppMessageLog.findMany({
        where: { gymMemberId: { in: membershipIds }, reminderDate: fromDateOnly(today) },
        select: { gymMemberId: true },
      })
    : [];

  return {
    input: {
      today,
      gym: { status: gym.status, subscriptionStatus: effectiveSubscriptionStatus(subscription, now), whatsappEnabled: settings.whatsappEnabled },
      settings,
      fees: planFees,
      sentKeys: new Set(existing.flatMap((row) => (row.dedupeKey ? [row.dedupeKey] : []))),
      membershipsWithReminderToday: new Set(slotsUsed.flatMap((row) => (row.gymMemberId ? [row.gymMemberId] : []))),
      remainingAllowance: limit - used,
    },
    phones,
    limit,
    used,
  };
}

// Every due date that could match a reminder today: before-due, due today, and each overdue repeat. A superset;
// the planner applies the settings exactly.
export function candidateDueDates(
  settings: { remindBeforeDays: number; overdueRepeatEveryDays: number; maxOverdueReminders: number },
  today: string,
): string[] {
  const dates = new Set<string>([today]);
  if (settings.remindBeforeDays >= 1) dates.add(addDays(today, settings.remindBeforeDays));
  if (settings.overdueRepeatEveryDays >= 1) {
    for (let n = 1; n <= settings.maxOverdueReminders; n += 1) dates.add(addDays(today, -n * settings.overdueRepeatEveryDays));
  }
  return [...dates].sort();
}

// Adds `count` to this IST month's sentCount, but only while the result stays within `limit`. Creates the month's
// row if it is missing. Throws (and so rolls the gym back) when the allowance is not there.
async function reserveAllowance(tx: ReminderQueueDb, gymId: string, month: string, count: number, limit: number): Promise<void> {
  if (count > limit) throw new ReminderAllowanceChangedError();
  const rows = await tx.$queryRaw<Array<{ sentCount: number }>>`
    INSERT INTO "gym_message_usage" ("id", "gymId", "period", "sentCount", "failedCount", "updatedAt")
    VALUES (gen_random_uuid(), ${gymId}::uuid, ${month}, ${count}::int, 0, timezone('UTC', now()))
    ON CONFLICT ("gymId", "period") DO UPDATE
      SET "sentCount" = "gym_message_usage"."sentCount" + EXCLUDED."sentCount", "updatedAt" = EXCLUDED."updatedAt"
      WHERE "gym_message_usage"."sentCount" + EXCLUDED."sentCount" <= ${limit}::int
    RETURNING "sentCount"`;
  if (rows.length !== 1) throw new ReminderAllowanceChangedError();
}

function nonZero(counts: Record<ReminderSkipReason, number>): Partial<Record<ReminderSkipReason, number>> {
  const result: Partial<Record<ReminderSkipReason, number>> = {};
  for (const reason of REMINDER_SKIP_REASONS) if (counts[reason] > 0) result[reason] = counts[reason];
  return result;
}
