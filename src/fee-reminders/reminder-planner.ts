import type { FeeReminderType, ReminderSkipReason } from './reminder-constants.js';
import { feeNeedsReminder, gymSkipReason, recipientSkipReason } from './reminder-eligibility.js';
import type {
  ReminderAccountState,
  ReminderFeeState,
  ReminderGymState,
  ReminderMembershipState,
} from './reminder-eligibility.js';
import { reminderDedupeKey, reminderSlotFor } from './reminder-schedule.js';
import type { ReminderScheduleSettings } from './reminder-schedule.js';

// Decides which fees of one gym get a reminder on one IST day, and counts why every other fee that is due a
// reminder today does not. Pure: no database, clock or logging. Step 5's queueing and Step 8's preview both
// use it. It only proposes: the database still has the final say (unique dedupe key, unique membership-day
// slot, conditional allowance reservation under the reminder lock).

export interface ReminderPlanFee {
  fee: ReminderFeeState & { id: string };
  membership: ReminderMembershipState & { id: string };
  account: ReminderAccountState | null;
}

export interface ReminderPlanInput {
  today: string; // IST date
  gym: ReminderGymState;
  settings: ReminderScheduleSettings;
  fees: readonly ReminderPlanFee[];
  sentKeys: ReadonlySet<string>; // dedupe keys already in whatsapp_message_logs
  membershipsWithReminderToday: ReadonlySet<string>; // memberships whose slot for today is already used
  remainingAllowance: number; // limit minus sentCount for this IST month
}

export interface PlannedReminder {
  feeId: string;
  gymMemberId: string;
  type: FeeReminderType;
  overdueNumber: number | null;
  dedupeKey: string;
  reminderDate: string; // = today
  dueDate: string;
}

export interface ReminderPlan {
  toQueue: PlannedReminder[];
  skipped: Record<ReminderSkipReason, number>;
}

// Overdue first, then due today, then before due.
export const TYPE_RANK: Record<FeeReminderType, number> = { FEE_REMINDER_OVERDUE: 0, FEE_REMINDER_DUE: 1, FEE_REMINDER_BEFORE: 2 };
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

// Within one membership: type, then oldest due date, then fee id.
const withinMembership = (a: PlannedReminder, b: PlannedReminder): number =>
  TYPE_RANK[a.type] - TYPE_RANK[b.type] || byText(a.dueDate, b.dueDate) || byText(a.feeId, b.feeId);

// Across memberships, for the allowance: type, then oldest due date, then membership id.
const acrossMemberships = (a: PlannedReminder, b: PlannedReminder): number =>
  TYPE_RANK[a.type] - TYPE_RANK[b.type] || byText(a.dueDate, b.dueDate) || byText(a.gymMemberId, b.gymMemberId);

// Every reason at zero. Written out in full so the compiler refuses a missing or unknown reason.
export function emptySkipCounts(): Record<ReminderSkipReason, number> {
  return {
    GYM_NOT_ENABLED: 0,
    GYM_NOT_ALLOWED: 0,
    NOT_ACTIVE_MEMBER: 0,
    NO_ACCOUNT: 0,
    NO_CONSENT: 0,
    ACCOUNT_INACTIVE: 0,
    PHONE_NOT_VERIFIED: 0,
    NO_DATE_OF_BIRTH: 0,
    UNDER_18: 0,
    ALREADY_SENT: 0,
    MEMBER_DAILY_LIMIT: 0,
    QUOTA_EXCEEDED: 0,
  };
}

export function planReminders(input: ReminderPlanInput): ReminderPlan {
  const skipped = emptySkipCounts();

  // 1. Only unpaid fees that match a slot today. Anything else is not counted anywhere.
  const due: Array<{ item: ReminderPlanFee; reminder: PlannedReminder }> = [];
  for (const item of input.fees) {
    if (!feeNeedsReminder(item.fee, input.today)) continue;
    const slot = reminderSlotFor(input.settings, item.fee.dueDate, input.today);
    if (!slot) continue;
    due.push({
      item,
      reminder: {
        feeId: item.fee.id,
        gymMemberId: item.membership.id,
        type: slot.type,
        overdueNumber: slot.overdueNumber,
        dedupeKey: reminderDedupeKey(item.fee.id, slot, item.fee.dueDate),
        reminderDate: input.today,
        dueDate: item.fee.dueDate,
      },
    });
  }

  // 2. A gym that may not send: every fee due a reminder is counted under the gym reason.
  const gymReason = gymSkipReason(input.gym);
  if (gymReason) {
    skipped[gymReason] += due.length;
    return { toQueue: [], skipped };
  }

  // 3. Recipient checks, then reminders already sent.
  const perMembership = new Map<string, PlannedReminder[]>();
  for (const { item, reminder } of due) {
    const reason = recipientSkipReason(item.membership, item.account, input.today);
    if (reason) skipped[reason] += 1;
    else if (input.sentKeys.has(reminder.dedupeKey)) skipped.ALREADY_SENT += 1;
    else perMembership.set(reminder.gymMemberId, [...(perMembership.get(reminder.gymMemberId) ?? []), reminder]);
  }

  // 4. One reminder per membership per IST day, across all of its fees.
  const chosen: PlannedReminder[] = [];
  for (const [membershipId, reminders] of perMembership) {
    if (input.membershipsWithReminderToday.has(membershipId)) {
      skipped.MEMBER_DAILY_LIMIT += reminders.length;
      continue;
    }
    const [first, ...rest] = [...reminders].sort(withinMembership);
    if (first) chosen.push(first);
    skipped.MEMBER_DAILY_LIMIT += rest.length;
  }

  // 5. The monthly allowance, filled in priority order.
  chosen.sort(acrossMemberships);
  const allowance = Math.max(0, Math.floor(input.remainingAllowance));
  skipped.QUOTA_EXCEEDED += Math.max(0, chosen.length - allowance);
  return { toQueue: chosen.slice(0, allowance), skipped };
}
