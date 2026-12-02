import { describe, expect, it } from 'vitest';
import { phoneSchema } from '../auth/validation.js';
import { normalizeIndianPhone } from './import-phone.js';

describe('normalizeIndianPhone', () => {
  it('accepts the four approved formats, ignoring spaces, hyphens and brackets', () => {
    for (const raw of [
      '9876543210',
      '09876543210',
      '919876543210',
      '+919876543210',
      '+91 98765-43210',
      '(98765) 43210',
      ' 98765 43210 ',
      '+91-98765-43210',
      '0 98765 43210',
    ]) {
      expect([raw, normalizeIndianPhone(raw)]).toEqual([raw, '+919876543210']);
    }
  });

  it('never guesses: anything else is refused', () => {
    for (const raw of [
      '',
      '987654321', // 9 digits
      '98765432101', // 11 digits not starting with 0
      '+19876543210',
      '0919876543210',
      '0091 9876543210',
      '++919876543210',
      '+91987654321',
      '9.87654E+09', // Excel scientific notation
      '98765abcde',
      '98765.43210',
    ]) {
      expect([raw, normalizeIndianPhone(raw)]).toEqual([raw, null]);
    }
  });

  it('leaves the mobile-number rule to the sign-in phone schema', () => {
    const normalized = normalizeIndianPhone('5876543210');
    expect(normalized).toBe('+915876543210');
    expect(phoneSchema.safeParse(normalized).success).toBe(false);
    expect(phoneSchema.safeParse(normalizeIndianPhone('6876543210')).success).toBe(true);
  });
});
