import { describe, expect, it } from 'vitest';
import { enableRemindersSchema, updateReminderSettingsSchema } from './reminder-settings.schemas.js';

const refused = (schema: typeof updateReminderSettingsSchema | typeof enableRemindersSchema, input: unknown) => {
  const result = schema.safeParse(input);
  return result.success ? null : result.error.issues.map((i) => i.path.join('.') || '(body)');
};

describe('updateReminderSettingsSchema', () => {
  it('accepts every field at the edges of its range', () => {
    for (const body of [
      { remindBeforeDays: 0 }, { remindBeforeDays: 7 }, { overdueRepeatEveryDays: 1 }, { overdueRepeatEveryDays: 14 },
      { maxOverdueReminders: 0 }, { maxOverdueReminders: 5 }, { remindOnDueDate: false }, { remindWhenOverdue: true },
    ]) {
      expect([body, updateReminderSettingsSchema.safeParse(body).success]).toEqual([body, true]);
    }
  });

  it('refuses values outside the ranges, fractions and wrong types', () => {
    for (const [field, value] of [
      ['remindBeforeDays', -1], ['remindBeforeDays', 8], ['overdueRepeatEveryDays', 0], ['overdueRepeatEveryDays', 15],
      ['maxOverdueReminders', -1], ['maxOverdueReminders', 6], ['maxOverdueReminders', 1.5], ['remindBeforeDays', '3'],
      ['remindOnDueDate', 'yes'], ['remindWhenOverdue', 1],
    ] as const) {
      expect([field, value, refused(updateReminderSettingsSchema, { [field]: value })?.includes(field)]).toEqual([field, value, true]);
    }
  });

  it('refuses unknown fields, including whatsappEnabled and sendReceipts, and an empty body', () => {
    expect(refused(updateReminderSettingsSchema, { whatsappEnabled: true })).not.toBeNull();
    expect(refused(updateReminderSettingsSchema, { remindBeforeDays: 2, whatsappEnabled: true })).not.toBeNull();
    expect(refused(updateReminderSettingsSchema, { sendReceipts: false })).not.toBeNull();
    expect(refused(updateReminderSettingsSchema, {})).not.toBeNull();
  });
});

describe('enableRemindersSchema', () => {
  it('needs exactly { confirm: true }', () => {
    expect(enableRemindersSchema.parse({ confirm: true })).toEqual({ confirm: true });
    for (const body of [{}, { confirm: false }, { confirm: 'true' }, { confirm: true, extra: 1 }, null]) {
      expect([body, enableRemindersSchema.safeParse(body).success]).toEqual([body, false]);
    }
  });
});
