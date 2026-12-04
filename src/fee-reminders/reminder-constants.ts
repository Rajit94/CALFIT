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
