import { addDays } from '../common/date-only.js';
import { parseIsoDate } from '../common/profile/age.js';
import type { FeeReminderType } from './reminder-constants.js';

// Which reminder, if any, a fee gets on an IST day. Pure: dates are IST calendar dates as YYYY-MM-DD strings.
// Missed days are never made up: only an exact match on `today` counts.

export interface ReminderScheduleSettings {
  remindBeforeDays: number; // 0 = off
  remindOnDueDate: boolean;
  remindWhenOverdue: boolean;
  overdueRepeatEveryDays: number; // 0 = no overdue reminders
  maxOverdueReminders: number; // 0 = no overdue reminders
}

export interface ReminderSlot {
  type: FeeReminderType;
  overdueNumber: number | null; // 1..maxOverdueReminders for overdue reminders, otherwise null
}

// Whole days from `from` to `to` (negative when `to` is earlier). Calendar arithmetic only.
export function calendarDaysBetween(from: string, to: string): number {
  const a = parseIsoDate(from);
  const b = parseIsoDate(to);
  if (!a || !b) throw new Error('Invalid date');
  return Math.round((Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / 86_400_000);
}

// A fee matches at most one slot on a day: before-due needs a future due date, due-today needs today,
// overdue needs a past one.
export function reminderSlotFor(settings: ReminderScheduleSettings, dueDate: string, today: string): ReminderSlot | null {
  const daysOverdue = calendarDaysBetween(dueDate, today);
  if (daysOverdue < 0) {
    const before = settings.remindBeforeDays >= 1 && dueDate === addDays(today, settings.remindBeforeDays);
    return before ? { type: 'FEE_REMINDER_BEFORE', overdueNumber: null } : null;
  }
  if (daysOverdue === 0) return settings.remindOnDueDate ? { type: 'FEE_REMINDER_DUE', overdueNumber: null } : null;

  const every = settings.overdueRepeatEveryDays;
  if (!settings.remindWhenOverdue || every < 1 || daysOverdue % every !== 0) return null;
  const n = daysOverdue / every;
  return n >= 1 && n <= settings.maxOverdueReminders ? { type: 'FEE_REMINDER_OVERDUE', overdueNumber: n } : null;
}

// The same fee, slot and due date always give the same key, whatever the settings are, so a settings change can
// never cause a reminder to be sent twice. Stored in the unique whatsapp_message_logs.dedupeKey column.
export function reminderDedupeKey(feeId: string, slot: ReminderSlot, dueDate: string): string {
  const part =
    slot.type === 'FEE_REMINDER_BEFORE' ? 'BEFORE' : slot.type === 'FEE_REMINDER_DUE' ? 'DUE' : `OVERDUE${slot.overdueNumber}`;
  return `fee:${feeId}:${part}:${dueDate}`;
}
