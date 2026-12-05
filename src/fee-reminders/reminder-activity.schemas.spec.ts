import { describe, expect, it } from 'vitest';
import { reminderHistoryQuerySchema } from './reminder-activity.schemas.js';

const ID = '33333333-3333-4333-8333-333333333333';
const refusedPaths = (input: unknown) => {
  const result = reminderHistoryQuerySchema.safeParse(input);
  return result.success ? null : result.error.issues.map((i) => i.path.join('.'));
};

describe('reminderHistoryQuerySchema', () => {
  it('has defaults, upper-cases the status and accepts every filter', () => {
    expect(reminderHistoryQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(reminderHistoryQuerySchema.parse({ from: '2026-12-01', to: '2026-12-31', status: 'failed', memberId: ID, limit: '10', cursor: ID }))
      .toEqual({ from: '2026-12-01', to: '2026-12-31', status: 'FAILED', memberId: ID, limit: 10, cursor: ID });
    for (const status of ['QUEUED', 'SENDING', 'SENT', 'FAILED']) expect(refusedPaths({ status })).toBeNull();
  });

  it('allows a range of at most 92 days, and one end on its own', () => {
    expect(refusedPaths({ from: '2026-10-01', to: '2026-12-31' })).toBeNull(); // 92 days
    expect(refusedPaths({ from: '2026-10-01', to: '2027-01-01' })?.includes('to')).toBe(true); // 93 days
    expect(refusedPaths({ from: '2026-12-02', to: '2026-12-01' })?.includes('to')).toBe(true);
    expect(refusedPaths({ from: '2025-01-01' })).toBeNull();
    expect(refusedPaths({ to: '2030-01-01' })).toBeNull();
  });

  it('refuses bad dates, statuses, ids, limits and cursors', () => {
    for (const [field, value] of [
      ['from', '2026-02-30'], ['to', '06-12-2026'], ['status', 'DELIVERED'], ['memberId', 'abc'], ['limit', '0'],
      ['limit', '101'], ['limit', '1.5'], ['cursor', 'not-a-cursor'],
    ] as const) {
      expect([field, value, refusedPaths({ [field]: value })?.includes(field)]).toEqual([field, value, true]);
    }
  });
});
