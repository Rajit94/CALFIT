import { describe, expect, it } from 'vitest';
import { parseImportDate } from './import-date.js';

describe('parseImportDate', () => {
  it('accepts YYYY-MM-DD, DD/MM/YYYY and DD-MM-YYYY', () => {
    expect(parseImportDate('2026-12-01')).toBe('2026-12-01');
    expect(parseImportDate('01/12/2026')).toBe('2026-12-01');
    expect(parseImportDate('01-12-2026')).toBe('2026-12-01');
    expect(parseImportDate(' 29/02/2028 ')).toBe('2028-02-29');
  });

  it('refuses impossible dates, MM/DD dates with a day over 12, and other formats', () => {
    for (const raw of [
      '31/02/2026',
      '29-02-2027',
      '12/31/2026',
      '1/12/2026',
      '01/12/26',
      '2026/12/01',
      '01-12/2026',
      '2026-13-01',
      '2026-2-1',
      '01.12.2026',
      '',
    ]) {
      expect([raw, parseImportDate(raw)]).toEqual([raw, null]);
    }
  });
});
