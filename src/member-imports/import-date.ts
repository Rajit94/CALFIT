import { parseIsoDate } from '../common/profile/age.js';

const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_FIRST = /^(\d{2})([/-])(\d{2})\2(\d{4})$/; // DD/MM/YYYY or DD-MM-YYYY (same separator twice)

// Accepts only YYYY-MM-DD, DD/MM/YYYY and DD-MM-YYYY, and returns YYYY-MM-DD for a real calendar date.
// Anything else gives null. MM/DD/YYYY is not accepted: a date like 12/31/2026 has no month 31 and is
// refused, but a US date whose day is 12 or less (03/04/2026) cannot be told apart and is read as DD/MM.
export function parseImportDate(raw: string): string | null {
  const value = raw.trim();
  let iso: string | undefined;
  if (ISO.test(value)) {
    iso = value;
  } else {
    const m = DAY_FIRST.exec(value);
    if (m) iso = `${m[4]}-${m[3]}-${m[1]}`;
  }
  if (iso === undefined || parseIsoDate(iso) === null) return null;
  return iso;
}
