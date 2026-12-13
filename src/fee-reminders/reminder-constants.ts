// The three fee reminder types. Each maps to its template through WhatsAppTemplate.messageType.
export const FEE_REMINDER_TYPES = ['FEE_REMINDER_BEFORE', 'FEE_REMINDER_DUE', 'FEE_REMINDER_OVERDUE'] as const;
export type FeeReminderType = (typeof FEE_REMINDER_TYPES)[number];

// Must equal the language code the provider expects for the approved templates (confirm when one is chosen).
export const REMINDER_TEMPLATE_LANGUAGE = 'en';
export const REMINDER_TEMPLATE_CATEGORY = 'UTILITY' as const;

// Why reminders cannot be sent, in the order they are checked.
export const REMINDERS_UNAVAILABLE_REASONS = ['PROVIDER_UNAVAILABLE', 'TEMPLATES_NOT_APPROVED', 'TEMPLATES_AMBIGUOUS'] as const;
export type RemindersUnavailableReason = (typeof REMINDERS_UNAVAILABLE_REASONS)[number];

// Reminders are only sent for gyms with one of these subscription statuses (never READ_ONLY), and an ACTIVE gym.
export const REMINDER_SUBSCRIPTION_STATUSES = ['TRIAL', 'ACTIVE', 'GRACE'] as const;

// Why a fee that is due a reminder today was not queued. Counts only, for the run summary and the preview.
// Order: gym reasons, then recipient reasons (in the order they are checked), then already sent, the
// membership's daily slot, and the monthly allowance.
export const REMINDER_SKIP_REASONS = [
  'GYM_NOT_ENABLED',
  'GYM_NOT_ALLOWED',
  'NOT_ACTIVE_MEMBER',
  'NO_ACCOUNT',
  'NO_CONSENT',
  'ACCOUNT_INACTIVE',
  'PHONE_NOT_VERIFIED',
  'NO_DATE_OF_BIRTH',
  'UNDER_18',
  'ALREADY_SENT',
  'MEMBER_DAILY_LIMIT',
  'QUOTA_EXCEEDED',
] as const;
export type ReminderSkipReason = (typeof REMINDER_SKIP_REASONS)[number];

export const MINIMUM_RECIPIENT_AGE = 18;

// ---------------------------------------------------------------- sending (Step 6)

// The values every fee reminder template receives, in this order: {{1}} member name, {{2}} gym name,
// {{3}} amount still owed, {{4}} due date. This is CALFIT's contract: each reminder template must be registered with
// the provider with exactly these four placeholders in this order. No provider template has been checked against it
// yet, because no real provider is connected.
export const REMINDER_TEMPLATE_PARAMETERS = ['memberName', 'gymName', 'amountDue', 'dueDate'] as const;
export const REMINDER_MEMBER_NAME_FALLBACK = 'Member'; // when the account has no name

// Why a queued reminder was not sent after all, found when it was about to be sent. Stored as
// errorCode = CANCELLED_<reason>. The gym and recipient reasons are the planner's (in practice only those, never
// ALREADY_SENT, MEMBER_DAILY_LIMIT or QUOTA_EXCEEDED); the fee and template ones are new.
export type ReminderCancelReason =
  | ReminderSkipReason
  | 'FEE_NOT_DUE' // paid, waived or deleted since it was queued
  | 'TEMPLATE_CHANGED'; // the approved template for the type is no longer the one queued
export const REMINDER_CANCEL_PREFIX = 'CANCELLED_';

// The provider may have received the message, or not: never resent, the allowance stays used.
export const REMINDER_UNKNOWN_OUTCOME = 'UNKNOWN_OUTCOME';

// Waits before each further attempt after a retryable rejection: two retries, three attempts in all.
export const REMINDER_SEND_RETRY_DELAYS_MS = [2_000, 5_000] as const;

// ---------------------------------------------------------------- the scheduled job (Step 7)

// One tick every 15 minutes from 10:00 to 19:45 IST. 10:00 is the first; later ticks retry what an earlier tick of
// the same IST day could not finish. Nothing is queued after the last tick, and earlier days are never made up.
export const FEE_REMINDERS_CRON = '0 */15 10-19 * * *';
export const FEE_REMINDERS_TIME_ZONE = 'Asia/Kolkata';
export const FEE_REMINDERS_FIRST_IST_HOUR = 10;
export const FEE_REMINDERS_LAST_IST_HOUR = 19; // the 19:45 tick is the last

// The job_locks row that only one app instance can hold at a time.
export const FEE_REMINDERS_LEASE_NAME = 'fee_reminders';
export const FEE_REMINDER_PUSH_LEASE_NAME = 'fee_reminder_push'; // in-app and push reminders, independent of WhatsApp
export const FEE_REMINDERS_LEASE_TTL_MS = 5 * 60_000; // renewed after each gym

// A message still SENDING this long after it was claimed (sentAt) is given up as UNKNOWN_OUTCOME.
export const REMINDER_STALE_SENDING_MS = 15 * 60_000;
export const REMINDER_STALE_SENDING = 'STALE_SENDING'; // errorMessage of such a message
// A QUEUED message from an earlier IST day is never sent: FAILED with this code, allowance returned.
export const REMINDER_EXPIRED = 'EXPIRED';

// Transient database errors worth trying again, per gym step: transaction timeout, write conflict, lost connection.
export const TRANSIENT_DB_ERROR_CODES = ['P2028', 'P2034', 'P1001', 'P1017'] as const;
export const JOB_RETRY_DELAYS_MS = [1_000, 3_000] as const; // three attempts in all
