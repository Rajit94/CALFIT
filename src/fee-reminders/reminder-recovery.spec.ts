import { describe, expect, it } from 'vitest';
import { makeReminderDb } from '../../test/support/fake-reminder-db.js';
import type { Row } from '../../test/support/fake-gym-db.js';
import { recoverReminders } from './reminder-recovery.js';

const NOW = new Date('2026-12-04T05:00:00.000Z'); // 10:30 IST, 4 December
const TODAY = '2026-12-04';
const MINUTE = 60_000;
const day = (date: string) => new Date(`${date}T00:00:00.000Z`);
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * MINUTE);

function setup() {
  const db = makeReminderDb();
  const gymA = 'aaaaaaaa-0000-4000-8000-000000000001';
  const gymB = 'bbbbbbbb-0000-4000-8000-000000000002';
  const log = (over: Row) =>
    db.seed.log({ type: 'FEE_REMINDER_DUE', status: 'QUEUED', reminderDate: day(TODAY), queuedAt: ago(60), sentAt: null, ...over });
  const usage = (gymId: string, period: string, sentCount: number, failedCount = 0) =>
    db.seed.usage({ gymId, period, sentCount, failedCount });
  const guards: string[] = [];
  const recover = (guard: (tx: unknown) => Promise<void> = async () => void guards.push('ok')) =>
    recoverReminders(db.prisma as never, { today: TODAY, clock: () => NOW, guard });
  const counts = (gymId: string, period: string) => {
    const row = db.state.usage.find((u) => u.gymId === gymId && u.period === period);
    return row ? [row.sentCount, row.failedCount] : null;
  };
  return { db, gymA, gymB, log, usage, recover, counts, guards };
}

describe('recovering reminders no run will finish', () => {
  it('gives up on a message SENDING for more than 15 minutes since its claim: UNKNOWN_OUTCOME, allowance kept', async () => {
    const { gymA, log, usage, recover, counts } = setup();
    usage(gymA, '2026-12', 3);
    const stale = log({ gymId: gymA, status: 'SENDING', queuedAt: ago(120), sentAt: ago(16) });
    const fresh = log({ gymId: gymA, status: 'SENDING', queuedAt: ago(120), sentAt: ago(14) }); // queued long ago, claimed recently
    const atLimit = log({ gymId: gymA, status: 'SENDING', queuedAt: ago(120), sentAt: ago(15) });

    expect(await recover()).toEqual({ unknown: 1, expired: 0 });
    expect(stale).toMatchObject({ status: 'FAILED', errorCode: 'UNKNOWN_OUTCOME', errorMessage: 'STALE_SENDING', sentAt: null });
    expect(stale.failedAt).toBeInstanceOf(Date);
    expect([fresh.status, atLimit.status]).toEqual(['SENDING', 'SENDING']);
    expect(counts(gymA, '2026-12')).toEqual([3, 1]);
  });

  it('uses the queue time for a SENDING row that has no claim time', async () => {
    const { gymA, log, usage, recover } = setup();
    usage(gymA, '2026-12', 2);
    const old = log({ gymId: gymA, status: 'SENDING', queuedAt: ago(30), sentAt: null });
    const recent = log({ gymId: gymA, status: 'SENDING', queuedAt: ago(5), sentAt: null });
    expect(await recover()).toEqual({ unknown: 1, expired: 0 });
    expect([old.status, recent.status]).toEqual(['FAILED', 'SENDING']);
  });

  it('expires QUEUED reminders of earlier IST days and returns their allowance to their own month', async () => {
    const { gymA, log, usage, recover, counts } = setup();
    usage(gymA, '2026-11', 4);
    usage(gymA, '2026-12', 2);
    const lastMonth = log({ gymId: gymA, reminderDate: day('2026-11-30') });
    const yesterday = log({ gymId: gymA, reminderDate: day('2026-12-03') });
    const today = log({ gymId: gymA, reminderDate: day(TODAY) });

    expect(await recover()).toEqual({ unknown: 0, expired: 2 });
    expect(lastMonth).toMatchObject({ status: 'FAILED', errorCode: 'EXPIRED' });
    expect(yesterday).toMatchObject({ status: 'FAILED', errorCode: 'EXPIRED' });
    expect(today.status).toBe('QUEUED');
    expect([counts(gymA, '2026-11'), counts(gymA, '2026-12')]).toEqual([[3, 0], [1, 0]]);
  });

  it('leaves SENT, FAILED, other message types and today\'s QUEUED alone, and runs once per gym under the guard', async () => {
    const { gymA, gymB, log, usage, recover, guards, db } = setup();
    usage(gymA, '2026-12', 1);
    usage(gymB, '2026-12', 1);
    log({ gymId: gymA, status: 'SENT', sentAt: ago(60) });
    log({ gymId: gymA, status: 'FAILED', reminderDate: day('2026-12-01') });
    log({ gymId: gymA, type: 'FEE_RECEIPT', status: 'QUEUED', reminderDate: null, queuedAt: ago(3000) });
    log({ gymId: gymA, reminderDate: day('2026-12-02') });
    log({ gymId: gymA, status: 'SENDING', sentAt: ago(20) });
    log({ gymId: gymB, reminderDate: day('2026-12-02') });

    expect(await recover()).toEqual({ unknown: 1, expired: 2 });
    expect(guards).toEqual(['ok', 'ok']); // one transaction per gym
    expect(db.state.logs.filter((l) => l.status !== 'FAILED').map((l) => l.status).sort()).toEqual(['QUEUED', 'SENT']);
  });

  it('changes nothing when the guard refuses (lease lost)', async () => {
    const { gymA, log, usage, recover, counts } = setup();
    usage(gymA, '2026-12', 1);
    const row = log({ gymId: gymA, reminderDate: day('2026-12-01') });
    await expect(
      recover(async () => {
        throw new Error('lease lost');
      }),
    ).rejects.toThrow('lease lost');
    expect(row.status).toBe('QUEUED');
    expect(counts(gymA, '2026-12')).toEqual([1, 0]);
  });

  it('does nothing when there is nothing to recover', async () => {
    const { recover, guards } = setup();
    expect(await recover()).toEqual({ unknown: 0, expired: 0 });
    expect(guards).toEqual([]);
  });
});
