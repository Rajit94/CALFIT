import { z } from 'zod';

// The schedule settings an owner can change, and their ranges. whatsappEnabled is only changed through the
// enable and disable routes; sendReceipts belongs to fee receipts, which are not part of this module.
export const REMINDER_SETTING_RANGES = {
  remindBeforeDays: { min: 0, max: 7 }, // 0 = no reminder before the due date
  overdueRepeatEveryDays: { min: 1, max: 14 },
  maxOverdueReminders: { min: 0, max: 5 }, // 0 = no overdue reminders
} as const;

const wholeNumber = (field: keyof typeof REMINDER_SETTING_RANGES) => {
  const { min, max } = REMINDER_SETTING_RANGES[field];
  return z
    .number()
    .int(`${field} must be a whole number`)
    .min(min, `${field} must be at least ${min}`)
    .max(max, `${field} can be at most ${max}`);
};

// Strict on purpose: unknown fields, including whatsappEnabled and sendReceipts, are refused.
export const updateReminderSettingsSchema = z
  .strictObject({
    remindBeforeDays: wholeNumber('remindBeforeDays').optional(),
    remindOnDueDate: z.boolean().optional(),
    remindWhenOverdue: z.boolean().optional(),
    overdueRepeatEveryDays: wholeNumber('overdueRepeatEveryDays').optional(),
    maxOverdueReminders: wholeNumber('maxOverdueReminders').optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Provide at least one field to update');
export type UpdateReminderSettingsDto = z.infer<typeof updateReminderSettingsSchema>;

// The owner confirms explicitly that WhatsApp fee reminders should start.
export const enableRemindersSchema = z.strictObject({
  confirm: z.literal(true, { message: 'Send confirm: true to turn on WhatsApp fee reminders' }),
});
export type EnableRemindersDto = z.infer<typeof enableRemindersSchema>;
