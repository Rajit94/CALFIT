import { randomBytes, randomInt } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { addDays } from '../src/common/date-only.js';
import { istDateString } from '../src/common/profile/age.js';
import type { FeeReminderType } from '../src/fee-reminders/reminder-constants.js';
import type { ReminderTemplate } from '../src/fee-reminders/reminder-availability.service.js';
import type { ReminderJobService } from '../src/fee-reminders/reminder-job.service.js';
import type { QueueResult, ReminderQueueService } from '../src/fee-reminders/reminder-queue.service.js';
import type { ReminderSendService } from '../src/fee-reminders/reminder-send.service.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import type { WhatsAppSender } from '../src/whatsapp/whatsapp-sender.js';
import { ALLOWED_TEST_DATABASES } from './support/e2e-env.js';

// WhatsApp fee reminders. Every test that needs approved templates lives in this one suite (see the guard below).
// The e2e environment fixes WHATSAPP_PROVIDER=console, so the provider is always configured here.
// The database guard already ran (see test/support/e2e-setup.ts) before this file was loaded.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let app: INestApplication;
let prisma: PrismaService;
let baseUrl = '';

const tag = randomBytes(3).toString('hex');
const phones: string[] = [];
const today = istDateString();
const month = today.slice(0, 7);
const UNKNOWN_ID = '33333333-3333-4333-8333-333333333333';
const REMINDER_TYPES = ['FEE_REMINDER_BEFORE', 'FEE_REMINDER_DUE', 'FEE_REMINDER_OVERDUE'] as const;
const DEFAULT_SCHEDULE = {
  whatsappEnabled: false,
  remindBeforeDays: 3,
  remindOnDueDate: true,
  remindWhenOverdue: true,
  overdueRepeatEveryDays: 3,
  maxOverdueReminders: 3,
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

// whatsapp_templates is shared by every gym. This suite is the only one that adds templates; its own names start
// with e2e_. Leftovers from an interrupted run are removed first, and the suite stops if any other approved fee
// reminder template exists in the scratch database, because that would change what "available" means here.
beforeAll(async () => {
  await prisma.whatsAppTemplate.deleteMany({ where: { name: { startsWith: 'e2e_' } } });
  const foreign = await prisma.whatsAppTemplate.count({
    where: { status: 'APPROVED', messageType: { in: [...REMINDER_TYPES] } },
  });
  if (foreign > 0) {
    throw new Error(`calfit_scratch has ${foreign} approved fee reminder template(s) not created by this suite; remove them first.`);
  }
});

afterAll(async () => {
  try {
    if (prisma) {
      await prisma.whatsAppTemplate.deleteMany({ where: { name: { startsWith: 'e2e_' } } });
      const users = await prisma.user.findMany({ where: { phone: { in: phones } }, select: { id: true } });
      const ids = users.map((u) => u.id);
      // Reminder settings, usage rows, memberships, fees and message logs cascade with the gym. Audit rows are
      // removed by gym (the queue's summaries have no actor) and by actor.
      const gymIds = (await prisma.gym.findMany({ where: { createdById: { in: ids } }, select: { id: true } })).map((g) => g.id);
      await prisma.auditLog.deleteMany({ where: { gymId: { in: gymIds } } });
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

async function activeMember(owner: Person, gym: Json, person: Person, whatsappConsent = false): Promise<string> {
  expect((await api('POST', '/gyms/join', { token: person.token, body: { code: gym.code, whatsappConsent } })).status).toBe(200);
  const row = await prisma.gymMember.findFirstOrThrow({ where: { gymId: gym.id, userId: person.id, role: 'MEMBER' } });
  expect((await api('POST', `/gyms/${gym.id}/join-requests/${row.id}/approve`, { token: owner.token })).status).toBe(200);
  return row.id;
}


const settingsPath = (gymId: string) => `/gyms/${gymId}/reminders/settings`;
const getSettings = (token: string, gymId: string) => api('GET', settingsPath(gymId), { token });
const patchSettings = (token: string, gymId: string, body: Json) => api('PATCH', settingsPath(gymId), { token, body });
const enable = (token: string, gymId: string, body: Json = { confirm: true }) =>
  api('POST', `/gyms/${gymId}/reminders/enable`, { token, body });
const disable = (token: string, gymId: string) => api('POST', `/gyms/${gymId}/reminders/disable`, { token });
const reminderAudits = async (gymId: string) =>
  (
    await prisma.auditLog.findMany({
      where: { gymId, action: { startsWith: 'reminder_settings.' } },
      orderBy: { createdAt: 'asc' },
    })
  ).map((a) => ({ actorId: a.actorId, action: a.action, entityType: a.entityType, entityId: a.entityId, metadata: a.metadata }));

let templateCounter = 0;
const approvedTemplate = (messageType: (typeof REMINDER_TYPES)[number]) =>
  prisma.whatsAppTemplate.create({
    data: {
      name: `e2e_${tag}_${(templateCounter += 1)}`,
      language: 'en',
      category: 'UTILITY',
      messageType,
      body: 'Hello {{1}}, your fee is due.',
      status: 'APPROVED',
    },
  });

async function ownerWithGym(label: string) {
  const owner = await adult(`${label}o`);
  const gym = await createGym(owner.token, `Reminders ${label}`);
  return { owner, gym, gymId: gym.id as string };
}

// ------------------------------------------------------------------ tests

describe('every fee reminder route needs a token', () => {
  it('answers 401 TOKEN_MISSING without one', async () => {
    for (const [method, path] of [
      ['GET', settingsPath(UNKNOWN_ID)],
      ['PATCH', settingsPath(UNKNOWN_ID)],
      ['POST', `/gyms/${UNKNOWN_ID}/reminders/enable`],
      ['POST', `/gyms/${UNKNOWN_ID}/reminders/disable`],
    ] as const) {
      const res = await api(method, path, { body: method === 'GET' ? undefined : {} });
      expect([method, path, res.status, res.json.code]).toEqual([method, path, 401, 'TOKEN_MISSING']);
    }
  });
});

describe('reminder settings', () => {
  it('start disabled with the default schedule, and show this IST month\'s usage', async () => {
    const { owner, gymId } = await ownerWithGym('d');
    const res = await getSettings(owner.token, gymId);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      ...DEFAULT_SCHEDULE,
      available: false,
      unavailableReason: 'TEMPLATES_NOT_APPROVED',
      usage: { month, limit: 1000, used: 0, failed: 0, remaining: 1000 },
    });

    await prisma.gymMessageUsage.create({ data: { gymId, period: month, sentCount: 40, failedCount: 2 } });
    await prisma.gymMessageUsage.create({ data: { gymId, period: '2000-01', sentCount: 999, failedCount: 9 } });
    expect((await getSettings(owner.token, gymId)).json.usage).toEqual({ month, limit: 1000, used: 40, failed: 2, remaining: 960 });
    expect(await reminderAudits(gymId)).toEqual([]); // reads are not audited
  });

  it('are for the owner only', async () => {
    const { owner, gym, gymId } = await ownerWithGym('a');
    const trainer = await adult('at');
    await prisma.gymMember.create({ data: { gymId, userId: trainer.id, role: 'TRAINER', status: 'ACTIVE', joinedAt: new Date() } });
    const memberPerson = await adult('am');
    await activeMember(owner, gym, memberPerson);
    const stranger = await adult('as');
    for (const [who, token, status, code] of [
      ['trainer', trainer.token, 403, 'GYM_FORBIDDEN'],
      ['member', memberPerson.token, 403, 'GYM_FORBIDDEN'],
      ['stranger', stranger.token, 404, 'GYM_NOT_FOUND'],
    ] as const) {
      for (const res of [
        await getSettings(token, gymId),
        await patchSettings(token, gymId, { remindBeforeDays: 1 }),
        await enable(token, gymId),
        await disable(token, gymId),
      ]) {
        expect([who, res.status, res.json.code]).toEqual([who, status, code]);
      }
    }
    expect((await getSettings(owner.token, 'not-a-uuid')).json.code).toBe('GYM_NOT_FOUND');
    expect(await reminderAudits(gymId)).toEqual([]);
  });

  it('change only the given fields, audit only real changes, and refuse bad input', async () => {
    const { owner, gymId } = await ownerWithGym('p');
    const res = await patchSettings(owner.token, gymId, { remindBeforeDays: 1, remindOnDueDate: true, maxOverdueReminders: 5 });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ ...DEFAULT_SCHEDULE, remindBeforeDays: 1, maxOverdueReminders: 5 });
    expect(await prisma.gymReminderSettings.findUniqueOrThrow({ where: { gymId } })).toMatchObject({
      remindBeforeDays: 1, maxOverdueReminders: 5, whatsappEnabled: false, sendReceipts: true,
    });
    expect(await reminderAudits(gymId)).toEqual([
      { actorId: owner.id, action: 'reminder_settings.updated', entityType: 'reminder_settings', entityId: gymId, metadata: { changes: { remindBeforeDays: 1, maxOverdueReminders: 5 } } },
    ]);

    expect((await patchSettings(owner.token, gymId, { remindBeforeDays: 1 })).status).toBe(200); // no change
    expect(await reminderAudits(gymId)).toHaveLength(1);

    for (const body of [
      {}, { remindBeforeDays: 8 }, { remindBeforeDays: -1 }, { overdueRepeatEveryDays: 0 }, { overdueRepeatEveryDays: 15 },
      { maxOverdueReminders: 6 }, { maxOverdueReminders: 1.5 }, { remindOnDueDate: 'yes' },
      { whatsappEnabled: true }, { sendReceipts: false }, { remindBeforeDays: 2, whatsappEnabled: true },
    ]) {
      const bad = await patchSettings(owner.token, gymId, body);
      expect([body, bad.status, bad.json.code]).toEqual([body, 400, 'VALIDATION_FAILED']);
    }
    expect(await prisma.gymReminderSettings.findUniqueOrThrow({ where: { gymId } })).toMatchObject({
      remindBeforeDays: 1, whatsappEnabled: false, sendReceipts: true,
    });
    expect(await reminderAudits(gymId)).toHaveLength(1);
  });
});

describe('the reminder lock (settings row)', () => {
  it('creates a missing settings row with the defaults on the first change', async () => {
    const { owner, gymId } = await ownerWithGym('x');
    await prisma.gymReminderSettings.delete({ where: { gymId } });
    expect((await getSettings(owner.token, gymId)).json).toMatchObject(DEFAULT_SCHEDULE); // defaults while missing
    const res = await patchSettings(owner.token, gymId, { remindBeforeDays: 2 });
    expect(res.status).toBe(200);
    expect(await prisma.gymReminderSettings.findUniqueOrThrow({ where: { gymId } })).toMatchObject({
      ...DEFAULT_SCHEDULE, remindBeforeDays: 2, sendReceipts: true,
    });
    expect((await reminderAudits(gymId)).map((a) => a.metadata)).toEqual([{ changes: { remindBeforeDays: 2 } }]);
  });

  it('runs simultaneous changes one at a time: the same change from five requests is written and audited once', async () => {
    const { owner, gymId } = await ownerWithGym('c');
    const results = await Promise.all(Array.from({ length: 5 }, () => patchSettings(owner.token, gymId, { remindBeforeDays: 2 })));
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    // Under the lock, the first request changes 3 to 2 and the other four then read 2 and change nothing.
    // Without it, several requests could read 3 at the same time and each audit the change.
    expect((await reminderAudits(gymId)).map((a) => a.metadata)).toEqual([{ changes: { remindBeforeDays: 2 } }]);
    expect((await prisma.gymReminderSettings.findUniqueOrThrow({ where: { gymId } })).remindBeforeDays).toBe(2);
  });
});

// These tests add and remove approved templates, so they run one after another (Vitest runs the tests of one file
// in order) and leave none behind.
describe('turning reminders on and off', () => {
  it('needs { confirm: true } and approved templates, then enables once', async () => {
    const { owner, gymId } = await ownerWithGym('e');
    for (const body of [{}, { confirm: false }, { confirm: 'true' }, { confirm: true, now: true }]) {
      const bad = await enable(owner.token, gymId, body);
      expect([body, bad.status, bad.json.code]).toEqual([body, 400, 'VALIDATION_FAILED']);
    }
    const refused = await enable(owner.token, gymId);
    expect([refused.status, refused.json.code]).toEqual([409, 'WHATSAPP_TEMPLATES_NOT_APPROVED']);

    // Two of the three types approved, plus templates that do not count, are still not enough.
    await approvedTemplate('FEE_REMINDER_BEFORE');
    await approvedTemplate('FEE_REMINDER_DUE');
    await prisma.whatsAppTemplate.create({
      data: { name: `e2e_${tag}_pending`, category: 'UTILITY', messageType: 'FEE_REMINDER_OVERDUE', body: 'x', status: 'PENDING' },
    });
    await prisma.whatsAppTemplate.create({
      data: { name: `e2e_${tag}_marketing`, category: 'MARKETING', messageType: 'FEE_REMINDER_OVERDUE', body: 'x', status: 'APPROVED' },
    });
    expect((await enable(owner.token, gymId)).json.code).toBe('WHATSAPP_TEMPLATES_NOT_APPROVED');
    expect(await reminderAudits(gymId)).toEqual([]);

    await approvedTemplate('FEE_REMINDER_OVERDUE');
    expect((await getSettings(owner.token, gymId)).json).toMatchObject({ available: true, unavailableReason: null, whatsappEnabled: false });
    const on = await enable(owner.token, gymId);
    expect([on.status, on.json.whatsappEnabled, on.json.available]).toEqual([200, true, true]);
    expect((await enable(owner.token, gymId)).status).toBe(200); // already on: nothing new
    expect(await reminderAudits(gymId)).toEqual([
      { actorId: owner.id, action: 'reminder_settings.enabled', entityType: 'reminder_settings', entityId: gymId, metadata: {} },
    ]);
    expect((await prisma.gymReminderSettings.findUniqueOrThrow({ where: { gymId } })).whatsappEnabled).toBe(true);
  });

  it('refuses to enable while a reminder type has two approved templates', async () => {
    const { owner, gymId } = await ownerWithGym('m');
    const extra = await approvedTemplate('FEE_REMINDER_DUE');
    expect((await getSettings(owner.token, gymId)).json).toMatchObject({ available: false, unavailableReason: 'TEMPLATES_AMBIGUOUS' });
    const res = await enable(owner.token, gymId);
    expect([res.status, res.json.code]).toEqual([409, 'WHATSAPP_TEMPLATES_AMBIGUOUS']);
    await prisma.whatsAppTemplate.delete({ where: { id: extra.id } });
    expect((await enable(owner.token, gymId)).status).toBe(200);
  });

  it('disables once, and keeps reading and disabling, but not enabling or changing, in read-only and suspended gyms', async () => {
    const { owner, gymId } = await ownerWithGym('r');
    expect((await enable(owner.token, gymId)).status).toBe(200);
    const off = await disable(owner.token, gymId);
    expect([off.status, off.json.whatsappEnabled]).toEqual([200, false]);
    expect((await disable(owner.token, gymId)).status).toBe(200); // already off: nothing new
    expect((await reminderAudits(gymId)).map((a) => [a.action, a.metadata])).toEqual([
      ['reminder_settings.enabled', {}],
      ['reminder_settings.disabled', {}],
    ]);

    expect((await enable(owner.token, gymId)).status).toBe(200);
    await prisma.gymSubscription.update({ where: { gymId }, data: { status: 'READ_ONLY' } });
    expect((await enable(owner.token, gymId)).json.code).toBe('GYM_READ_ONLY');
    expect((await patchSettings(owner.token, gymId, { remindBeforeDays: 1 })).json.code).toBe('GYM_READ_ONLY');
    expect((await getSettings(owner.token, gymId)).json.whatsappEnabled).toBe(true);
    await prisma.gym.update({ where: { id: gymId }, data: { status: 'SUSPENDED' } });
    expect((await enable(owner.token, gymId)).json.code).toBe('GYM_SUSPENDED');
    const suspendedOff = await disable(owner.token, gymId);
    expect([suspendedOff.status, suspendedOff.json.whatsappEnabled]).toEqual([200, false]);
    expect((await reminderAudits(gymId)).map((a) => a.action)).toEqual([
      'reminder_settings.enabled', 'reminder_settings.disabled', 'reminder_settings.enabled', 'reminder_settings.disabled',
    ]);
  });

  it('enables and disables exactly once when the same request arrives five times at once', async () => {
    const { owner, gymId } = await ownerWithGym('s');
    const on = await Promise.all(Array.from({ length: 5 }, () => enable(owner.token, gymId)));
    expect(on.map((r) => [r.status, r.json.whatsappEnabled])).toEqual(Array.from({ length: 5 }, () => [200, true]));
    const off = await Promise.all(Array.from({ length: 5 }, () => disable(owner.token, gymId)));
    expect(off.map((r) => [r.status, r.json.whatsappEnabled])).toEqual(Array.from({ length: 5 }, () => [200, false]));
    expect((await reminderAudits(gymId)).map((a) => a.action)).toEqual(['reminder_settings.enabled', 'reminder_settings.disabled']);
  });
});

// ------------------------------------------------------------------ queueing (Step 5)

describe('queueing reminders', () => {
  let queueService: ReminderQueueService;
  let templates: Record<FeeReminderType, { id: string }>;
  // 10:00 IST today: the queue works on the IST day of `now`.
  const at = (date: string) => new Date(`${date}T10:00:00.000+05:30`);
  const NOW = at(today);

  beforeAll(async () => {
    const { ReminderQueueService: QueueServiceClass } = await import('../src/fee-reminders/reminder-queue.service.js');
    queueService = app.get(QueueServiceClass);
    // Exactly one approved template per reminder type, made by this suite (earlier tests may have made some).
    const found: Partial<Record<FeeReminderType, { id: string }>> = {};
    for (const type of REMINDER_TYPES) {
      const rows = await prisma.whatsAppTemplate.findMany({
        where: { messageType: type, status: 'APPROVED', category: 'UTILITY', language: 'en' },
        select: { id: true },
      });
      expect(rows.length).toBeLessThanOrEqual(1);
      found[type] = rows[0] ?? { id: (await approvedTemplate(type)).id };
    }
    const { FEE_REMINDER_BEFORE, FEE_REMINDER_DUE, FEE_REMINDER_OVERDUE } = found;
    if (!FEE_REMINDER_BEFORE || !FEE_REMINDER_DUE || !FEE_REMINDER_OVERDUE) throw new Error('templates missing');
    templates = { FEE_REMINDER_BEFORE, FEE_REMINDER_DUE, FEE_REMINDER_OVERDUE };
  });

  const queue = (gymId: string, now: Date = NOW): Promise<QueueResult> => queueService.queueForGym(gymId, { now, templates });

  // A gym with reminders turned on through the API.
  async function enabledGym(label: string) {
    const { owner, gym, gymId } = await ownerWithGym(label);
    expect((await enable(owner.token, gymId)).status).toBe(200);
    return { owner, gym, gymId };
  }

  // An adult member who joined with WhatsApp consent (or without) and was approved.
  async function member(owner: Person, gym: Json, label: string, whatsappConsent = true) {
    const person = await adult(label);
    const membershipId = await activeMember(owner, gym, person, whatsappConsent);
    return { person, membershipId };
  }

  const feeFor = (gymId: string, gymMemberId: string, dueDate: string, over: { amountPaid?: number; status?: 'PAID' | 'WAIVED' | 'PARTIAL' } = {}) =>
    prisma.memberFee.create({
      data: {
        gymId,
        gymMemberId,
        periodStart: new Date(`${dueDate}T00:00:00.000Z`),
        periodEnd: new Date(`${addDays(dueDate, 29)}T00:00:00.000Z`),
        dueDate: new Date(`${dueDate}T00:00:00.000Z`),
        amount: 1000,
        ...over,
      },
    });

  const logs = (gymId: string) =>
    prisma.whatsAppMessageLog.findMany({ where: { gymId }, orderBy: [{ queuedAt: 'asc' }, { dedupeKey: 'asc' }] });
  const summaries = (gymId: string) =>
    prisma.auditLog.findMany({ where: { gymId, action: 'fee_reminders.queued' }, orderBy: { createdAt: 'asc' } });
  const sentCount = async (gymId: string, period = today.slice(0, 7)) =>
    (await prisma.gymMessageUsage.findUnique({ where: { gymId_period: { gymId, period } } }))?.sentCount ?? null;

  // A promise and the function that resolves it, to hand control between a test and a transaction it started.
  function latch<T>() {
    let open: (value: T) => void = () => undefined;
    const opened = new Promise<T>((resolve) => {
      open = resolve;
    });
    return { open, opened };
  }

  // The holder transaction's backend pid once it holds its locks, or its error if the transaction ended first.
  // Promise.race subscribes to both, so whichever settles later is never an unhandled rejection.
  const holderReady = (ready: Promise<number>, holder: Promise<unknown>): Promise<number> =>
    Promise.race([
      ready,
      holder.then((error) => Promise.reject(error ?? new Error('the holder transaction ended before it was ready'))),
    ]);

  // Waits (about 15 s at most) until an insert into whatsapp_message_logs is blocked by exactly this backend: the
  // queue run waiting for the holder transaction, and not any other statement in the database.
  async function waitForQueueBlockedBy(holderPid: number): Promise<void> {
    for (let i = 0; i < 300; i += 1) {
      const rows = await prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database()
          AND ${holderPid}::int = ANY(pg_blocking_pids(pid))
          AND query LIKE '%INSERT INTO%whatsapp_message_logs%'`;
      if ((rows[0]?.n ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`no insert into whatsapp_message_logs was blocked by backend ${holderPid}`);
  }

  it('queues exactly the reminders due today, with the allowance and one counts-only summary', async () => {
    const { owner, gym, gymId } = await enabledGym('q1');
    const a = await member(owner, gym, 'q1a');
    const b = await member(owner, gym, 'q1b');
    const c = await member(owner, gym, 'q1c');
    const noConsent = await member(owner, gym, 'q1d', false);
    const before = await feeFor(gymId, a.membershipId, addDays(today, 3));
    const due = await feeFor(gymId, b.membershipId, today);
    const overdue = await feeFor(gymId, c.membershipId, addDays(today, -3), { amountPaid: 400, status: 'PARTIAL' });
    await feeFor(gymId, c.membershipId, today, { amountPaid: 1000, status: 'PAID' });
    await feeFor(gymId, noConsent.membershipId, today);

    expect(await queue(gymId)).toEqual({ status: 'QUEUED', queued: 3, skipped: { NO_CONSENT: 1 } });

    const rows = await logs(gymId);
    expect(rows.map((r) => [r.memberFeeId, r.gymMemberId, r.type, r.templateId, r.status, r.dedupeKey]).sort()).toEqual(
      [
        [before.id, a.membershipId, 'FEE_REMINDER_BEFORE', templates.FEE_REMINDER_BEFORE.id, 'QUEUED', `fee:${before.id}:BEFORE:${addDays(today, 3)}`],
        [due.id, b.membershipId, 'FEE_REMINDER_DUE', templates.FEE_REMINDER_DUE.id, 'QUEUED', `fee:${due.id}:DUE:${today}`],
        [overdue.id, c.membershipId, 'FEE_REMINDER_OVERDUE', templates.FEE_REMINDER_OVERDUE.id, 'QUEUED', `fee:${overdue.id}:OVERDUE1:${addDays(today, -3)}`],
      ].sort(),
    );
    for (const row of rows) {
      expect(row.reminderDate?.toISOString().slice(0, 10)).toBe(today);
      expect(row.queuedAt.getTime()).toBe(NOW.getTime());
      expect(row.category).toBe('UTILITY');
    }
    expect(rows.find((r) => r.memberFeeId === due.id)?.toPhone).toBe(b.person.phone);
    expect(await sentCount(gymId)).toBe(3);

    const [summary, ...more] = await summaries(gymId);
    expect(more).toEqual([]);
    expect(summary).toMatchObject({
      actorId: null,
      entityType: 'fee_reminders',
      entityId: gymId,
      metadata: { date: today, queued: 3, skipped: { NO_CONSENT: 1 } },
    });
    const text = JSON.stringify(summary);
    for (const secret of [a.person.phone, b.person.phone, c.person.phone, 'User q1']) expect(text.includes(secret)).toBe(false);
  });

  it('queues once when five runs for the same gym arrive at once', async () => {
    const { owner, gym, gymId } = await enabledGym('q2');
    for (const label of ['q2a', 'q2b', 'q2c']) await feeFor(gymId, (await member(owner, gym, label)).membershipId, today);

    const results = await Promise.all(Array.from({ length: 5 }, () => queue(gymId)));
    expect(results.filter((r) => r.status === 'QUEUED')).toEqual([{ status: 'QUEUED', queued: 3, skipped: {} }]);
    expect(results.filter((r) => r.status === 'ALREADY_DONE')).toHaveLength(4);
    expect(await logs(gymId)).toHaveLength(3);
    expect(await sentCount(gymId)).toBe(3);
    expect(await summaries(gymId)).toHaveLength(1);
  });

  it('queues nothing twice: not later the same IST day, and not in the same slot after a settings change', async () => {
    const { owner, gym, gymId } = await enabledGym('q3');
    const a = await member(owner, gym, 'q3a');
    const early = await feeFor(gymId, a.membershipId, addDays(today, 3));
    expect(await queue(gymId)).toMatchObject({ status: 'QUEUED', queued: 1 });

    // Later the same IST day, with a new fee due today: the gym is done for today.
    const b = await member(owner, gym, 'q3b');
    await feeFor(gymId, b.membershipId, today);
    expect(await queue(gymId, new Date(`${today}T19:00:00.000+05:30`))).toEqual({ status: 'ALREADY_DONE' });

    // Tomorrow, after moving "before due" from 3 to 2 days, the same fee is in the same slot again: not resent.
    expect((await patchSettings(owner.token, gymId, { remindBeforeDays: 2 })).status).toBe(200);
    expect(await queue(gymId, at(addDays(today, 1)))).toEqual({ status: 'NOTHING_QUEUED', skipped: { ALREADY_SENT: 1 } });
    expect((await logs(gymId)).map((r) => r.dedupeKey)).toEqual([`fee:${early.id}:BEFORE:${addDays(today, 3)}`]);
    expect(await sentCount(gymId)).toBe(1);
  });

  it('runs a settings change and a queue run for the same gym one after the other, in either order', async () => {
    const { owner, gym, gymId } = await enabledGym('q4');
    const a = await member(owner, gym, 'q4a');
    const b = await member(owner, gym, 'q4b');
    const dueToday = await feeFor(gymId, a.membershipId, today);
    const inTwoDays = await feeFor(gymId, b.membershipId, addDays(today, 2)); // reminded only with remindBeforeDays 2

    const [patched, queued] = await Promise.all([patchSettings(owner.token, gymId, { remindBeforeDays: 2 }), queue(gymId)]);
    expect(patched.status).toBe(200);
    const fees = (await logs(gymId)).map((r) => r.memberFeeId).sort();
    // Settings first: both fees. Queue first: only the fee due today. Never anything in between.
    const settingsFirst = [dueToday.id, inTwoDays.id].sort();
    expect([[dueToday.id], settingsFirst]).toContainEqual(fees);
    expect(queued).toEqual({ status: 'QUEUED', queued: fees.length, skipped: {} });
    expect(await sentCount(gymId)).toBe(fees.length);
  });

  it('does not deadlock with plan sending, which locks a membership and then writes rows that point at the gym', async () => {
    const { owner, gym, gymId } = await enabledGym('q5');
    const a = await member(owner, gym, 'q5a');
    await feeFor(gymId, a.membershipId, today);

    const gate = latch<void>();
    const ready = latch<number>();
    // The same locks as plan sending: the membership row FOR UPDATE, then inserts that point at the gym.
    // Settles to null on commit, or to the error; never rejects, so it is never unhandled.
    const planSending = prisma
      .$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "gym_members" WHERE "id" = ${a.membershipId}::uuid FOR UPDATE`;
          const [backend] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
          if (!backend) throw new Error('no backend pid');
          ready.open(backend.pid); // the membership row is locked now
          await gate.opened;
          await tx.memberFee.create({
            data: {
              gymId,
              gymMemberId: a.membershipId,
              periodStart: new Date(`${addDays(today, 60)}T00:00:00.000Z`),
              periodEnd: new Date(`${addDays(today, 89)}T00:00:00.000Z`),
              dueDate: new Date(`${addDays(today, 60)}T00:00:00.000Z`),
              amount: 1,
            },
          });
        },
        { timeout: 20_000 },
      )
      .then(
        () => null,
        (error: unknown) => error,
      );
    let queued: Promise<unknown> | null = null;
    try {
      const holderPid = await holderReady(ready.opened, planSending);
      queued = queue(gymId).then(
        (result) => result,
        (error: unknown) => ({ error }),
      );
      await waitForQueueBlockedBy(holderPid); // the queue holds the reminder lock and waits for the membership row
    } finally {
      gate.open(); // always: the holder finishes and the queue goes on, whatever failed above
    }
    expect(await planSending).toBeNull(); // committed: not chosen as a deadlock victim
    expect(await queued).toEqual({ status: 'QUEUED', queued: 1, skipped: {} });
    expect(await logs(gymId)).toHaveLength(1);
  });

  it('leaves nothing behind when a reminder committed meanwhile makes it fail, and a retry the same day succeeds', async () => {
    const { owner, gym, gymId } = await enabledGym('q6');
    const a = await member(owner, gym, 'q6a');
    const b = await member(owner, gym, 'q6b');
    const fee = await feeFor(gymId, a.membershipId, today);
    await feeFor(gymId, b.membershipId, today);

    const gate = latch<void>();
    const ready = latch<number>();
    // Someone else inserts a reminder in member a's slot for today and commits only after the queue has read.
    // Settles to null on commit, or to the error; never rejects, so it is never unhandled.
    const competitor = prisma
      .$transaction(
        async (tx) => {
          await tx.whatsAppMessageLog.create({
            data: {
              gymId,
              gymMemberId: a.membershipId,
              memberFeeId: fee.id,
              toPhone: '+910000000000',
              type: 'FEE_REMINDER_DUE',
              dedupeKey: `e2e:${tag}:competitor`,
              reminderDate: new Date(`${today}T00:00:00.000Z`),
            },
          });
          const [backend] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
          if (!backend) throw new Error('no backend pid');
          ready.open(backend.pid); // the row is inserted, not committed
          await gate.opened;
        },
        { timeout: 20_000 },
      )
      .then(
        () => null,
        (error: unknown) => error,
      );
    let failed: Promise<unknown> | null = null;
    try {
      const competitorPid = await holderReady(ready.opened, competitor);
      // Starts only now, so its reads cannot see the competitor's uncommitted row and it plans member a too.
      failed = queue(gymId).then(
        () => null,
        (error: unknown) => error, // caught at once, so the rejection is never unhandled
      );
      await waitForQueueBlockedBy(competitorPid); // its insert waits for the competitor's uncommitted slot
    } finally {
      gate.open(); // always: the competitor commits and the queue goes on, whatever failed above
    }
    expect(await competitor).toBeNull();
    expect(await failed).toMatchObject({ code: 'P2002' }); // the unique membership-day slot

    expect((await logs(gymId)).map((r) => r.dedupeKey)).toEqual([`e2e:${tag}:competitor`]);
    expect(await summaries(gymId)).toEqual([]);
    expect(await sentCount(gymId)).toBeNull();

    // The retry sees the competitor's reminder and queues only member b.
    expect(await queue(gymId)).toEqual({ status: 'QUEUED', queued: 1, skipped: { MEMBER_DAILY_LIMIT: 1 } });
    expect(await sentCount(gymId)).toBe(1);
  });

  it('fills the monthly allowance in priority order, and starts afresh in a new IST month', async () => {
    const { owner, gym, gymId } = await enabledGym('q7');
    // Overdue reminders off, so the later run sees only the new fee whatever today's date is.
    expect((await patchSettings(owner.token, gymId, { remindWhenOverdue: false })).status).toBe(200);
    await prisma.gymSubscription.update({ where: { gymId }, data: { monthlyMessageLimit: 2 } });
    const month = today.slice(0, 7);
    const lastMonth = addDays(`${month}-01`, -1).slice(0, 7);
    const nextMonthStart = `${addDays(`${month}-28`, 7).slice(0, 7)}-01`;
    await prisma.gymMessageUsage.create({ data: { gymId, period: lastMonth, sentCount: 2 } }); // last month is full
    for (const label of ['q7a', 'q7b', 'q7c']) await feeFor(gymId, (await member(owner, gym, label)).membershipId, today);

    expect(await queue(gymId)).toEqual({ status: 'QUEUED', queued: 2, skipped: { QUOTA_EXCEEDED: 1 } });
    expect([await sentCount(gymId), await sentCount(gymId, lastMonth)]).toEqual([2, 2]);

    const d = await member(owner, gym, 'q7d');
    await feeFor(gymId, d.membershipId, nextMonthStart);
    expect(await queue(gymId, at(nextMonthStart))).toEqual({ status: 'QUEUED', queued: 1, skipped: {} });
    expect([await sentCount(gymId), await sentCount(gymId, nextMonthStart.slice(0, 7))]).toEqual([2, 1]);
  });

  it('queues and writes nothing when the monthly limit is already reached', async () => {
    const { owner, gym, gymId } = await enabledGym('q9');
    await prisma.gymSubscription.update({ where: { gymId }, data: { monthlyMessageLimit: 1 } });
    await prisma.gymMessageUsage.create({ data: { gymId, period: today.slice(0, 7), sentCount: 1 } });
    await feeFor(gymId, (await member(owner, gym, 'q9a')).membershipId, today);

    expect(await queue(gymId)).toEqual({ status: 'NOTHING_QUEUED', skipped: { QUOTA_EXCEEDED: 1 } });
    expect([await logs(gymId), await summaries(gymId), await sentCount(gymId)]).toEqual([[], [], 1]);
  });

  it('queues nothing for a gym that has reminders off, is read-only or is suspended', async () => {
    const { owner, gym, gymId } = await enabledGym('q8');
    await feeFor(gymId, (await member(owner, gym, 'q8a')).membershipId, today);

    expect((await disable(owner.token, gymId)).status).toBe(200);
    expect(await queue(gymId)).toEqual({ status: 'NOTHING_QUEUED', skipped: { GYM_NOT_ENABLED: 1 } });
    expect((await enable(owner.token, gymId)).status).toBe(200);
    await prisma.gymSubscription.update({ where: { gymId }, data: { status: 'READ_ONLY' } });
    expect(await queue(gymId)).toEqual({ status: 'NOTHING_QUEUED', skipped: { GYM_NOT_ALLOWED: 1 } });
    await prisma.gymSubscription.update({ where: { gymId }, data: { status: 'TRIAL' } });
    await prisma.gym.update({ where: { id: gymId }, data: { status: 'SUSPENDED' } });
    expect(await queue(gymId)).toEqual({ status: 'NOTHING_QUEUED', skipped: { GYM_NOT_ALLOWED: 1 } });

    expect([await logs(gymId), await summaries(gymId), await sentCount(gymId)]).toEqual([[], [], null]);
  });

  // ---------------------------------------------------------------- sending (Step 6)

  describe('sending queued reminders', () => {
    let sendService: ReminderSendService;
    let sender: WhatsAppSender;
    let sendTemplates: Record<FeeReminderType, ReminderTemplate>;
    const instant = async () => undefined;

    beforeAll(async () => {
      const { ReminderSendService: SendServiceClass } = await import('../src/fee-reminders/reminder-send.service.js');
      const { WhatsAppSender: SenderClass } = await import('../src/whatsapp/whatsapp-sender.js');
      const { ReminderAvailabilityService: AvailabilityClass } = await import('../src/fee-reminders/reminder-availability.service.js');
      sendService = app.get(SendServiceClass);
      sender = app.get(SenderClass);
      const availability = await app.get(AvailabilityClass).check();
      if (!availability.available) throw new Error(`reminders unavailable: ${availability.reason}`);
      sendTemplates = availability.templates;
      for (const type of REMINDER_TYPES) expect(sendTemplates[type].id).toBe(templates[type].id);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    const send = (gymId: string, now: Date = NOW) => sendService.sendForGym(gymId, { now, templates: sendTemplates, sleep: instant });

    // sentCount counts SENT and unknown-outcome messages (and anything still QUEUED or SENDING); failedCount counts
    // provider failures, known or unknown. Cancelled messages count in neither.
    async function expectUsageMatchesLogs(gymId: string) {
      const rows = await logs(gymId);
      const isCancelled = (code: string | null) => (code ?? '').startsWith('CANCELLED_');
      const used = rows.filter((r) => r.status !== 'FAILED' || r.errorCode === 'UNKNOWN_OUTCOME').length;
      const failed = rows.filter((r) => r.status === 'FAILED' && !isCancelled(r.errorCode)).length;
      const usage = await prisma.gymMessageUsage.findUnique({ where: { gymId_period: { gymId, period: today.slice(0, 7) } } });
      expect([usage?.sentCount, usage?.failedCount]).toEqual([used, failed]);
      expect(rows.filter((r) => r.status === 'QUEUED' || r.status === 'SENDING')).toEqual([]);
    }

    it('sends every queued reminder once through the configured sender, with the template values in order', async () => {
      const { owner, gym, gymId } = await enabledGym('s1');
      const a = await member(owner, gym, 's1a');
      const b = await member(owner, gym, 's1b');
      await feeFor(gymId, a.membershipId, today);
      await feeFor(gymId, b.membershipId, today, { amountPaid: 250, status: 'PARTIAL' });
      expect(await queue(gymId)).toMatchObject({ status: 'QUEUED', queued: 2 });
      const spy = vi.spyOn(sender, 'send');

      expect(await send(gymId)).toEqual({ sent: 2, failed: 0, unknown: 0, cancelled: {} });
      const messages = spy.mock.calls.map(([message]) => message);
      expect(messages.map((m) => m.to).sort()).toEqual([a.person.phone, b.person.phone].sort());
      const toB = messages.find((m) => m.to === b.person.phone);
      expect(toB).toMatchObject({ templateName: sendTemplates.FEE_REMINDER_DUE.name, language: 'en' });
      expect(toB?.parameters.slice(0, 3)).toEqual(['User s1b', gym.name, 'Rs 750.00']);
      expect(toB?.parameters[3]).toMatch(/^\d{1,2} [A-Z][a-z]{2} \d{4}$/);

      const rows = await logs(gymId);
      expect(rows.map((r) => r.status)).toEqual(['SENT', 'SENT']);
      for (const row of rows) {
        expect(row.providerMessageId).toMatch(/^console-/);
        expect(row.sentAt).toBeInstanceOf(Date);
      }
      await expectUsageMatchesLogs(gymId);
      const sentSummaries = await prisma.auditLog.findMany({ where: { gymId, action: 'fee_reminders.sent' } });
      expect(sentSummaries.map((x) => x.metadata)).toEqual([{ date: today, sent: 2, failed: 0, unknown: 0, cancelled: {} }]);
      expect(JSON.stringify(sentSummaries)).not.toContain(a.person.phone);
    });

    it('cancels what changed through the API after queueing (consent withdrawn, fee paid) and returns the allowance', async () => {
      const { owner, gym, gymId } = await enabledGym('s2');
      const withdraws = await member(owner, gym, 's2a');
      const pays = await member(owner, gym, 's2b');
      const stays = await member(owner, gym, 's2c');
      await feeFor(gymId, withdraws.membershipId, today);
      const paid = await feeFor(gymId, pays.membershipId, today);
      await feeFor(gymId, stays.membershipId, today);
      expect(await queue(gymId)).toMatchObject({ queued: 3 });

      const consent = await api('PUT', `/gyms/${gymId}/membership/whatsapp-consent`, {
        token: withdraws.person.token,
        body: { whatsappConsent: false },
      });
      expect(consent.status).toBe(200);
      const payment = await api('POST', `/gyms/${gymId}/fees/${paid.id}/payments`, {
        token: owner.token,
        body: { amount: 1000, method: 'CASH' },
      });
      expect(payment.status).toBe(201);
      const spy = vi.spyOn(sender, 'send');

      expect(await send(gymId)).toEqual({ sent: 1, failed: 0, unknown: 0, cancelled: { NO_CONSENT: 1, FEE_NOT_DUE: 1 } });
      expect(spy.mock.calls.map(([m]) => m.to)).toEqual([stays.person.phone]);
      const codes = (await logs(gymId)).map((r) => r.errorCode).sort();
      expect(codes).toEqual(['CANCELLED_FEE_NOT_DUE', 'CANCELLED_NO_CONSENT', null]);
      expect(await sentCount(gymId)).toBe(1);
      await expectUsageMatchesLogs(gymId);
    });

    it('records each provider outcome with its usage: retried success, rejection, unknown and an exception', async () => {
      const { owner, gym, gymId } = await enabledGym('s3');
      const people = [];
      for (const label of ['s3a', 's3b', 's3c', 's3d']) {
        const m = await member(owner, gym, label);
        await feeFor(gymId, m.membershipId, today);
        people.push(m);
      }
      const [retried, rejected, unknown, thrown] = people;
      if (!retried || !rejected || !unknown || !thrown) throw new Error('four members expected');
      expect(await queue(gymId)).toMatchObject({ queued: 4 });

      const attempts = new Map<string, number>();
      vi.spyOn(sender, 'send').mockImplementation(async (message) => {
        attempts.set(message.to, (attempts.get(message.to) ?? 0) + 1);
        if (message.to === retried.person.phone && attempts.get(message.to) === 1) {
          return { outcome: 'REJECTED', errorCode: 'RATE_LIMITED', retryable: true };
        }
        if (message.to === rejected.person.phone) return { outcome: 'REJECTED', errorCode: 'INVALID_NUMBER', retryable: false };
        if (message.to === unknown.person.phone) return { outcome: 'UNKNOWN', errorCode: 'TIMEOUT' };
        if (message.to === thrown.person.phone) throw new Error('socket hang up');
        return { outcome: 'ACCEPTED', providerMessageId: `e2e-${tag}-${message.to}` };
      });

      expect(await send(gymId)).toEqual({ sent: 1, failed: 1, unknown: 2, cancelled: {} });
      expect(Object.fromEntries(attempts)).toEqual({
        [retried.person.phone]: 2,
        [rejected.person.phone]: 1,
        [unknown.person.phone]: 1,
        [thrown.person.phone]: 1,
      });
      const byMember = new Map((await logs(gymId)).map((r) => [r.gymMemberId, r]));
      expect(byMember.get(retried.membershipId)).toMatchObject({ status: 'SENT', providerMessageId: `e2e-${tag}-${retried.person.phone}` });
      expect(byMember.get(rejected.membershipId)).toMatchObject({ status: 'FAILED', errorCode: 'INVALID_NUMBER' });
      expect(byMember.get(unknown.membershipId)).toMatchObject({ status: 'FAILED', errorCode: 'UNKNOWN_OUTCOME', errorMessage: 'TIMEOUT' });
      expect(byMember.get(thrown.membershipId)).toMatchObject({ status: 'FAILED', errorCode: 'UNKNOWN_OUTCOME', errorMessage: 'SENDER_EXCEPTION' });
      const usage = await prisma.gymMessageUsage.findUnique({ where: { gymId_period: { gymId, period: today.slice(0, 7) } } });
      expect([usage?.sentCount, usage?.failedCount]).toEqual([3, 3]);
      await expectUsageMatchesLogs(gymId);
    });

    it('sends each message exactly once when three runs for the same gym arrive at once', async () => {
      const { owner, gym, gymId } = await enabledGym('s4');
      const phones: string[] = [];
      for (const label of ['s4a', 's4b', 's4c', 's4d']) {
        const m = await member(owner, gym, label);
        await feeFor(gymId, m.membershipId, today);
        phones.push(m.person.phone);
      }
      expect(await queue(gymId)).toMatchObject({ queued: 4 });
      const spy = vi.spyOn(sender, 'send');

      const results = await Promise.all([send(gymId), send(gymId), send(gymId)]);
      expect(results.reduce((n, r) => n + r.sent, 0)).toBe(4);
      expect(results.every((r) => r.failed === 0 && r.unknown === 0 && Object.keys(r.cancelled).length === 0)).toBe(true);
      expect(spy.mock.calls.map(([m]) => m.to).sort()).toEqual([...phones].sort());
      expect((await logs(gymId)).map((r) => r.status)).toEqual(['SENT', 'SENT', 'SENT', 'SENT']);
      await expectUsageMatchesLogs(gymId);
    });

    it('claims nothing more once the owner turns reminders off during a run', async () => {
      const { owner, gym, gymId } = await enabledGym('s5');
      for (const label of ['s5a', 's5b', 's5c']) await feeFor(gymId, (await member(owner, gym, label)).membershipId, today);
      expect(await queue(gymId)).toMatchObject({ queued: 3 });

      const original = sender.send.bind(sender);
      let first = true;
      const spy = vi.spyOn(sender, 'send').mockImplementation(async (message) => {
        if (first) {
          first = false;
          // While the first message is with the provider (no lock held), the owner turns reminders off.
          expect((await disable(owner.token, gymId)).status).toBe(200);
        }
        return original(message);
      });

      expect(await send(gymId)).toEqual({ sent: 1, failed: 0, unknown: 0, cancelled: { GYM_NOT_ENABLED: 2 } });
      expect(spy).toHaveBeenCalledTimes(1);
      expect((await logs(gymId)).map((r) => r.errorCode ?? r.status).sort()).toEqual([
        'CANCELLED_GYM_NOT_ENABLED',
        'CANCELLED_GYM_NOT_ENABLED',
        'SENT',
      ]);
      await expectUsageMatchesLogs(gymId);
    });

    it('is not blocked by plan sending holding the membership row, and neither deadlocks', async () => {
      const { owner, gym, gymId } = await enabledGym('s6');
      const a = await member(owner, gym, 's6a');
      await feeFor(gymId, a.membershipId, today);
      expect(await queue(gymId)).toMatchObject({ queued: 1 });

      const gate = latch<void>();
      const ready = latch<number>();
      // The same locks as plan sending: the membership row FOR UPDATE, then inserts that point at the gym.
      // Settles to null on commit, or to the error; never rejects, so it is never unhandled.
      const planSending = prisma
        .$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT "id" FROM "gym_members" WHERE "id" = ${a.membershipId}::uuid FOR UPDATE`;
            const [backend] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
            if (!backend) throw new Error('no backend pid');
            ready.open(backend.pid);
            await gate.opened;
            await tx.memberFee.create({
              data: {
                gymId,
                gymMemberId: a.membershipId,
                periodStart: new Date(`${addDays(today, 60)}T00:00:00.000Z`),
                periodEnd: new Date(`${addDays(today, 89)}T00:00:00.000Z`),
                dueDate: new Date(`${addDays(today, 60)}T00:00:00.000Z`),
                amount: 1,
              },
            });
          },
          { timeout: 20_000 },
        )
        .then(
          () => null,
          (error: unknown) => error,
        );
      let sent: unknown = null;
      try {
        await holderReady(ready.opened, planSending);
        // Sending reads the membership and updates only its own message row: it does not wait for the holder.
        sent = await send(gymId).then(
          (result) => result,
          (error: unknown) => ({ error }),
        );
      } finally {
        gate.open();
      }
      expect(await planSending).toBeNull();
      expect(sent).toEqual({ sent: 1, failed: 0, unknown: 0, cancelled: {} });
      await expectUsageMatchesLogs(gymId);
    });
  });

  // ---------------------------------------------------------------- the scheduled job (Step 7)

  describe('the scheduled job', () => {
    let JobClass: typeof ReminderJobService;
    let lease: typeof import('../src/fee-reminders/reminder-lease.js');
    let job: ReminderJobService;
    let sender: WhatsAppSender;
    const instant = async () => undefined;
    const tick = (j: ReminderJobService, now: Date = NOW) => j.tick(now, { sleep: instant });

    // A job instance whose kill switch is on. The app's own instance keeps FEE_REMINDERS_JOB_ENABLED=false (fixed by
    // the e2e environment), so the cron never does anything during tests.
    const enabledJob = () => {
      const { ReminderAvailabilityService: AvailabilityClass } = availabilityModule;
      return new JobClass(
        prisma,
        { get: () => true } as never,
        app.get(AvailabilityClass),
        app.get(queueModule.ReminderQueueService),
        app.get(sendModule.ReminderSendService),
      );
    };
    let availabilityModule: typeof import('../src/fee-reminders/reminder-availability.service.js');
    let queueModule: typeof import('../src/fee-reminders/reminder-queue.service.js');
    let sendModule: typeof import('../src/fee-reminders/reminder-send.service.js');

    beforeAll(async () => {
      ({ ReminderJobService: JobClass } = await import('../src/fee-reminders/reminder-job.service.js'));
      lease = await import('../src/fee-reminders/reminder-lease.js');
      availabilityModule = await import('../src/fee-reminders/reminder-availability.service.js');
      queueModule = await import('../src/fee-reminders/reminder-queue.service.js');
      sendModule = await import('../src/fee-reminders/reminder-send.service.js');
      const { WhatsAppSender: SenderClass } = await import('../src/whatsapp/whatsapp-sender.js');
      sender = app.get(SenderClass);
      // A lease left behind by an interrupted run would make every tick here answer LEASE_HELD.
      await prisma.jobLock.updateMany({ where: { name: 'fee_reminders' }, data: { lockedUntil: null } });
      job = enabledJob();
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    afterAll(async () => {
      await prisma.jobLock.deleteMany({ where: { name: { startsWith: `e2e-${tag}` } } });
    });

    // Waits (about 15 s at most) until a statement matching `pattern` is blocked by exactly this backend.
    async function waitForBlockedBy(holderPid: number, pattern: string): Promise<void> {
      for (let i = 0; i < 300; i += 1) {
        const rows = await prisma.$queryRaw<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND ${holderPid}::int = ANY(pg_blocking_pids(pid)) AND query LIKE ${pattern}`;
        if ((rows[0]?.n ?? 0) > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`nothing matching ${pattern} was blocked by backend ${holderPid}`);
    }

    it('does nothing while FEE_REMINDERS_JOB_ENABLED is false, as the app\'s own job instance is in tests', async () => {
      const { owner, gym, gymId } = await enabledGym('j1');
      await feeFor(gymId, (await member(owner, gym, 'j1a')).membershipId, today);
      expect(await tick(app.get(JobClass))).toEqual({ status: 'DISABLED' });
      expect(await logs(gymId)).toEqual([]);
    });

    it('queues and sends in one tick, releases the lease, and changes nothing at a later tick the same day', async () => {
      const { owner, gym, gymId } = await enabledGym('j2');
      const a = await member(owner, gym, 'j2a');
      const b = await member(owner, gym, 'j2b');
      await feeFor(gymId, a.membershipId, today);
      await feeFor(gymId, b.membershipId, today);
      const spy = vi.spyOn(sender, 'send');

      expect(await tick(job)).toMatchObject({ status: 'DONE' });
      expect((await logs(gymId)).map((r) => r.status)).toEqual(['SENT', 'SENT']);
      expect(spy.mock.calls.map(([m]) => m.to).filter((to) => to === a.person.phone || to === b.person.phone).sort()).toEqual(
        [a.person.phone, b.person.phone].sort(),
      );
      expect((await prisma.jobLock.findUniqueOrThrow({ where: { name: 'fee_reminders' } })).lockedUntil).toBeNull();
      const actions = (await prisma.auditLog.findMany({ where: { gymId, action: { startsWith: 'fee_reminders.' } } })).map((x) => x.action);
      expect(actions.sort()).toEqual(['fee_reminders.queued', 'fee_reminders.sent']);

      spy.mockClear();
      expect(await tick(job, new Date(NOW.getTime() + 15 * 60_000))).toMatchObject({ status: 'DONE' });
      expect(spy.mock.calls.some(([m]) => m.to === a.person.phone || m.to === b.person.phone)).toBe(false);
      expect(await logs(gymId)).toHaveLength(2);
    });

    it('lets only one of two instances work when their ticks start at the same moment', async () => {
      const { owner, gym, gymId } = await enabledGym('j3');
      const a = await member(owner, gym, 'j3a');
      await feeFor(gymId, a.membershipId, today);
      const spy = vi.spyOn(sender, 'send');

      const results = await Promise.all([tick(job), tick(enabledJob())]);
      expect(results.map((r) => r.status).sort()).toEqual(['DONE', 'LEASE_HELD']);
      expect(spy.mock.calls.filter(([m]) => m.to === a.person.phone)).toHaveLength(1);
      expect((await logs(gymId)).map((r) => r.status)).toEqual(['SENT']);
    });

    it('fences a lost lease: a takeover waits for the old holder\'s open transaction, which can then do nothing more', async () => {
      const name = `e2e-${tag}-lease`;
      const first = await lease.acquireLease(prisma, name, 'A', 1_000);
      if (!first) throw new Error('lease expected');
      expect(await lease.acquireLease(prisma, name, 'B', 1_000)).toBeNull();

      const gate = latch<void>();
      const ready = latch<number>();
      // A's transaction checks its lease (FOR SHARE) and stays open, as a queue or claim transaction would.
      const holder = prisma
        .$transaction(
          async (tx) => {
            await lease.leaseGuard(first)(tx);
            const [backend] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
            if (!backend) throw new Error('no backend pid');
            ready.open(backend.pid);
            await gate.opened;
          },
          { timeout: 20_000 },
        )
        .then(
          () => null,
          (error: unknown) => error,
        );
      let takeover: Promise<unknown> | null = null;
      try {
        const holderPid = await holderReady(ready.opened, holder);
        await new Promise((resolve) => setTimeout(resolve, 1_200)); // A's lease expires
        takeover = lease.acquireLease(prisma, name, 'B', 60_000).then(
          (result) => result,
          (error: unknown) => ({ error }),
        );
        await waitForBlockedBy(holderPid, '%UPDATE "job_locks"%'); // B waits for A's transaction
      } finally {
        gate.open();
      }
      expect(await holder).toBeNull();
      expect(await takeover).toEqual({ name, holder: 'B', fenceToken: first.fenceToken + 1 });

      const lost = await prisma
        .$transaction(async (tx) => lease.leaseGuard(first)(tx))
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(lost).toBeInstanceOf(lease.LeaseLostError);
      expect(await lease.renewLease(prisma, first, 60_000)).toBe(false);
      await lease.releaseLease(prisma, first); // not A's any more: changes nothing
      expect((await prisma.jobLock.findUniqueOrThrow({ where: { name } })).holder).toBe('B');
    });

    it('recovers a stale SENDING message and an earlier day\'s QUEUED one, and leaves a recent SENDING one alone', async () => {
      const { owner, gym, gymId } = await enabledGym('j4');
      const a = await member(owner, gym, 'j4a');
      const b = await member(owner, gym, 'j4b');
      const c = await member(owner, gym, 'j4c');
      const yesterday = addDays(today, -1);
      await feeFor(gymId, c.membershipId, yesterday);
      expect(await queue(gymId, at(yesterday))).toMatchObject({ queued: 1 }); // never sent: expires today
      await feeFor(gymId, a.membershipId, today);
      await feeFor(gymId, b.membershipId, today);
      expect(await queue(gymId)).toMatchObject({ queued: 2 });
      const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
      await prisma.whatsAppMessageLog.updateMany({ where: { gymId, gymMemberId: a.membershipId }, data: { status: 'SENDING', sentAt: minutesAgo(20) } });
      await prisma.whatsAppMessageLog.updateMany({ where: { gymId, gymMemberId: b.membershipId }, data: { status: 'SENDING', sentAt: minutesAgo(5) } });

      const result = await tick(job);
      expect(result).toMatchObject({ status: 'DONE' });
      const byMember = new Map((await logs(gymId)).map((r) => [r.gymMemberId, r]));
      expect(byMember.get(a.membershipId)).toMatchObject({ status: 'FAILED', errorCode: 'UNKNOWN_OUTCOME', errorMessage: 'STALE_SENDING', sentAt: null });
      expect(byMember.get(b.membershipId)?.status).toBe('SENDING');
      expect(byMember.get(c.membershipId)).toMatchObject({ status: 'FAILED', errorCode: 'EXPIRED' });

      const counts = async (period: string) => {
        const row = await prisma.gymMessageUsage.findUnique({ where: { gymId_period: { gymId, period } } });
        return [row?.sentCount, row?.failedCount];
      };
      if (yesterday.slice(0, 7) === today.slice(0, 7)) {
        expect(await counts(today.slice(0, 7))).toEqual([2, 1]); // 3 reserved, 1 returned (expired); 1 unknown failure
      } else {
        expect([await counts(today.slice(0, 7)), await counts(yesterday.slice(0, 7))]).toEqual([[2, 1], [0, 0]]);
      }
    });

    it('retries a gym whose queueing failed at the next tick the same day, and goes on with the other gyms', async () => {
      const { owner, gym, gymId } = await enabledGym('j5');
      const other = await enabledGym('j5x');
      await feeFor(gymId, (await member(owner, gym, 'j5a')).membershipId, today);
      await feeFor(other.gymId, (await member(other.owner, other.gym, 'j5b')).membershipId, today);
      const original = queueService.queueForGym.bind(queueService);
      let failOnce = true;
      vi.spyOn(queueService, 'queueForGym').mockImplementation(async (id, options) => {
        if (id === gymId && failOnce) {
          failOnce = false;
          throw new Error('boom');
        }
        return original(id, options);
      });

      const first = await tick(job);
      expect(first).toMatchObject({ status: 'DONE' });
      expect(first.status === 'DONE' && first.failedGyms >= 1).toBe(true);
      expect([await logs(gymId), (await logs(other.gymId)).map((r) => r.status)]).toEqual([[], ['SENT']]);

      expect(await tick(job, new Date(NOW.getTime() + 15 * 60_000))).toMatchObject({ status: 'DONE' });
      expect((await logs(gymId)).map((r) => r.status)).toEqual(['SENT']);
    });
  });

  // ---------------------------------------------------------------- history and preview (Step 8)

  describe('history and preview', () => {
    let sendService: ReminderSendService;
    let sender: WhatsAppSender;
    let sendTemplates: Record<FeeReminderType, ReminderTemplate>;
    const history = (token: string, gymId: string, query = '') => api('GET', `/gyms/${gymId}/reminders/history${query}`, { token });
    const preview = (token: string, gymId: string) => api('GET', `/gyms/${gymId}/reminders/preview`, { token });

    beforeAll(async () => {
      const { ReminderSendService: SendServiceClass } = await import('../src/fee-reminders/reminder-send.service.js');
      const { WhatsAppSender: SenderClass } = await import('../src/whatsapp/whatsapp-sender.js');
      const { ReminderAvailabilityService: AvailabilityClass } = await import('../src/fee-reminders/reminder-availability.service.js');
      sendService = app.get(SendServiceClass);
      sender = app.get(SenderClass);
      const availability = await app.get(AvailabilityClass).check();
      if (!availability.available) throw new Error(`reminders unavailable: ${availability.reason}`);
      sendTemplates = availability.templates;
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('are for the owner only, and work in read-only and suspended gyms', async () => {
      const { owner, gym, gymId } = await enabledGym('h1');
      const trainer = await adult('h1t');
      await prisma.gymMember.create({ data: { gymId, userId: trainer.id, role: 'TRAINER', status: 'ACTIVE', joinedAt: new Date() } });
      const memberPerson = await adult('h1m');
      await activeMember(owner, gym, memberPerson);
      const stranger = await adult('h1s');
      for (const [who, token, status, code] of [
        ['trainer', trainer.token, 403, 'GYM_FORBIDDEN'],
        ['member', memberPerson.token, 403, 'GYM_FORBIDDEN'],
        ['stranger', stranger.token, 404, 'GYM_NOT_FOUND'],
      ] as const) {
        for (const res of [await history(token, gymId), await preview(token, gymId)]) {
          expect([who, res.status, res.json.code]).toEqual([who, status, code]);
        }
      }
      expect((await api('GET', `/gyms/${gymId}/reminders/history`)).status).toBe(401);
      expect((await api('GET', `/gyms/${gymId}/reminders/preview`)).status).toBe(401);

      await prisma.gymSubscription.update({ where: { gymId }, data: { status: 'READ_ONLY' } });
      expect([(await history(owner.token, gymId)).status, (await preview(owner.token, gymId)).status]).toEqual([200, 200]);
      await prisma.gym.update({ where: { id: gymId }, data: { status: 'SUSPENDED' } });
      expect([(await history(owner.token, gymId)).status, (await preview(owner.token, gymId)).status]).toEqual([200, 200]);
    });

    it('preview counts equal what the queue then queues; afterwards it reports queuedToday', async () => {
      const { owner, gym, gymId } = await enabledGym('h2');
      await feeFor(gymId, (await member(owner, gym, 'h2a')).membershipId, today);
      await feeFor(gymId, (await member(owner, gym, 'h2b')).membershipId, addDays(today, 3));
      await feeFor(gymId, (await member(owner, gym, 'h2c', false)).membershipId, today);

      const before = await preview(owner.token, gymId);
      expect(before.status).toBe(200);
      expect(before.json).toMatchObject({
        date: today,
        whatsappEnabled: true,
        available: true,
        unavailableReason: null,
        queuedToday: false,
        wouldQueue: 2,
        byType: { FEE_REMINDER_BEFORE: 1, FEE_REMINDER_DUE: 1, FEE_REMINDER_OVERDUE: 0 },
        skipped: { NO_CONSENT: 1 },
      });
      expect(JSON.stringify(before.json)).not.toMatch(/\+91/);

      expect(await queue(gymId, new Date())).toEqual({ status: 'QUEUED', queued: 2, skipped: { NO_CONSENT: 1 } });
      const after = await preview(owner.token, gymId);
      expect(after.json).toMatchObject({ queuedToday: true, wouldQueue: 0, skipped: { ALREADY_SENT: 2, NO_CONSENT: 1 } });
      expect(after.json.usage).toMatchObject({ month: today.slice(0, 7), used: 2 });
    });

    it('preview shows what turning reminders on would do while they are off', async () => {
      const { owner, gym, gymId } = await enabledGym('h3');
      expect((await disable(owner.token, gymId)).status).toBe(200);
      await feeFor(gymId, (await member(owner, gym, 'h3a')).membershipId, today);
      expect((await preview(owner.token, gymId)).json).toMatchObject({ whatsappEnabled: false, wouldQueue: 1, skipped: {} });
      expect(await logs(gymId)).toEqual([]); // nothing written
    });

    it('history shows a real day\'s outcomes, filters, pages without gaps, and never a phone number', async () => {
      const { owner, gym, gymId } = await enabledGym('h4');
      const people = [];
      for (const label of ['h4a', 'h4b', 'h4c', 'h4d']) {
        const m = await member(owner, gym, label);
        await feeFor(gymId, m.membershipId, today);
        people.push(m);
      }
      const [sentOk, rejected, withdraws, stays] = people;
      if (!sentOk || !rejected || !withdraws || !stays) throw new Error('four members expected');
      expect(await queue(gymId)).toMatchObject({ queued: 4 });
      const consent = await api('PUT', `/gyms/${gymId}/membership/whatsapp-consent`, { token: withdraws.person.token, body: { whatsappConsent: false } });
      expect(consent.status).toBe(200);
      vi.spyOn(sender, 'send').mockImplementation(async (message) =>
        message.to === rejected.person.phone
          ? { outcome: 'REJECTED', errorCode: 'INVALID_NUMBER', retryable: false }
          : { outcome: 'ACCEPTED', providerMessageId: `e2e-${tag}-${message.to}` },
      );
      await sendService.sendForGym(gymId, { now: NOW, templates: sendTemplates, sleep: async () => undefined });

      const all = await history(owner.token, gymId);
      expect(all.status).toBe(200);
      const byMember = new Map((all.json.items as Json[]).map((i) => [i.member.id, i]));
      expect(byMember.get(sentOk.membershipId)).toMatchObject({ status: 'SENT', outcome: null, member: { name: 'User h4a' }, reminderDate: today });
      expect(byMember.get(sentOk.membershipId)?.sentAt).toEqual(expect.any(String));
      expect(byMember.get(rejected.membershipId)).toMatchObject({ status: 'FAILED', outcome: 'INVALID_NUMBER', sentAt: null });
      expect(byMember.get(withdraws.membershipId)).toMatchObject({ status: 'FAILED', outcome: 'CANCELLED_NO_CONSENT' });
      expect(byMember.get(stays.membershipId)?.fee).toMatchObject({ dueDate: today });
      const text = JSON.stringify(all.json);
      for (const p of people) expect(text.includes(p.person.phone)).toBe(false);
      expect(text).not.toContain(`e2e-${tag}-`); // no provider message ids

      const failed = await history(owner.token, gymId, '?status=failed');
      expect((failed.json.items as Json[]).map((i) => i.outcome).sort()).toEqual(['CANCELLED_NO_CONSENT', 'INVALID_NUMBER']);
      const one = await history(owner.token, gymId, `?memberId=${stays.membershipId}`);
      expect((one.json.items as Json[]).map((i) => i.member.id)).toEqual([stays.membershipId]);
      const none = await history(owner.token, gymId, `?from=${addDays(today, 1)}`);
      expect(none.json.items).toEqual([]);

      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: { status: number; json: Json } = await history(owner.token, gymId, `?limit=3${cursor ? `&cursor=${cursor}` : ''}`);
        expect(page.status).toBe(200);
        seen.push(...(page.json.items as Json[]).map((i) => i.id as string));
        cursor = page.json.nextCursor as string | null;
      } while (cursor);
      expect([...seen].sort()).toEqual((all.json.items as Json[]).map((i) => i.id as string).sort());
      expect(new Set(seen).size).toBe(4);

      expect((await history(owner.token, gymId, '?from=2026-01-01&to=2026-12-31')).json.code).toBe('VALIDATION_FAILED');
      expect((await history(owner.token, gymId, `?cursor=${UNKNOWN_ID}`)).json.code).toBe('VALIDATION_FAILED');
      expect((await history(owner.token, gymId, '?status=DELIVERED')).json.code).toBe('VALIDATION_FAILED');
    });
  });
});

describe('in-app and push reminders, which never depend on WhatsApp', () => {
  it('reminds each member once a day, with no template, consent or WhatsApp switch', async () => {
    const { owner, gym, gymId } = await ownerWithGym('n');
    const due = await adult('nd');
    const late = await adult('nl');
    const paid = await adult('np');
    const ids = [await activeMember(owner, gym, due), await activeMember(owner, gym, late), await activeMember(owner, gym, paid)];
    const fee = (gymMemberId: string, dueDate: string, status: 'PENDING' | 'PAID' = 'PENDING') =>
      prisma.memberFee.create({
        data: {
          gymId, gymMemberId, periodStart: new Date(`${dueDate}T00:00:00.000Z`), periodEnd: new Date(`${addDays(dueDate, 29)}T00:00:00.000Z`),
          dueDate: new Date(`${dueDate}T00:00:00.000Z`), amount: 500, amountPaid: status === 'PAID' ? 500 : 0, status,
        },
      });
    const dueFee = await fee(ids[0]!, today);
    await fee(ids[1]!, addDays(today, 3)); // due soon, but the overdue one wins
    const lateFee = await fee(ids[1]!, addDays(today, -3));
    await fee(ids[2]!, today, 'PAID');

    const { ReminderPushService } = await import('../src/fee-reminders/reminder-push.service.js');
    const pushes = app.get(ReminderPushService);
    const now = new Date();
    expect(await pushes.tick(now)).toEqual({ status: 'DISABLED' }); // FEE_REMINDERS_JOB_ENABLED=false in e2e
    expect(await pushes.notifyGym(gymId, now)).toBe(2);
    expect(await pushes.notifyGym(gymId, now)).toBe(0); // a later tick the same day

    const rows = await prisma.notification.findMany({ where: { gymId, type: 'FEE_REMINDER' } });
    const of = (person: Person) => rows.filter((r) => r.userId === person.id);
    expect(of(due)).toEqual([expect.objectContaining({ title: 'Fee due today', data: { gymId, feeId: dueFee.id } })]);
    expect(of(late)).toEqual([expect.objectContaining({ title: 'Fee overdue', data: { gymId, feeId: lateFee.id } })]);
    expect(of(paid)).toEqual([]);
    expect(JSON.stringify(rows)).not.toContain('500'); // no amounts on a lock screen
    expect(await prisma.whatsAppMessageLog.count({ where: { gymId } })).toBe(0);

    // A gym whose trial has ended sends nothing, even before the lifecycle job has stored READ_ONLY.
    await prisma.notification.deleteMany({ where: { gymId } });
    await prisma.gymSubscription.update({ where: { gymId }, data: { trialEndsAt: new Date(now.getTime() - 1000) } });
    expect(await pushes.notifyGym(gymId, now)).toBe(0);
  });

  it('runs the whole tick under its own lease, only inside the sending window', async () => {
    const { owner, gym, gymId } = await ownerWithGym('k');
    const person = await adult('km');
    const memberId = await activeMember(owner, gym, person);
    const date = new Date(`${today}T00:00:00.000Z`);
    await prisma.memberFee.create({ data: { gymId, gymMemberId: memberId, periodStart: date, periodEnd: date, dueDate: date, amount: 500 } });
    const { ReminderPushService } = await import('../src/fee-reminders/reminder-push.service.js');
    const { NotificationsService } = await import('../src/notifications/notifications.service.js');
    const enabled = { get: () => true } as never;
    const make = () => new ReminderPushService(prisma, enabled, app.get(NotificationsService));
    expect(await make().tick(new Date(`${today}T09:59:59+05:30`))).toEqual({ status: 'OUTSIDE_WINDOW' });

    const noon = new Date(`${today}T12:00:00+05:30`);
    const results = await Promise.all([make().tick(noon), make().tick(noon), make().tick(noon)]);
    expect(results.filter((r) => r.status === 'DONE').length).toBeGreaterThanOrEqual(1);
    expect(await prisma.notification.count({ where: { gymId, type: 'FEE_REMINDER' } })).toBe(1);
  });
});
