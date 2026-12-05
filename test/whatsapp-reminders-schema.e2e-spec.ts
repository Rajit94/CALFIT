import { readFileSync } from 'node:fs';
import { randomBytes, randomInt } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { istDateString } from '../src/common/profile/age.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import { ALLOWED_TEST_DATABASES } from './support/e2e-env.js';

// Step 1 of WhatsApp Fee Reminders: the migration's safeguards. No reminder code exists yet.
// The database guard already ran (see test/support/e2e-setup.ts) before this file was loaded.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let app: INestApplication;
let prisma: PrismaService;
let baseUrl = '';

const tag = randomBytes(3).toString('hex');
const phones: string[] = [];
// Today's IST calendar date, the same convention reminder eligibility uses for the under-18 rule
// (ageInYears(dateOfBirth, istDateString())). dobFor() builds dates of birth relative to it.
const today = istDateString();
const MIGRATION = 'prisma/migrations/20261204000000_whatsapp_reminders_foundation/migration.sql';
const DEFAULT_SETTINGS = {
  whatsappEnabled: false,
  remindBeforeDays: 3,
  remindOnDueDate: true,
  remindWhenOverdue: true,
  overdueRepeatEveryDays: 3,
  maxOverdueReminders: 3,
  sendReceipts: true,
};

beforeAll(async () => {
  const { AppModule } = await import('../src/app.module.js');
  const { PrismaService: PrismaServiceClass } = await import('../src/prisma/prisma.service.js');
  const { createRequestLogger } = await import('../src/common/logging/request-logger.js');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.setGlobalPrefix('api/v1');
  app.use(createRequestLogger({ log: () => undefined, warn: () => undefined, error: () => undefined }));
  await app.init();
  prisma = app.get(PrismaServiceClass);
  const rows = await prisma.$queryRaw<Array<{ db: string }>>`SELECT current_database() AS db`;
  const connected = rows[0]?.db ?? '(unknown)';
  if (!ALLOWED_TEST_DATABASES.includes(connected)) {
    await app.close();
    throw new Error(`Refusing to run: connected to "${connected}", which is not a test database.`);
  }
  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
}, 60_000);

afterAll(async () => {
  try {
    if (prisma) {
      await prisma.jobLock.deleteMany({ where: { name: { startsWith: `e2e-${tag}-` } } });
      const users = await prisma.user.findMany({ where: { phone: { in: phones } }, select: { id: true } });
      const ids = users.map((u) => u.id);
      // Reminder settings, message logs, usage rows and memberships cascade with the gym.
      await prisma.gym.deleteMany({ where: { createdById: { in: ids } } });
      await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
      await prisma.otpRequest.deleteMany({ where: { phone: { in: phones } } });
      await prisma.user.deleteMany({ where: { id: { in: ids } } });
    }
  } finally {
    await app?.close();
  }
});

// ---------------------------------------------------------------- helpers

function newPhone(): string {
  const phone = `+919${String(randomInt(0, 1_000_000_000)).padStart(9, '0')}`;
  phones.push(phone);
  return phone;
}

async function api(method: string, path: string, opts: { body?: unknown; token?: string } = {}) {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const res = await fetch(`${baseUrl}/api/v1${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  const text = await res.text();
  let json: Json = {};
  try {
    json = text ? (JSON.parse(text) as Json) : {};
  } catch {
    /* not JSON */
  }
  return { status: res.status, json, text };
}

async function signIn(phone = newPhone()): Promise<{ phone: string; token: string }> {
  expect((await api('POST', '/auth/otp/request', { body: { phone } })).status).toBe(200);
  const res = await api('POST', '/auth/otp/verify', { body: { phone, code: '123456', acceptedTerms: true } });
  expect(res.status).toBe(200);
  return { phone, token: res.json.accessToken as string };
}

function dobFor(ageYears: number): string {
  const d = new Date(`${today}T00:00:00.000Z`);
  d.setUTCFullYear(d.getUTCFullYear() - ageYears);
  d.setUTCDate(d.getUTCDate() - 30);
  return d.toISOString().slice(0, 10);
}

interface Person {
  phone: string;
  token: string;
  id: string;
}

async function adult(label: string, phone?: string): Promise<Person> {
  const session = await signIn(phone);
  const res = await api('PUT', '/users/me/profile', {
    token: session.token,
    body: { name: `User ${label}`, username: `e2e${tag}${label}`, dateOfBirth: dobFor(30) },
  });
  expect(res.status).toBe(200);
  return { ...session, id: (await prisma.user.findUniqueOrThrow({ where: { phone: session.phone } })).id };
}

async function createGym(token: string, name: string): Promise<Json> {
  const res = await api('POST', '/gyms', { token, body: { name: `${name} ${tag}`, city: 'Jabalpur', latitude: 23.18, longitude: 79.98 } });
  expect(res.status).toBe(201);
  return res.json;
}

async function gymWithMember(label: string) {
  const owner = await adult(label);
  const gym = await createGym(owner.token, `Reminders ${label}`);
  const member = await prisma.gymMember.create({
    data: { gymId: gym.id, role: 'MEMBER', status: 'ACTIVE', invitedName: 'Member', invitedPhone: newPhone() },
  });
  return { owner, gym, member };
}

const settingsOf = (gymId: string) =>
  prisma.gymReminderSettings.findUniqueOrThrow({
    where: { gymId },
    select: {
      whatsappEnabled: true, remindBeforeDays: true, remindOnDueDate: true, remindWhenOverdue: true,
      overdueRepeatEveryDays: true, maxOverdueReminders: true, sendReceipts: true,
    },
  });

const log = (gymId: string, gymMemberId: string, data: Json) =>
  prisma.whatsAppMessageLog.create({ data: { gymId, gymMemberId, toPhone: '+910000000000', type: 'FEE_REMINDER_DUE', ...data } as never });

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

// ------------------------------------------------------------------ tests

describe('reminders are disabled by default', () => {
  it('creates new gyms with WhatsApp reminders disabled and the other defaults unchanged', async () => {
    const owner = await adult('n');
    const gym = await createGym(owner.token, 'Reminders new');
    expect(await settingsOf(gym.id)).toEqual(DEFAULT_SETTINGS);
  });

  it('has a database default of false, without relying on the application', async () => {
    const [column] = await prisma.$queryRaw<Array<{ column_default: string }>>`
      SELECT column_default FROM information_schema.columns
      WHERE table_name = 'gym_reminder_settings' AND column_name = 'whatsappEnabled'`;
    expect(column?.column_default).toBe('false');

    const owner = await adult('d');
    const gym = await createGym(owner.token, 'Reminders raw');
    await prisma.gymReminderSettings.delete({ where: { gymId: gym.id } });
    await prisma.$executeRaw`
      INSERT INTO "gym_reminder_settings" ("id", "gymId", "updatedAt") VALUES (gen_random_uuid(), ${gym.id}::uuid, now())`;
    expect((await settingsOf(gym.id)).whatsappEnabled).toBe(false);
  });

  it("disables settings that were enabled before the migration ran (the migration's own UPDATE)", async () => {
    const sql = readFileSync(MIGRATION, 'utf8');
    expect(sql).not.toMatch(/\bDROP\b/i); // the migration must not drop anything
    const updates = sql.match(/^UPDATE "gym_reminder_settings"[^\r\n]*;/gm) ?? []; // also fine with CRLF checkouts
    expect(updates).toEqual(['UPDATE "gym_reminder_settings" SET "whatsappEnabled" = false WHERE "whatsappEnabled" = true;']);

    const owner = await adult('u');
    const gym = await createGym(owner.token, 'Reminders legacy');
    const rolledBack = new Error('roll back');
    // Simulate a gym that existed before the migration, run the migration's UPDATE, then roll everything back.
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.gymReminderSettings.update({ where: { gymId: gym.id }, data: { whatsappEnabled: true } });
        await tx.$executeRawUnsafe(updates[0]!);
        const after = await tx.gymReminderSettings.findUniqueOrThrow({ where: { gymId: gym.id } });
        expect(after.whatsappEnabled).toBe(false);
        throw rolledBack;
      }),
    ).rejects.toBe(rolledBack);
    expect((await settingsOf(gym.id)).whatsappEnabled).toBe(false);
  });
});

describe('constraints added for safe sending', () => {
  it('allows at most one fee reminder per membership per IST day', async () => {
    const { gym, member } = await gymWithMember('s');
    await log(gym.id, member.id, { reminderDate: day('2026-12-04'), dedupeKey: `e2e-${tag}-a` });
    await expect(
      log(gym.id, member.id, { type: 'FEE_REMINDER_OVERDUE', reminderDate: day('2026-12-04'), dedupeKey: `e2e-${tag}-b` }),
    ).rejects.toMatchObject({ code: 'P2002' });
    await log(gym.id, member.id, { reminderDate: day('2026-12-05'), dedupeKey: `e2e-${tag}-c` });

    // Another membership, same day: its own slot.
    const other = await prisma.gymMember.create({
      data: { gymId: gym.id, role: 'MEMBER', status: 'ACTIVE', invitedName: 'Other', invitedPhone: newPhone() },
    });
    await log(gym.id, other.id, { reminderDate: day('2026-12-04') });

    // Non-reminder messages carry no date and do not use the slot.
    await log(gym.id, member.id, { type: 'BROADCAST' });
    await log(gym.id, member.id, { type: 'BROADCAST' });
    expect(await prisma.whatsAppMessageLog.count({ where: { gymId: gym.id } })).toBe(5);
  });

  it('requires both a membership and a reminder date on every fee reminder type', async () => {
    const { gym, member } = await gymWithMember('r');
    const refused = /whatsapp_message_logs_fee_reminder_has_member_and_date/;
    for (const type of ['FEE_REMINDER_BEFORE', 'FEE_REMINDER_DUE', 'FEE_REMINDER_OVERDUE']) {
      // No reminder date.
      await expect(log(gym.id, member.id, { type })).rejects.toThrow(refused);
      // No membership: Postgres unique indexes allow many NULLs, so the slot index alone would not stop these.
      await expect(
        prisma.whatsAppMessageLog.create({
          data: { gymId: gym.id, toPhone: '+910000000000', type, reminderDate: day('2026-12-04') } as never,
        }),
      ).rejects.toThrow(refused);
    }
    // A membership-less row is still fine for other message types.
    await prisma.whatsAppMessageLog.create({ data: { gymId: gym.id, toPhone: '+910000000000', type: 'BROADCAST' } as never });
    expect(await prisma.whatsAppMessageLog.count({ where: { gymId: gym.id } })).toBe(1);
  });

  it('deletes reminder rows with their gym, and refuses a hard delete of a membership that has fee reminders', async () => {
    const { gym, member } = await gymWithMember('x');
    await log(gym.id, member.id, { reminderDate: day('2026-12-04') });
    // The app never hard-deletes memberships (removal sets status REMOVED). If something ever does, the foreign key
    // would set gymMemberId to NULL on the fee reminder, which the CHECK refuses: the history must be dealt with first.
    await expect(prisma.gymMember.delete({ where: { id: member.id } })).rejects.toThrow(
      /whatsapp_message_logs_fee_reminder_has_member_and_date/,
    );
    await prisma.gym.delete({ where: { id: gym.id } }); // gym deletion cascades to memberships and message logs
    expect(await prisma.whatsAppMessageLog.count({ where: { gymId: gym.id } })).toBe(0);
  });

  it('keeps the dedupe key unique and accepts the SENDING status', async () => {
    const { gym, member } = await gymWithMember('k');
    const row = await log(gym.id, member.id, { reminderDate: day('2026-12-04'), dedupeKey: `e2e-${tag}-k`, status: 'SENDING' });
    expect(row.status).toBe('SENDING');
    await expect(log(gym.id, member.id, { reminderDate: day('2026-12-06'), dedupeKey: `e2e-${tag}-k` })).rejects.toMatchObject({ code: 'P2002' });
  });

  it('refuses usage counters below zero', async () => {
    const { gym } = await gymWithMember('c');
    const usage = await prisma.gymMessageUsage.create({ data: { gymId: gym.id, period: '2026-12', sentCount: 1 } });
    await prisma.$executeRaw`UPDATE "gym_message_usage" SET "sentCount" = "sentCount" - 1 WHERE "id" = ${usage.id}::uuid`;
    await expect(
      prisma.$executeRaw`UPDATE "gym_message_usage" SET "sentCount" = "sentCount" - 1 WHERE "id" = ${usage.id}::uuid`,
    ).rejects.toThrow(/gym_message_usage_counts_non_negative/);
    await expect(
      prisma.$executeRaw`UPDATE "gym_message_usage" SET "failedCount" = -1 WHERE "id" = ${usage.id}::uuid`,
    ).rejects.toThrow(/gym_message_usage_counts_non_negative/);
    expect(await prisma.gymMessageUsage.findUniqueOrThrow({ where: { id: usage.id } })).toMatchObject({ sentCount: 0, failedCount: 0 });
  });

  it('creates job locks released, with fence token 0, and refuses a negative token', async () => {
    const name = `e2e-${tag}-lock`;
    await prisma.$executeRaw`INSERT INTO "job_locks" ("name") VALUES (${name})`;
    expect(await prisma.jobLock.findUniqueOrThrow({ where: { name } })).toMatchObject({ holder: null, fenceToken: 0, lockedUntil: null });
    await expect(prisma.$executeRaw`UPDATE "job_locks" SET "fenceToken" = -1 WHERE "name" = ${name}`).rejects.toThrow(
      /job_locks_fence_token_non_negative/,
    );
  });
});
