import { describe, expect, it } from 'vitest';
import { pinnedUntilFor } from '../broadcasts/broadcasts.service.js';
import { addMonths, daysBetween, istDayStart, istMonthWindow, monthOf } from './ist-boundaries.js';
import { pageByKey } from './key-page.js';

describe('IST day and month boundaries', () => {
  it('starts an IST day at 18:30 UTC the evening before', () => {
    expect(istDayStart('2026-12-04').toISOString()).toBe('2026-12-03T18:30:00.000Z');
    expect(istDayStart('2027-01-01').toISOString()).toBe('2026-12-31T18:30:00.000Z');
    expect(() => istDayStart('2026-02-30')).toThrow('Invalid date');
    expect(() => istDayStart('2026-12-4')).toThrow('Invalid date');
  });

  it('moves between months across year ends', () => {
    expect(monthOf('2026-12-04')).toBe('2026-12');
    expect(addMonths('2026-12', 1)).toBe('2027-01');
    expect(addMonths('2026-01', -1)).toBe('2025-12');
    expect(addMonths('2026-03', -13)).toBe('2025-02');
    expect(addMonths('2026-07', -11)).toBe('2025-08');
    expect(addMonths('2026-12', 0)).toBe('2026-12');
  });

  it('gives month windows in IST, including a leap February', () => {
    expect(istMonthWindow('2026-12')).toEqual({
      start: new Date('2026-11-30T18:30:00.000Z'),
      end: new Date('2026-12-31T18:30:00.000Z'),
    });
    expect(istMonthWindow('2028-02')).toEqual({
      start: new Date('2028-01-31T18:30:00.000Z'),
      end: new Date('2028-02-29T18:30:00.000Z'),
    });
    expect(istMonthWindow('2027-02').end).toEqual(new Date('2027-02-28T18:30:00.000Z'));
  });

  it('counts calendar days between dates', () => {
    expect(daysBetween('2026-12-04', '2026-12-04')).toBe(0);
    expect(daysBetween('2026-11-27', '2026-12-04')).toBe(7);
    expect(daysBetween('2028-02-28', '2028-03-01')).toBe(2);
    expect(daysBetween('2026-12-31', '2027-01-01')).toBe(1);
  });

  it('ends a pin at the IST midnight after the last pinned day (today is day 1)', () => {
    expect(pinnedUntilFor('2026-12-04', 1).toISOString()).toBe('2026-12-04T18:30:00.000Z');
    expect(pinnedUntilFor('2026-12-04', 7).toISOString()).toBe('2026-12-10T18:30:00.000Z');
    expect(pinnedUntilFor('2026-12-04', 30).toISOString()).toBe('2027-01-02T18:30:00.000Z');
    expect(pinnedUntilFor('2028-02-28', 2).toISOString()).toBe('2028-02-29T18:30:00.000Z');
  });
});

describe('pageByKey', () => {
  const rows = [
    { id: 'c', days: 3, name: 'asha' },
    { id: 'a', days: 10, name: 'bina' },
    { id: 'b', days: 10, name: 'asha' },
    { id: 'd', days: 3, name: 'asha' },
  ];
  const key = (r: (typeof rows)[number]) => [-r.days, r.name, r.id];

  it('sorts by the key and continues after the cursor', () => {
    const first = pageByKey(rows, key, 2, undefined);
    expect(first.items.map((r) => r.id)).toEqual(['b', 'a']);
    expect(first.nextCursor).not.toBeNull();
    const second = pageByKey(rows, key, 2, first.nextCursor!);
    expect(second.items.map((r) => r.id)).toEqual(['c', 'd']);
    expect(second.nextCursor).toBeNull();
    expect(pageByKey(rows, key, 4, undefined).nextCursor).toBeNull();
  });

  it('compares numbers as numbers, not as text', () => {
    const items = [{ n: 9 }, { n: 10 }, { n: -2 }];
    expect(pageByKey(items, (i) => [i.n], 10, undefined).items.map((i) => i.n)).toEqual([-2, 9, 10]);
  });

  it('stays correct when the row after the cursor disappears', () => {
    const first = pageByKey(rows, key, 1, undefined);
    const fewer = rows.filter((r) => r.id !== 'a');
    expect(pageByKey(fewer, key, 5, first.nextCursor!).items.map((r) => r.id)).toEqual(['c', 'd']);
  });

  it('refuses a cursor that is not a key', () => {
    for (const bad of ['%%%', Buffer.from('{"a":1}').toString('base64url'), Buffer.from('[null]').toString('base64url'), 'bm90IGpzb24']) {
      let status = 0;
      try {
        pageByKey(rows, key, 2, bad);
      } catch (e) {
        status = (e as { getStatus(): number }).getStatus();
      }
      expect([bad, status]).toEqual([bad, 400]);
    }
  });
});
