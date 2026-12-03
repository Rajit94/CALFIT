import { parseIsoDate } from './profile/age.js';

// IST calendar boundaries as instants. India has no daylight saving, so every IST day starts at 00:00 +05:30.
// Dates are "YYYY-MM-DD"; months are "YYYY-MM".

// The instant an IST calendar day begins.
export function istDayStart(date: string): Date {
  if (!parseIsoDate(date)) throw new Error('Invalid date');
  return new Date(`${date}T00:00:00.000+05:30`);
}

export const monthOf = (date: string): string => date.slice(0, 7);

// "2026-12" + 1 -> "2027-01"; "2026-01" - 1 -> "2025-12".
export function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const total = y * 12 + (m - 1) + n;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`;
}

// The instants an IST calendar month begins and the next one begins.
export function istMonthWindow(month: string): { start: Date; end: Date } {
  return { start: istDayStart(`${month}-01`), end: istDayStart(`${addMonths(month, 1)}-01`) };
}

// Whole calendar days from `from` to `to` ("YYYY-MM-DD"); negative when `to` is earlier.
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}
