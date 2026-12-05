import type { PrismaService } from '../prisma/prisma.service.js';

// A lease on one job_locks row, so only one app instance runs the reminder job at a time. Times are the database's
// clock (timezone('UTC', now()), stored like Prisma stores dates), so app servers with skewed clocks agree.
//
// Fencing: every acquisition increments fenceToken. The guard, run first inside every queue and claim transaction,
// checks this holder still has this token and the lease has not expired, and takes the row FOR SHARE. A takeover
// is an UPDATE of that row, so it waits until such a transaction commits: an instance that has lost its lease can
// finish the transaction it is in, but never start another one.
//
// Lock order for reminder code: this row (FOR SHARE), then the gym's reminder settings row (FOR UPDATE), then rows.

export type LeaseDb = Pick<PrismaService, '$queryRaw' | '$executeRaw'>;

export interface Lease {
  name: string;
  holder: string;
  fenceToken: number;
}

export class LeaseLostError extends Error {
  constructor() {
    super('The reminder job lease was lost');
    this.name = 'LeaseLostError';
  }
}

// The lease, or null when another holder has it and it has not expired.
export async function acquireLease(db: LeaseDb, name: string, holder: string, ttlMs: number): Promise<Lease | null> {
  await db.$executeRaw`
    INSERT INTO "job_locks" ("name", "holder", "fenceToken", "lockedUntil", "updatedAt")
    VALUES (${name}, NULL, 0, NULL, timezone('UTC', now()))
    ON CONFLICT ("name") DO NOTHING`;
  const rows = await db.$queryRaw<Array<{ fenceToken: number }>>`
    UPDATE "job_locks"
    SET "holder" = ${holder},
        "fenceToken" = "fenceToken" + 1,
        "lockedUntil" = timezone('UTC', now()) + ${ttlMs}::int * interval '1 millisecond',
        "updatedAt" = timezone('UTC', now())
    WHERE "name" = ${name} AND ("lockedUntil" IS NULL OR "lockedUntil" <= timezone('UTC', now()))
    RETURNING "fenceToken"`;
  const row = rows[0];
  return row ? { name, holder, fenceToken: row.fenceToken } : null;
}

// For the queue's and the sender's `guard` option.
export function leaseGuard(lease: Lease): (tx: LeaseDb) => Promise<void> {
  return async (tx) => {
    const rows = await tx.$queryRaw<Array<{ ok: number }>>`
      SELECT 1 AS "ok" FROM "job_locks"
      WHERE "name" = ${lease.name} AND "holder" = ${lease.holder} AND "fenceToken" = ${lease.fenceToken}::int
        AND "lockedUntil" > timezone('UTC', now())
      FOR SHARE`;
    if (rows.length !== 1) throw new LeaseLostError();
  };
}

// False when the lease is no longer this holder's (expired and taken over, or released).
export async function renewLease(db: LeaseDb, lease: Lease, ttlMs: number): Promise<boolean> {
  const rows = await db.$queryRaw<Array<{ fenceToken: number }>>`
    UPDATE "job_locks"
    SET "lockedUntil" = timezone('UTC', now()) + ${ttlMs}::int * interval '1 millisecond',
        "updatedAt" = timezone('UTC', now())
    WHERE "name" = ${lease.name} AND "holder" = ${lease.holder} AND "fenceToken" = ${lease.fenceToken}::int
      AND "lockedUntil" > timezone('UTC', now())
    RETURNING "fenceToken"`;
  return rows.length === 1;
}

// Lets the next tick (on any instance) start at once. Does nothing if the lease is already someone else's.
export async function releaseLease(db: LeaseDb, lease: Lease): Promise<void> {
  await db.$executeRaw`
    UPDATE "job_locks"
    SET "lockedUntil" = NULL, "updatedAt" = timezone('UTC', now())
    WHERE "name" = ${lease.name} AND "holder" = ${lease.holder} AND "fenceToken" = ${lease.fenceToken}::int`;
}
