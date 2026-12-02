// Turns the ways people write an Indian mobile number in a spreadsheet into +91XXXXXXXXXX.
// Spaces, hyphens and round brackets are removed first. Then exactly one of these must remain:
//   XXXXXXXXXX, 0XXXXXXXXXX, 91XXXXXXXXXX or +91XXXXXXXXXX (X = digit).
// Anything else gives null: the number is never guessed or corrected. The result must still pass the
// sign-in phoneSchema (which, for example, requires the first of the 10 digits to be 6-9).
export function normalizeIndianPhone(raw: string): string | null {
  const compact = raw.replace(/[\s\-()]/g, '');
  let digits: string | undefined;
  if (/^\d{10}$/.test(compact)) digits = compact;
  else if (/^0\d{10}$/.test(compact)) digits = compact.slice(1);
  else if (/^91\d{10}$/.test(compact)) digits = compact.slice(2);
  else if (/^\+91\d{10}$/.test(compact)) digits = compact.slice(3);
  return digits === undefined ? null : `+91${digits}`;
}
