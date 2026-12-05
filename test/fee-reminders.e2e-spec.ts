import { randomBytes, randomInt } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { istDateString } from '../src/common/profile/age.js';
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
      // Reminder settings, usage rows and memberships cascade with the gym. Audit rows are removed by actor.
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

async function activeMember(owner: Person, gym: Json, person: Person): Promise<string> {
  expect((await api('POST', '/gyms/join', { token: person.token, body: { code: gym.code, whatsappConsent: false } })).status).toBe(200);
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
