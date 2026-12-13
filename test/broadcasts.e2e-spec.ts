import { randomBytes, randomInt } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { addDays } from '../src/common/date-only.js';
import { istDayStart } from '../src/common/ist-boundaries.js';
import { istDateString } from '../src/common/profile/age.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import { ALLOWED_TEST_DATABASES } from './support/e2e-env.js';

// The database guard already ran (see test/support/e2e-setup.ts) before this file was loaded.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let app: INestApplication;
let prisma: PrismaService;
let baseUrl = '';

const tag = randomBytes(3).toString('hex');
const phones: string[] = [];
// The daily limit and pin ends follow the IST date. A run that crosses IST midnight can fail; run it again.
const today = istDateString();
const UNKNOWN_ID = '33333333-3333-4333-8333-333333333333';
const NOTICE = { title: 'Gym closed Sunday', body: 'Maintenance work.\nSee you on Monday!' };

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
      const users = await prisma.user.findMany({ where: { phone: { in: phones } }, select: { id: true } });
      const ids = users.map((u) => u.id);
      // Broadcasts and memberships cascade with the gym. Audit rows are removed by actor.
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


// A gym with an owner who is also a MEMBER (counted once), a trainer, a member, an unlinked ACTIVE row,
// and rows that are not recipients (INVITED, PENDING, REMOVED).
async function world(label: string) {
  const owner = await adult(`${label}o`);
  const gym = await createGym(owner.token, `Broadcast ${label}`);
  await prisma.gymMember.create({ data: { gymId: gym.id, userId: owner.id, role: 'MEMBER', status: 'ACTIVE', joinedAt: new Date() } });
  const trainer = await adult(`${label}t`);
  await prisma.gymMember.create({ data: { gymId: gym.id, userId: trainer.id, role: 'TRAINER', status: 'ACTIVE', joinedAt: new Date() } });
  const memberPerson = await adult(`${label}m`);
  await activeMember(owner, gym, memberPerson);
  await prisma.gymMember.create({ data: { gymId: gym.id, role: 'MEMBER', status: 'ACTIVE', invitedName: 'Unlinked', invitedPhone: newPhone() } });
  await prisma.gymMember.create({ data: { gymId: gym.id, role: 'MEMBER', status: 'INVITED', invitedName: 'Invited', invitedPhone: newPhone() } });
  await prisma.gymMember.create({ data: { gymId: gym.id, role: 'MEMBER', status: 'REMOVED', invitedName: 'Gone', invitedPhone: newPhone() } });
  return { owner, gym, trainer, memberPerson };
}

const create = (token: string, gymId: string, body: Json = NOTICE) => api('POST', `/gyms/${gymId}/broadcasts`, { token, body });
const list = (token: string, gymId: string, query = '') => api('GET', `/gyms/${gymId}/broadcasts${query}`, { token });
const createdAudits = (gymId: string) => prisma.auditLog.count({ where: { gymId, action: 'broadcast.created' } });

// ------------------------------------------------------------------ tests

describe('every broadcast route needs a token', () => {
  it('answers 401 TOKEN_MISSING without one', async () => {
    const id = UNKNOWN_ID;
    const routes: Array<[string, string]> = [
      ['POST', `/gyms/${id}/broadcasts`], ['GET', `/gyms/${id}/broadcasts`],
      ['POST', `/gyms/${id}/broadcasts/${id}/unpin`], ['DELETE', `/gyms/${id}/broadcasts/${id}`],
    ];
    for (const [method, path] of routes) {
      const res = await api(method, path, { body: method === 'POST' ? {} : undefined });
      expect([method, path, res.status, res.json.code]).toEqual([method, path, 401, 'TOKEN_MISSING']);
    }
  });
});

describe('sending and reading broadcasts', () => {
  it('stores an in-app broadcast, counts distinct recipients and audits without the text', async () => {
    const { owner, gym, trainer, memberPerson } = await world('s');
    const res = await create(owner.token, gym.id, { ...NOTICE, sendPush: true, sendWhatsApp: true });
    expect(res.status).toBe(201);
    expect(res.json).toEqual({
      broadcastId: res.json.broadcastId, title: NOTICE.title, body: NOTICE.body, isPinned: false, pinnedUntil: null,
      recipientsCount: 4, sentAt: res.json.sentAt, createdBy: { userId: owner.id, name: 'User so' },
    });
    const row = await prisma.broadcast.findUniqueOrThrow({ where: { id: res.json.broadcastId } });
    expect(row).toMatchObject({ gymId: gym.id, sendPush: true, sendWhatsApp: false, isPinned: false, pinnedUntil: null, recipientsCount: 4 });
    const audits = await prisma.auditLog.findMany({ where: { gymId: gym.id, action: 'broadcast.created' } });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorId: owner.id, entityType: 'broadcast', entityId: row.id, metadata: { recipientsCount: 4, isPinned: false } });
    expect(audits[0]!.metadata).toEqual({ recipientsCount: 4, isPinned: false });
    expect(audits[0]!.createdAt.getTime()).toBe(row.sentAt!.getTime());

    // Everyone with an account gets an in-app notification, except the owner who wrote it.
    const notified = await prisma.notification.findMany({ where: { gymId: gym.id, type: 'BROADCAST' } });
    expect(notified.map((n) => n.userId).sort()).toEqual([trainer.id, memberPerson.id].sort());
    expect(notified[0]).toMatchObject({ title: NOTICE.title, body: NOTICE.body, data: { gymId: gym.id, broadcastId: row.id }, readAt: null });

    for (const person of [owner, trainer, memberPerson]) {
      const board = await list(person.token, gym.id);
      expect([board.status, board.json.items.map((i: Json) => i.broadcastId)]).toEqual([200, [row.id]]);
    }
    const stranger = await adult('sx');
    expect((await list(stranger.token, gym.id)).json.code).toBe('GYM_NOT_FOUND');
    for (const person of [trainer, memberPerson]) expect((await create(person.token, gym.id)).json.code).toBe('GYM_FORBIDDEN');
    expect((await create(stranger.token, gym.id)).json.code).toBe('GYM_NOT_FOUND');
  });

  it('validates the body and the list query', async () => {
    const { owner, gym } = await world('v');
    const cases: Json[] = [
      { title: 'ab', body: 'x' },
      { title: 'Two\nlines', body: 'x' },
      { title: 'x'.repeat(81), body: 'x' },
      { title: 'Fine', body: '' },
      { title: 'Fine', body: 'x'.repeat(1001) },
      { title: 'Fine', body: 'x', pinDays: 7 },
      { title: 'Fine', body: 'x', pin: true, pinDays: 31 },
      { title: 'Fine', body: 'x', pin: true, pinDays: 0 },
    ];
    for (const body of cases) {
      const res = await create(owner.token, gym.id, body);
      expect([body, res.status, res.json.code]).toEqual([body, 400, 'VALIDATION_FAILED']);
    }
    for (const query of ['?pinned=yes', '?limit=0', '?cursor=nope', `?cursor=${UNKNOWN_ID}`]) {
      const res = await list(owner.token, gym.id, query);
      expect([query, res.status, res.json.code]).toEqual([query, 400, 'VALIDATION_FAILED']);
    }
    expect(await prisma.broadcast.count({ where: { gymId: gym.id } })).toBe(0);
  });

  it('pins for IST calendar days, allows three pins, and lists pins separately', async () => {
    const { owner, gym, memberPerson } = await world('p');
    const one = await create(owner.token, gym.id, { ...NOTICE, pin: true, pinDays: 1 });
    expect([one.status, one.json.isPinned, one.json.pinnedUntil]).toEqual([201, true, istDayStart(addDays(today, 1)).toISOString()]);
    const week = await create(owner.token, gym.id, { ...NOTICE, pin: true });
    expect(week.json.pinnedUntil).toBe(istDayStart(addDays(today, 7)).toISOString());
    const month = await create(owner.token, gym.id, { ...NOTICE, pin: true, pinDays: 30 });
    expect(month.json.pinnedUntil).toBe(istDayStart(addDays(today, 30)).toISOString());
    const fourth = await create(owner.token, gym.id, { ...NOTICE, pin: true });
    expect([fourth.status, fourth.json.code]).toEqual([409, 'BROADCAST_PIN_LIMIT_REACHED']);
    const plain = await create(owner.token, gym.id);
    expect(plain.status).toBe(201);

    const pins = await list(memberPerson.token, gym.id, '?pinned=true');
    expect([pins.json.items.map((i: Json) => i.broadcastId), pins.json.nextCursor]).toEqual([[month.json.broadcastId, week.json.broadcastId, one.json.broadcastId], null]);
    expect((await list(memberPerson.token, gym.id, '?pinned=false')).json.items.map((i: Json) => i.broadcastId)).toEqual([plain.json.broadcastId]);
    const page1 = await list(memberPerson.token, gym.id, '?limit=3');
    expect(page1.json.items).toHaveLength(3);
    const page2 = await list(memberPerson.token, gym.id, `?limit=3&cursor=${page1.json.nextCursor}`);
    expect([page2.json.items.map((i: Json) => i.broadcastId), page2.json.nextCursor]).toEqual([[one.json.broadcastId], null]);

    // An expired pin is not pinned any more and frees its slot.
    await prisma.broadcast.update({ where: { id: one.json.broadcastId }, data: { pinnedUntil: new Date(Date.now() - 1000) } });
    const expired = (await list(memberPerson.token, gym.id)).json.items.find((i: Json) => i.broadcastId === one.json.broadcastId);
    expect(expired).toMatchObject({ isPinned: false, pinnedUntil: null });
    const expiredUnpin = await api('POST', `/gyms/${gym.id}/broadcasts/${one.json.broadcastId}/unpin`, { token: owner.token });
    expect([expiredUnpin.status, expiredUnpin.json.code]).toEqual([409, 'BROADCAST_NOT_PINNED']);
    expect((await create(owner.token, gym.id, { ...NOTICE, pin: true })).status).toBe(201);
    expect(await prisma.auditLog.count({ where: { gymId: gym.id, action: 'broadcast.created', metadata: { equals: { recipientsCount: 4, isPinned: true } } } })).toBe(4);
  });

  it('unpins and deletes for the owner only, with exact audits, and refuses writes in read-only and suspended gyms', async () => {
    const { owner, gym, trainer, memberPerson } = await world('u');
    const pinned = await create(owner.token, gym.id, { ...NOTICE, pin: true });
    const id = pinned.json.broadcastId as string;
    for (const person of [trainer, memberPerson]) {
      expect((await api('POST', `/gyms/${gym.id}/broadcasts/${id}/unpin`, { token: person.token })).json.code).toBe('GYM_FORBIDDEN');
      expect((await api('DELETE', `/gyms/${gym.id}/broadcasts/${id}`, { token: person.token })).json.code).toBe('GYM_FORBIDDEN');
    }
    const unpinned = await api('POST', `/gyms/${gym.id}/broadcasts/${id}/unpin`, { token: owner.token });
    expect([unpinned.status, unpinned.json.isPinned, unpinned.json.pinnedUntil]).toEqual([200, false, null]);
    const again = await api('POST', `/gyms/${gym.id}/broadcasts/${id}/unpin`, { token: owner.token });
    expect([again.status, again.json.code]).toEqual([409, 'BROADCAST_NOT_PINNED']);
    const unpinAudits = await prisma.auditLog.findMany({ where: { gymId: gym.id, action: 'broadcast.unpinned' } });
    expect(unpinAudits.map((a) => [a.actorId, a.entityType, a.entityId, a.metadata])).toEqual([[owner.id, 'broadcast', id, {}]]);

    const other = await world('uo');
    const foreign = await create(other.owner.token, other.gym.id);
    for (const bad of [foreign.json.broadcastId, UNKNOWN_ID, 'not-a-uuid']) {
      expect((await api('POST', `/gyms/${gym.id}/broadcasts/${bad}/unpin`, { token: owner.token })).json.code).toBe('BROADCAST_NOT_FOUND');
      expect((await api('DELETE', `/gyms/${gym.id}/broadcasts/${bad}`, { token: owner.token })).json.code).toBe('BROADCAST_NOT_FOUND');
    }

    await prisma.gymSubscription.update({ where: { gymId: gym.id }, data: { status: 'READ_ONLY' } });
    try {
      expect((await create(owner.token, gym.id)).json.code).toBe('GYM_READ_ONLY');
      expect((await api('DELETE', `/gyms/${gym.id}/broadcasts/${id}`, { token: owner.token })).json.code).toBe('GYM_READ_ONLY');
      expect((await list(memberPerson.token, gym.id)).status).toBe(200);
      await prisma.gym.update({ where: { id: gym.id }, data: { status: 'SUSPENDED' } });
      expect((await create(owner.token, gym.id)).json.code).toBe('GYM_SUSPENDED');
      expect((await list(memberPerson.token, gym.id)).status).toBe(200);
    } finally {
      await prisma.gymSubscription.update({ where: { gymId: gym.id }, data: { status: 'TRIAL' } });
      await prisma.gym.update({ where: { id: gym.id }, data: { status: 'ACTIVE' } });
    }

    const deleted = await api('DELETE', `/gyms/${gym.id}/broadcasts/${id}`, { token: owner.token });
    expect([deleted.status, deleted.text]).toEqual([204, '']);
    expect((await api('DELETE', `/gyms/${gym.id}/broadcasts/${id}`, { token: owner.token })).json.code).toBe('BROADCAST_NOT_FOUND');
    const deleteAudits = await prisma.auditLog.findMany({ where: { gymId: gym.id, action: 'broadcast.deleted' } });
    expect(deleteAudits.map((a) => [a.actorId, a.entityType, a.entityId, a.metadata])).toEqual([[owner.id, 'broadcast', id, {}]]);
    expect(await createdAudits(gym.id)).toBe(1); // the creation audit stays
    expect((await list(memberPerson.token, gym.id)).json.items).toEqual([]);
  });
});

describe('daily limit', () => {
  it('lets exactly 10 of 12 simultaneous creations through', async () => {
    const { owner, gym } = await world('c');
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => create(owner.token, gym.id, { ...NOTICE, title: `Parallel ${i}` })));
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([...Array(10).fill(201), 409, 409]);
    expect(results.filter((r) => r.status === 409).map((r) => r.json.code)).toEqual(['BROADCAST_DAILY_LIMIT_REACHED', 'BROADCAST_DAILY_LIMIT_REACHED']);
    expect(await prisma.broadcast.count({ where: { gymId: gym.id } })).toBe(10);
    expect(await createdAudits(gym.id)).toBe(10);
  });

  it('is not reset by deleting the day\'s broadcasts', async () => {
    const { owner, gym, memberPerson } = await world('d');
    const ids: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const res = await create(owner.token, gym.id, { ...NOTICE, title: `Notice ${i}` });
      expect(res.status).toBe(201);
      ids.push(res.json.broadcastId);
    }
    for (const id of ids) expect((await api('DELETE', `/gyms/${gym.id}/broadcasts/${id}`, { token: owner.token })).status).toBe(204);
    expect(await prisma.broadcast.count({ where: { gymId: gym.id } })).toBe(0);
    expect((await list(memberPerson.token, gym.id)).json.items).toEqual([]);
    const eleventh = await create(owner.token, gym.id);
    expect([eleventh.status, eleventh.json.code]).toEqual([409, 'BROADCAST_DAILY_LIMIT_REACHED']);
    expect(await createdAudits(gym.id)).toBe(10);
    expect(await prisma.auditLog.count({ where: { gymId: gym.id, action: 'broadcast.deleted' } })).toBe(10);

    // Another gym's limit is separate.
    const other = await world('do');
    expect((await create(other.owner.token, other.gym.id)).status).toBe(201);
  });
});
