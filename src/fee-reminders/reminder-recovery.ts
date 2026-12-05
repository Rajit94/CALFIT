import { fromDateOnly, toDateOnly } from '../common/profile/age.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import {
  FEE_REMINDER_TYPES,
  REMINDER_EXPIRED,
  REMINDER_STALE_SENDING,
  REMINDER_STALE_SENDING_MS,
  REMINDER_UNKNOWN_OUTCOME,
} from './reminder-constants.js';
import type { LeaseDb } from './reminder-lease.js';
import { adjustUsage } from './reminder-send.service.js';

// Step 7's clean-up of fee reminders that no run will finish, one transaction per gym:
//
//   stale SENDING  claimed (sentAt) more than 15 minutes ago, e.g. the process stopped between handing the message
//                  to the provider and recording the outcome. It may have been delivered, so it is never resent:
//                  FAILED, UNKNOWN_OUTCOME (errorMessage STALE_SENDING), sentCount unchanged, failedCount +1.
//                  A SENDING row without sentAt (claimed before sentAt was recorded) uses queuedAt instead.
//   expired QUEUED a reminder for an earlier IST day: never sent late. FAILED, EXPIRED, sentCount -1.
//
// Each change is conditional on the row's status, with its usage change in the same transaction, so nothing is
// counted twice, and it adjusts the month the allowance was reserved in. The guard (the job's lease) runs first.

type RecoveryTx = Pick<PrismaService, 'whatsAppMessageLog' | 'gymMessageUsage'> & LeaseDb;

export interface RecoveryResult {
  unknown: number;
  expired: number;
}

export async function recoverReminders(
  db: Pick<PrismaService, 'whatsAppMessageLog' | '$transaction'>,
  options: { today: string; clock: () => Date; guard: (tx: LeaseDb) => Promise<void> },
): Promise<RecoveryResult> {
  const result: RecoveryResult = { unknown: 0, expired: 0 };
  const where = recoverableWhere(options.today, new Date(options.clock().getTime() - REMINDER_STALE_SENDING_MS));
  const gyms = await db.whatsAppMessageLog.findMany({
    where,
    select: { gymId: true },
    distinct: ['gymId'],
    orderBy: { gymId: 'asc' },
  });

  for (const { gymId } of gyms) {
    const counts = await db.$transaction(async (tx) => recoverGym(tx, gymId, where, options.guard));
    result.unknown += counts.unknown;
    result.expired += counts.expired;
  }
  return result;
}

function recoverableWhere(today: string, staleBefore: Date): Prisma.WhatsAppMessageLogWhereInput {
  return {
    type: { in: [...FEE_REMINDER_TYPES] },
    OR: [
      { status: 'SENDING', sentAt: { lt: staleBefore } },
      { status: 'SENDING', sentAt: null, queuedAt: { lt: staleBefore } },
      { status: 'QUEUED', reminderDate: { lt: fromDateOnly(today) } },
    ],
  };
}

async function recoverGym(
  tx: RecoveryTx,
  gymId: string,
  where: Prisma.WhatsAppMessageLogWhereInput,
  guard: (tx: LeaseDb) => Promise<void>,
): Promise<RecoveryResult> {
  await guard(tx);
  const result: RecoveryResult = { unknown: 0, expired: 0 };
  const rows = await tx.whatsAppMessageLog.findMany({
    where: { AND: [{ gymId }, where] },
    select: { id: true, status: true, reminderDate: true, queuedAt: true },
    orderBy: { id: 'asc' },
  });
  for (const row of rows) {
    // The month the allowance was reserved in: the reminder's IST date.
    const period = (row.reminderDate ? toDateOnly(row.reminderDate) : toDateOnly(row.queuedAt)).slice(0, 7);
    if (row.status === 'SENDING') {
      const done = await tx.whatsAppMessageLog.updateMany({
        where: { id: row.id, status: 'SENDING' },
        data: {
          status: 'FAILED',
          errorCode: REMINDER_UNKNOWN_OUTCOME,
          errorMessage: REMINDER_STALE_SENDING,
          failedAt: new Date(),
          sentAt: null,
        },
      });
      if (done.count === 1) {
        await adjustUsage(tx, gymId, period, { sentCount: 0, failedCount: 1 });
        result.unknown += 1;
      }
    } else {
      const done = await tx.whatsAppMessageLog.updateMany({
        where: { id: row.id, status: 'QUEUED' },
        data: { status: 'FAILED', errorCode: REMINDER_EXPIRED, failedAt: new Date() },
      });
      if (done.count === 1) {
        await adjustUsage(tx, gymId, period, { sentCount: -1, failedCount: 0 });
        result.expired += 1;
      }
    }
  }
  return result;
}
