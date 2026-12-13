import { Injectable } from '@nestjs/common';
import { fromDateOnly, istDateString, parseIsoDate, toDateOnly } from '../common/profile/age.js';
import { formatRupees, toPaise } from '../fees/money.js';
import { effectiveSubscriptionStatus } from '../gyms/trial.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { WhatsAppSender } from '../whatsapp/whatsapp-sender.js';
import type { WhatsAppSendResult, WhatsAppTemplateMessage } from '../whatsapp/whatsapp-sender.js';
import type { ReminderTemplate } from './reminder-availability.service.js';
import {
  FEE_REMINDER_TYPES,
  REMINDER_CANCEL_PREFIX,
  REMINDER_MEMBER_NAME_FALLBACK,
  REMINDER_SEND_RETRY_DELAYS_MS,
  REMINDER_TEMPLATE_PARAMETERS,
  REMINDER_UNKNOWN_OUTCOME,
} from './reminder-constants.js';
import type { FeeReminderType, ReminderCancelReason } from './reminder-constants.js';
import { feeNeedsReminder, gymSkipReason, recipientSkipReason } from './reminder-eligibility.js';
import { lockReminderSettings } from './reminder-lock.js';
import { FEE_REMINDERS_ENTITY_TYPE } from './reminder-queue.service.js';

// Step 6: sends one gym's QUEUED fee reminders for one IST day, one message at a time:
//
//   1. claim  (short transaction, no network): under the reminder lock, take the oldest QUEUED row, check everything
//             again, then either cancel it (FAILED, CANCELLED_<reason>, allowance returned) or move it to SENDING with
//             the member's current verified phone;
//   2. send   (no transaction): hand it to the WhatsApp sender; retry only a retryable rejection;
//   3. finish (short transaction): record the outcome, only while the row is still SENDING, and adjust the usage of
//             the month the allowance was reserved in.
//
// Claiming one message at a time means a crash leaves at most one message in SENDING (its outcome unknown; Step 7
// deals with it). The reminder lock means no message is claimed after the owner's "disable" has committed, and two
// runs never claim the same row. Finishing is not tied to the scheduler's lease: an accepted message is always
// recorded. Nothing here runs by itself; Step 7's job calls it.
//
// gym_message_usage (this IST month's allowance, reserved +1 when queued):
//   cancelled before sending   sentCount -1
//   ACCEPTED (SENT)            no change
//   REJECTED, finally          sentCount -1, failedCount +1
//   UNKNOWN or an exception    no change,    failedCount +1   (never resent)
//
// Phone numbers and template values never reach logs or audit rows; error codes are short codes of our own.

export const FEE_REMINDERS_SENT_ACTION = 'fee_reminders.sent';

// Short transactions; the lock may be busy behind a settings change or a queue run for the same gym.
export const REMINDER_SEND_TX_OPTIONS = { maxWait: 10_000, timeout: 15_000 };

export type ReminderSendDb = Pick<
  PrismaService,
  | 'gym'
  | 'gymSubscription'
  | 'gymReminderSettings'
  | 'gymMember'
  | 'memberFee'
  | 'whatsAppMessageLog'
  | 'gymMessageUsage'
  | '$queryRaw'
  | '$executeRaw'
>;

export interface SendOptions {
  now: Date; // decides the IST day whose QUEUED reminders are sent
  templates: Readonly<Record<FeeReminderType, ReminderTemplate>>; // from ReminderAvailabilityService.check()
  // Runs first in every claim, before the reminder lock. The scheduled job (Step 7) uses it to check its lease
  // (FOR SHARE); throwing stops the run before anything more is claimed.
  guard?: (tx: ReminderSendDb) => Promise<void>;
  sleep?: (ms: number) => Promise<void>; // the wait between attempts; tests pass an instant one
}

export interface SendSummary {
  sent: number;
  failed: number;
  unknown: number;
  cancelled: Partial<Record<ReminderCancelReason, number>>;
}

type Claim =
  | { kind: 'NONE' }
  | { kind: 'RACED' }
  | { kind: 'CANCELLED'; reason: ReminderCancelReason }
  | { kind: 'CLAIMED'; logId: string; period: string; message: WhatsAppTemplateMessage };

type Finished = 'SENT' | 'FAILED' | 'UNKNOWN' | 'ALREADY_FINISHED';

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

@Injectable()
export class ReminderSendService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sender: WhatsAppSender,
  ) {}

  async sendForGym(gymId: string, options: SendOptions): Promise<SendSummary> {
    const today = istDateString(options.now);
    const summary: SendSummary = { sent: 0, failed: 0, unknown: 0, cancelled: {} };
    let processed = 0;

    for (;;) {
      const claim = await this.prisma.$transaction((tx) => claimNext(tx, gymId, today, options), REMINDER_SEND_TX_OPTIONS);
      if (claim.kind === 'NONE') break;
      if (claim.kind === 'RACED') continue; // another run took the row first: look again
      processed += 1;
      if (claim.kind === 'CANCELLED') {
        summary.cancelled[claim.reason] = (summary.cancelled[claim.reason] ?? 0) + 1;
        continue;
      }
      const result = await this.deliver(claim.message, options.sleep ?? defaultSleep);
      const finished = await this.prisma.$transaction(
        (tx) => finish(tx, gymId, claim.logId, claim.period, result),
        REMINDER_SEND_TX_OPTIONS,
      );
      if (finished === 'SENT') summary.sent += 1;
      else if (finished === 'FAILED') summary.failed += 1;
      else if (finished === 'UNKNOWN') summary.unknown += 1;
    }

    if (processed > 0) {
      await this.prisma.auditLog.create({
        data: {
          actorId: null,
          gymId,
          action: FEE_REMINDERS_SENT_ACTION,
          entityType: FEE_REMINDERS_ENTITY_TYPE,
          entityId: gymId,
          // Counts only: no phone numbers, names, amounts or message text.
          metadata: { date: today, sent: summary.sent, failed: summary.failed, unknown: summary.unknown, cancelled: summary.cancelled },
        },
      });
    }
    return summary;
  }

  // Outside any transaction. A retryable rejection definitely did not reach the member, so it is safe to try again;
  // an UNKNOWN outcome or an exception might have, so it is never retried.
  private async deliver(message: WhatsAppTemplateMessage, sleep: (ms: number) => Promise<void>): Promise<WhatsAppSendResult> {
    for (let attempt = 0; ; attempt += 1) {
      let result: WhatsAppSendResult;
      try {
        result = await this.sender.send(message);
      } catch {
        return { outcome: 'UNKNOWN', errorCode: 'SENDER_EXCEPTION' };
      }
      const delay = REMINDER_SEND_RETRY_DELAYS_MS[attempt];
      if (result.outcome === 'REJECTED' && result.retryable && delay !== undefined) {
        await sleep(delay);
        continue;
      }
      return result;
    }
  }
}

// One claim: the oldest QUEUED fee reminder of this gym for this IST day, checked again under the reminder lock.
export async function claimNext(tx: ReminderSendDb, gymId: string, today: string, options: SendOptions): Promise<Claim> {
  if (options.guard) await options.guard(tx);
  await lockReminderSettings(tx, gymId);

  const row = await tx.whatsAppMessageLog.findFirst({
    where: { gymId, status: 'QUEUED', reminderDate: fromDateOnly(today), type: { in: [...FEE_REMINDER_TYPES] } },
    orderBy: [{ queuedAt: 'asc' }, { id: 'asc' }],
    select: { id: true, type: true, templateId: true, gymMemberId: true, memberFeeId: true, reminderDate: true },
  });
  if (!row) return { kind: 'NONE' };
  const period = row.reminderDate ? toDateOnly(row.reminderDate).slice(0, 7) : today.slice(0, 7);

  const checked = await check(tx, gymId, today, row, options);
  if (checked.kind === 'CANCEL') {
    const cancelled = await tx.whatsAppMessageLog.updateMany({
      where: { id: row.id, status: 'QUEUED' },
      data: { status: 'FAILED', errorCode: `${REMINDER_CANCEL_PREFIX}${checked.reason}`, failedAt: new Date() },
    });
    if (cancelled.count !== 1) return { kind: 'RACED' };
    await adjustUsage(tx, gymId, period, { sentCount: -1, failedCount: 0 });
    return { kind: 'CANCELLED', reason: checked.reason };
  }

  const claimed = await tx.whatsAppMessageLog.updateMany({
    where: { id: row.id, status: 'QUEUED' },
    // The account's current verified phone. sentAt is the claim time while SENDING (Step 7 gives up on a message
    // that stays SENDING too long); finishing replaces it with the acceptance time, or clears it.
    data: { status: 'SENDING', toPhone: checked.message.to, sentAt: new Date() },
  });
  if (claimed.count !== 1) return { kind: 'RACED' };
  return { kind: 'CLAIMED', logId: row.id, period, message: checked.message };
}

type Checked = { kind: 'CANCEL'; reason: ReminderCancelReason } | { kind: 'SEND'; message: WhatsAppTemplateMessage };

// Everything the queue checked, read again now: gym and reminders, recipient, fee, template.
async function check(
  tx: ReminderSendDb,
  gymId: string,
  today: string,
  row: { type: string; templateId: string | null; gymMemberId: string | null; memberFeeId: string | null },
  { now, templates }: Pick<SendOptions, 'now' | 'templates'>,
): Promise<Checked> {
  const cancel = (reason: ReminderCancelReason): Checked => ({ kind: 'CANCEL', reason });

  const gym = await tx.gym.findUnique({ where: { id: gymId }, select: { status: true, name: true } });
  const subscription = await tx.gymSubscription.findUnique({ where: { gymId }, select: { status: true, trialEndsAt: true } });
  const settings = await tx.gymReminderSettings.findUnique({ where: { gymId }, select: { whatsappEnabled: true } });
  if (!gym) throw new Error('Gym not found');
  const gymReason = gymSkipReason({
    status: gym.status,
    subscriptionStatus: effectiveSubscriptionStatus(subscription, now),
    whatsappEnabled: settings?.whatsappEnabled ?? false,
  });
  if (gymReason) return cancel(gymReason);

  const membership = row.gymMemberId
    ? await tx.gymMember.findUnique({
        where: { id: row.gymMemberId },
        select: {
          gymId: true,
          role: true,
          status: true,
          whatsappConsent: true,
          userId: true,
          user: { select: { status: true, deletedAt: true, phone: true, phoneVerifiedAt: true, dateOfBirth: true, name: true } },
        },
      })
    : null;
  if (!membership || membership.gymId !== gymId) return cancel('NOT_ACTIVE_MEMBER');
  const { user } = membership;
  const account = user
    ? {
        status: user.status,
        deletedAt: user.deletedAt,
        phoneVerifiedAt: user.phoneVerifiedAt,
        dateOfBirth: user.dateOfBirth ? toDateOnly(user.dateOfBirth) : null,
      }
    : null;
  const recipientReason = recipientSkipReason(membership, account, today);
  if (recipientReason) return cancel(recipientReason);
  if (!user) return cancel('NO_ACCOUNT'); // recipientSkipReason already refuses this; repeated for the compiler

  const fee = row.memberFeeId
    ? await tx.memberFee.findUnique({
        where: { id: row.memberFeeId },
        select: { gymId: true, gymMemberId: true, status: true, amount: true, amountPaid: true, dueDate: true },
      })
    : null;
  if (!fee || fee.gymId !== gymId || fee.gymMemberId !== row.gymMemberId) return cancel('FEE_NOT_DUE');
  const amountPaise = toPaise(fee.amount);
  const paidPaise = toPaise(fee.amountPaid);
  const dueDate = toDateOnly(fee.dueDate);
  if (!feeNeedsReminder({ status: fee.status, amountPaise, paidPaise, dueDate }, today)) return cancel('FEE_NOT_DUE');

  const type = FEE_REMINDER_TYPES.find((t) => t === row.type);
  if (!type) throw new Error('Not a fee reminder');
  const template = templates[type];
  if (row.templateId !== template.id) return cancel('TEMPLATE_CHANGED');

  const values: Record<(typeof REMINDER_TEMPLATE_PARAMETERS)[number], string> = {
    memberName: user.name?.trim() || REMINDER_MEMBER_NAME_FALLBACK,
    gymName: gym.name,
    amountDue: formatRupees(amountPaise - paidPaise),
    dueDate: formatReminderDate(dueDate),
  };
  return {
    kind: 'SEND',
    message: {
      to: user.phone,
      templateName: template.name,
      language: template.language,
      parameters: REMINDER_TEMPLATE_PARAMETERS.map((name) => values[name]),
    },
  };
}

// Records the outcome, only while the row is still SENDING (so nothing is counted twice), with its usage change.
export async function finish(
  tx: ReminderSendDb,
  gymId: string,
  logId: string,
  period: string,
  result: WhatsAppSendResult,
): Promise<Finished> {
  const now = new Date();
  if (result.outcome === 'ACCEPTED') {
    const done = await tx.whatsAppMessageLog.updateMany({
      where: { id: logId, status: 'SENDING' },
      data: { status: 'SENT', providerMessageId: result.providerMessageId, sentAt: now },
    });
    return done.count === 1 ? 'SENT' : 'ALREADY_FINISHED';
  }
  if (result.outcome === 'REJECTED') {
    const done = await tx.whatsAppMessageLog.updateMany({
      where: { id: logId, status: 'SENDING' },
      data: { status: 'FAILED', errorCode: result.errorCode, failedAt: now, sentAt: null },
    });
    if (done.count !== 1) return 'ALREADY_FINISHED';
    await adjustUsage(tx, gymId, period, { sentCount: -1, failedCount: 1 });
    return 'FAILED';
  }
  const done = await tx.whatsAppMessageLog.updateMany({
    where: { id: logId, status: 'SENDING' },
    data: { status: 'FAILED', errorCode: REMINDER_UNKNOWN_OUTCOME, errorMessage: result.errorCode, failedAt: now, sentAt: null },
  });
  if (done.count !== 1) return 'ALREADY_FINISHED';
  await adjustUsage(tx, gymId, period, { sentCount: 0, failedCount: 1 });
  return 'UNKNOWN';
}

// The usage row was created when the message was queued. Its CHECK constraint refuses a negative count.
export async function adjustUsage(
  tx: Pick<PrismaService, 'gymMessageUsage'>,
  gymId: string,
  period: string,
  change: { sentCount: number; failedCount: number },
): Promise<void> {
  const updated = await tx.gymMessageUsage.updateMany({
    where: { gymId, period },
    data: { sentCount: { increment: change.sentCount }, failedCount: { increment: change.failedCount } },
  });
  if (updated.count !== 1) throw new Error('Message usage row not found');
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

// "2026-12-04" -> "4 Dec 2026". Fixed English month names, whatever the server's locale.
export function formatReminderDate(date: string): string {
  const parts = parseIsoDate(date);
  if (!parts) throw new Error('Invalid date');
  return `${parts.day} ${MONTHS[parts.month - 1]} ${parts.year}`;
}
