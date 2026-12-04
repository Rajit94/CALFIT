import { ageInYears, parseIsoDate } from '../common/profile/age.js';
import { effectiveStatus } from '../fees/fee-status.js';
import { MINIMUM_RECIPIENT_AGE, REMINDER_SUBSCRIPTION_STATUSES } from './reminder-constants.js';
import type { ReminderSkipReason } from './reminder-constants.js';

// Gym, fee and recipient checks. Pure: every date is an IST calendar date as YYYY-MM-DD, already converted
// from the database (a @db.Date column with toDateOnly). Each check returns the reason a reminder must not be
// sent, or null when it may be.

export interface ReminderGymState {
  status: string; // GymStatus
  subscriptionStatus: string | null; // GymSubscriptionStatus; null when the gym has no subscription row
  whatsappEnabled: boolean;
}

export interface ReminderFeeState {
  status: string; // as stored
  amountPaise: number;
  paidPaise: number;
  dueDate: string;
}

export interface ReminderMembershipState {
  role: string;
  status: string;
  whatsappConsent: boolean;
  userId: string | null;
}

export interface ReminderAccountState {
  status: string; // UserStatus
  deletedAt: Date | null;
  phoneVerifiedAt: Date | null;
  dateOfBirth: string | null;
}

export function gymSkipReason(gym: ReminderGymState): ReminderSkipReason | null {
  if (!gym.whatsappEnabled) return 'GYM_NOT_ENABLED';
  const allowed = REMINDER_SUBSCRIPTION_STATUSES.some((status) => status === gym.subscriptionStatus);
  return gym.status === 'ACTIVE' && allowed ? null : 'GYM_NOT_ALLOWED';
}

// Uses the fees module's own effectiveStatus, so reminders and fee screens always agree: PAID (including
// overpaid) and WAIVED fees are never reminded.
export function feeNeedsReminder(fee: ReminderFeeState, today: string): boolean {
  const status = effectiveStatus(fee, today);
  return status === 'PENDING' || status === 'PARTIAL' || status === 'OVERDUE';
}

// Checked in this order; the first failure is the reason. Parental consent never counts as WhatsApp consent.
export function recipientSkipReason(
  membership: ReminderMembershipState,
  account: ReminderAccountState | null,
  today: string,
): ReminderSkipReason | null {
  if (membership.role !== 'MEMBER' || membership.status !== 'ACTIVE') return 'NOT_ACTIVE_MEMBER';
  if (membership.userId === null || account === null) return 'NO_ACCOUNT';
  if (!membership.whatsappConsent) return 'NO_CONSENT';
  if (account.status !== 'ACTIVE' || account.deletedAt !== null) return 'ACCOUNT_INACTIVE';
  if (account.phoneVerifiedAt === null) return 'PHONE_NOT_VERIFIED';
  if (account.dateOfBirth === null || parseIsoDate(account.dateOfBirth) === null) return 'NO_DATE_OF_BIRTH';
  return ageInYears(account.dateOfBirth, today) >= MINIMUM_RECIPIENT_AGE ? null : 'UNDER_18';
}
