// The three fee reminder types. Each maps to its template through WhatsAppTemplate.messageType.
export const FEE_REMINDER_TYPES = ['FEE_REMINDER_BEFORE', 'FEE_REMINDER_DUE', 'FEE_REMINDER_OVERDUE'] as const;
export type FeeReminderType = (typeof FEE_REMINDER_TYPES)[number];

// Must equal the language code the provider expects for the approved templates (confirm when one is chosen).
export const REMINDER_TEMPLATE_LANGUAGE = 'en';
export const REMINDER_TEMPLATE_CATEGORY = 'UTILITY' as const;

// Why reminders cannot be sent, in the order they are checked.
export const REMINDERS_UNAVAILABLE_REASONS = ['PROVIDER_UNAVAILABLE', 'TEMPLATES_NOT_APPROVED', 'TEMPLATES_AMBIGUOUS'] as const;
export type RemindersUnavailableReason = (typeof REMINDERS_UNAVAILABLE_REASONS)[number];
