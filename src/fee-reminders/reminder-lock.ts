import type { PrismaService } from '../prisma/prisma.service.js';

// The one per-gym lock for every WhatsApp fee reminder write: the gym's gym_reminder_settings row.
//
// It is deliberately NOT the gyms row. Inserting a row with a foreign key briefly locks the row it points to, and
// that conflicts with FOR UPDATE. Plan sending locks a gym_members row and then inserts rows pointing at the gym;
// reminder queueing inserts message rows pointing at gym_members. If reminders held the gyms row, the two would
// deadlock. Nothing points at gym_reminder_settings, so this lock cannot take part in such a cycle.
//
// Lock order for reminder code: job lease (FOR SHARE), then this row (FOR UPDATE), then whatever the inserts lock.
// The row is created first if it is missing (database defaults: reminders off), then locked. updatedAt is set
// explicitly because @updatedAt does not apply to raw SQL; timezone('UTC', now()) stores UTC like Prisma does,
// whatever the database session's time zone is.

export type ReminderLockDb = Pick<PrismaService, '$executeRaw' | '$queryRaw'>;

export async function lockReminderSettings(tx: ReminderLockDb, gymId: string): Promise<void> {
  await tx.$executeRaw`INSERT INTO "gym_reminder_settings" ("id", "gymId", "updatedAt") VALUES (gen_random_uuid(), ${gymId}::uuid, timezone('UTC', now())) ON CONFLICT ("gymId") DO NOTHING`;
  await tx.$queryRaw`SELECT "id" FROM "gym_reminder_settings" WHERE "gymId" = ${gymId}::uuid FOR UPDATE`;
}
