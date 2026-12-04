import { describe, expect, it } from 'vitest';
import { calendarDaysBetween, reminderDedupeKey, reminderSlotFor } from './reminder-schedule.js';
import type { ReminderScheduleSettings } from './reminder-schedule.js';

const DEFAULTS: ReminderScheduleSettings = {
  remindBeforeDays: 3,
  remindOnDueDate: true,
  remindWhenOverdue: true,
  overdueRepeatEveryDays: 3,
  maxOverdueReminders: 3,
};
const slot = (dueDate: string, today: string, settings: Partial<ReminderScheduleSettings> = {}) =>
  reminderSlotFor({ ...DEFAULTS, ...settings }, dueDate, today);
const BEFORE = { type: 'FEE_REMINDER_BEFORE', overdueNumber: null };
const DUE = { type: 'FEE_REMINDER_DUE', overdueNumber: null };
const overdue = (n: number) => ({ type: 'FEE_REMINDER_OVERDUE', overdueNumber: n });

// Every day from 10 days before to 20 days after the due date, with the slot it gets.
function series(dueDate: string, settings: Partial<ReminderScheduleSettings> = {}) {
  const result: Array<[number, unknown]> = [];
  for (let offset = -10; offset <= 20; offset += 1) {
    const today = new Date(Date.parse(`${dueDate}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
    const s = slot(dueDate, today, settings);
    if (s) result.push([offset, s]);
  }
  return result;
}

describe('calendarDaysBetween', () => {
  it('counts calendar days across months, years and leap days', () => {
    expect(calendarDaysBetween('2026-12-04', '2026-12-04')).toBe(0);
    expect(calendarDaysBetween('2026-12-31', '2027-01-01')).toBe(1);
    expect(calendarDaysBetween('2028-02-28', '2028-03-01')).toBe(2);
    expect(calendarDaysBetween('2026-12-04', '2026-12-01')).toBe(-3);
    expect(() => calendarDaysBetween('2026-02-30', '2026-03-01')).toThrow('Invalid date');
  });
});

describe('reminderSlotFor', () => {
  it('gives each slot only on its exact day with the default settings', () => {
    expect(series('2026-12-15')).toEqual([[-3, BEFORE], [0, DUE], [3, overdue(1)], [6, overdue(2)], [9, overdue(3)]]);
  });

  it('stops after the maximum number of overdue reminders', () => {
    expect(slot('2026-12-01', '2026-12-13')).toBeNull(); // would be overdue reminder 4
    expect(series('2026-12-15', { overdueRepeatEveryDays: 1, maxOverdueReminders: 5 }).filter(([o]) => (o as number) > 0)).toEqual([
      [1, overdue(1)], [2, overdue(2)], [3, overdue(3)], [4, overdue(4)], [5, overdue(5)],
    ]);
  });

  it('turns each kind off', () => {
    expect(series('2026-12-15', { remindBeforeDays: 0 }).map(([o]) => o)).toEqual([0, 3, 6, 9]);
    expect(series('2026-12-15', { remindOnDueDate: false }).map(([o]) => o)).toEqual([-3, 3, 6, 9]);
    expect(series('2026-12-15', { remindWhenOverdue: false }).map(([o]) => o)).toEqual([-3, 0]);
    expect(series('2026-12-15', { maxOverdueReminders: 0 }).map(([o]) => o)).toEqual([-3, 0]);
    expect(series('2026-12-15', { overdueRepeatEveryDays: 0 }).map(([o]) => o)).toEqual([-3, 0]);
  });

  it('works across month ends, year ends and 29 February', () => {
    expect(slot('2027-01-02', '2026-12-30')).toEqual(BEFORE);
    expect(slot('2026-12-30', '2027-01-02')).toEqual(overdue(1));
    expect(slot('2028-03-02', '2028-02-28', { remindBeforeDays: 3 })).toEqual(BEFORE); // 28 Feb + 3 = 2 Mar in a leap year
    expect(slot('2028-02-29', '2028-03-03')).toEqual(overdue(1));
    expect(slot('2027-03-01', '2027-02-26', { remindBeforeDays: 3 })).toEqual(BEFORE); // 26 Feb + 3 = 1 Mar
  });

  it('never gives a fee two slots on the same day', () => {
    for (const settings of [DEFAULTS, { ...DEFAULTS, remindBeforeDays: 7, overdueRepeatEveryDays: 1, maxOverdueReminders: 5 }]) {
      const offsets = series('2026-12-15', settings).map(([o]) => o);
      expect(new Set(offsets).size).toBe(offsets.length);
    }
  });
});

describe('reminderDedupeKey', () => {
  it('names the fee, the slot and the due date', () => {
    expect(reminderDedupeKey('fee-1', { type: 'FEE_REMINDER_BEFORE', overdueNumber: null }, '2026-12-15')).toBe('fee:fee-1:BEFORE:2026-12-15');
    expect(reminderDedupeKey('fee-1', { type: 'FEE_REMINDER_DUE', overdueNumber: null }, '2026-12-15')).toBe('fee:fee-1:DUE:2026-12-15');
    expect(reminderDedupeKey('fee-1', { type: 'FEE_REMINDER_OVERDUE', overdueNumber: 2 }, '2026-12-15')).toBe('fee:fee-1:OVERDUE2:2026-12-15');
  });

  it('does not change when the settings change, so a reminder cannot be sent twice', () => {
    // Before reminder sent 3 days early; the owner switches to 1 day: the 1-day reminder has the same key.
    const early = slot('2026-12-15', '2026-12-12');
    const late = slot('2026-12-15', '2026-12-14', { remindBeforeDays: 1 });
    expect(early && reminderDedupeKey('f', early, '2026-12-15')).toBe(late && reminderDedupeKey('f', late, '2026-12-15'));
    // Overdue reminder 1 sent after 3 days; the owner switches to every 4 days: reminder 1 on day 4 has the same key.
    const first = slot('2026-12-15', '2026-12-18');
    const moved = slot('2026-12-15', '2026-12-19', { overdueRepeatEveryDays: 4 });
    expect(first && reminderDedupeKey('f', first, '2026-12-15')).toBe(moved && reminderDedupeKey('f', moved, '2026-12-15'));
  });
});
