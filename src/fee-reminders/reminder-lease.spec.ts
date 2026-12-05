import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeReminderDb } from '../../test/support/fake-reminder-db.js';
import { LeaseLostError, acquireLease, leaseGuard, releaseLease, renewLease } from './reminder-lease.js';
import type { LeaseDb } from './reminder-lease.js';

const TTL = 5 * 60_000;
const advance = (ms: number) => vi.setSystemTime(new Date(Date.now() + ms));
// The fake database, typed as the lease functions' database (the same "as never" as the other fee reminder specs).
function fakeDb(): { prisma: LeaseDb; control: ReturnType<typeof makeReminderDb>['control'] } {
  const db = makeReminderDb();
  return { prisma: db.prisma as never, control: db.control };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-04T04:30:00.000Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the job lease', () => {
  it('goes to one holder at a time, and the fence token grows with every acquisition', async () => {
    const { prisma } = fakeDb();
    const a = await acquireLease(prisma, 'job', 'A', TTL);
    expect(a).toEqual({ name: 'job', holder: 'A', fenceToken: 1 });
    expect(await acquireLease(prisma, 'job', 'B', TTL)).toBeNull();

    if (!a) throw new Error('lease expected');
    await releaseLease(prisma, a);
    expect(await acquireLease(prisma, 'job', 'B', TTL)).toEqual({ name: 'job', holder: 'B', fenceToken: 2 });
  });

  it('can be taken over once expired; the old holder then fails its guard and cannot renew or release it', async () => {
    const { prisma } = fakeDb();
    const a = await acquireLease(prisma, 'job', 'A', TTL);
    if (!a) throw new Error('lease expected');
    await expect(leaseGuard(a)(prisma)).resolves.toBeUndefined();

    advance(TTL);
    const b = await acquireLease(prisma, 'job', 'B', TTL);
    expect(b?.fenceToken).toBe(2);
    await expect(leaseGuard(a)(prisma)).rejects.toBeInstanceOf(LeaseLostError);
    expect(await renewLease(prisma, a, TTL)).toBe(false);

    await releaseLease(prisma, a); // not A's any more: changes nothing
    expect(await acquireLease(prisma, 'job', 'C', TTL)).toBeNull();
    if (!b) throw new Error('lease expected');
    await expect(leaseGuard(b)(prisma)).resolves.toBeUndefined();
  });

  it('renewal keeps it alive past the first TTL', async () => {
    const { prisma } = fakeDb();
    const a = await acquireLease(prisma, 'job', 'A', TTL);
    if (!a) throw new Error('lease expected');
    advance(TTL - 1000);
    expect(await renewLease(prisma, a, TTL)).toBe(true);
    advance(TTL - 1000);
    await expect(leaseGuard(a)(prisma)).resolves.toBeUndefined();
    expect(await acquireLease(prisma, 'job', 'B', TTL)).toBeNull();
  });

  it('a released lease fails its own guard', async () => {
    const { prisma } = fakeDb();
    const a = await acquireLease(prisma, 'job', 'A', TTL);
    if (!a) throw new Error('lease expected');
    await releaseLease(prisma, a);
    await expect(leaseGuard(a)(prisma)).rejects.toBeInstanceOf(LeaseLostError);
  });

  it('takes the row FOR SHARE in the guard, and keeps times on the database clock', async () => {
    const { prisma, control } = fakeDb();
    const a = await acquireLease(prisma, 'job', 'A', TTL);
    if (!a) throw new Error('lease expected');
    await leaseGuard(a)(prisma);
    const guardSql = control.rawCalls.find((c) => c.includes('SELECT 1 AS "ok"'));
    expect(guardSql).toContain('FOR SHARE');
    expect(control.rawCalls.filter((c) => c.includes('"job_locks"')).every((c) => !c.includes('CURRENT_TIMESTAMP'))).toBe(true);
    expect(control.rawCalls.filter((c) => c.includes('"lockedUntil"')).every((c) => c.includes("timezone('UTC', now())"))).toBe(true);
  });
});
