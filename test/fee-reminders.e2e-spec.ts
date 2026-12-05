import { randomBytes, randomInt } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { addDays } from '../src/common/date-only.js';
import { istDateString } from '../src/common/profile/age.js';
import type { FeeReminderType } from '../src/fee-reminders/reminder-constants.js';
import type { QueueResult, ReminderQueueService } from '../src/fee-reminders/reminder-queue.service.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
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
});
