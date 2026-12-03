import { randomBytes, randomInt } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
const today = istDateString();
const UNKNOWN_ID = '33333333-3333-4333-8333-333333333333';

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
      await prisma.gym.deleteMany({ where: { createdById: { in: ids } } }); // memberships and trainer links cascade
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

async function createGym(token: string, name = 'Trainer Gym'): Promise<Json> {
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

// Owner invites; the person signs in (linking) and accepts. Returns the trainer row id.
async function activeTrainer(owner: Person, gym: Json, label: string): Promise<{ person: Person; trainerId: string }> {
  const phone = newPhone();
  const invited = await api('POST', `/gyms/${gym.id}/trainers`, { token: owner.token, body: { name: `Coach ${label}`, phone } });
  expect(invited.status).toBe(201);
  const person = await adult(label, phone);
  expect((await api('POST', `/gyms/${gym.id}/trainer-invitation/accept`, { token: person.token })).status).toBe(200);
  return { person, trainerId: invited.json.trainerId };
}

// ------------------------------------------------------------------ tests

describe('every trainer route needs a token', () => {
  it('answers 401 TOKEN_MISSING without one', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const routes: Array<[string, string]> = [
      ['POST', `/gyms/${id}/trainers`], ['GET', `/gyms/${id}/trainers`], ['DELETE', `/gyms/${id}/trainers/${id}`],
      ['POST', `/gyms/${id}/trainer-invitation/accept`], ['PUT', `/gyms/${id}/trainers/${id}/members/${id}`],
      ['DELETE', `/gyms/${id}/trainers/${id}/members/${id}`], ['GET', `/gyms/${id}/trainers/me/members`],
    ];
    for (const [method, path] of routes) {
      const res = await api(method, path, { body: method === 'GET' || method === 'DELETE' ? undefined : {} });
      expect([method, path, res.status, res.json.code]).toEqual([method, path, 401, 'TOKEN_MISSING']);
    }
  });
});

describe('trainer lifecycle', () => {
  let owner: Person;
  let gym: Json;

  beforeAll(async () => {
    owner = await adult('lo');
    gym = await createGym(owner.token);
  });

  it('invites, links at sign-in, shows the invitation in /auth/me, and accepts', async () => {
    const phone = newPhone();
    const invited = await api('POST', `/gyms/${gym.id}/trainers`, { token: owner.token, body: { name: 'Coach Ravi', phone } });
    expect(invited.status).toBe(201);
    expect(invited.json).toMatchObject({ status: 'INVITED', registered: false, name: 'Coach Ravi', phone });

    const person = await adult('lr', phone);
    const me = await api('GET', '/auth/me', { token: person.token });
    expect(me.json.gyms).toEqual(expect.arrayContaining([expect.objectContaining({ gymId: gym.id, role: 'TRAINER', status: 'INVITED' })]));

    const accepted = await api('POST', `/gyms/${gym.id}/trainer-invitation/accept`, { token: person.token });
    expect(accepted.status).toBe(200);
    expect(accepted.json).toEqual({ gymId: gym.id, gymName: gym.name, status: 'ACTIVE' });
    const again = await api('POST', `/gyms/${gym.id}/trainer-invitation/accept`, { token: person.token });
    expect([again.status, again.json.code]).toEqual([409, 'ALREADY_TRAINER']);

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: invited.json.trainerId, action: 'trainer.accepted' } });
    expect(audit.metadata).toEqual({});
  });

  it('refuses existing trainers, the owner, non-owners and strangers', async () => {
    const { person } = await activeTrainer(owner, gym, 'le');
    const dup = await api('POST', `/gyms/${gym.id}/trainers`, { token: owner.token, body: { name: 'Again', phone: person.phone } });
    expect([dup.status, dup.json.code]).toEqual([409, 'TRAINER_EXISTS']);
    const self = await api('POST', `/gyms/${gym.id}/trainers`, { token: owner.token, body: { name: 'Me Myself', phone: owner.phone } });
    expect([self.status, self.json.code]).toEqual([409, 'TRAINER_IS_OWNER']);
    const byTrainer = await api('POST', `/gyms/${gym.id}/trainers`, { token: person.token, body: { name: 'Nope', phone: newPhone() } });
    expect([byTrainer.status, byTrainer.json.code]).toEqual([403, 'GYM_FORBIDDEN']);
    const stranger = await adult('ls');
    const byStranger = await api('GET', `/gyms/${gym.id}/trainers`, { token: stranger.token });
    expect([byStranger.status, byStranger.json.code]).toEqual([404, 'GYM_NOT_FOUND']);
  });

  it('refuses acceptance with GYM_READ_ONLY or GYM_SUSPENDED (assertWritable), leaving the invitation', async () => {
    const phone = newPhone();
    const invited = await api('POST', `/gyms/${gym.id}/trainers`, { token: owner.token, body: { name: 'Coach Later', phone } });
    const person = await adult('lw', phone);
    await prisma.gymSubscription.update({ where: { gymId: gym.id }, data: { status: 'READ_ONLY' } });
    try {
      const res = await api('POST', `/gyms/${gym.id}/trainer-invitation/accept`, { token: person.token });
      expect([res.status, res.json.code]).toEqual([403, 'GYM_READ_ONLY']);
    } finally {
      await prisma.gymSubscription.update({ where: { gymId: gym.id }, data: { status: 'TRIAL' } });
    }
    await prisma.gym.update({ where: { id: gym.id }, data: { status: 'SUSPENDED' } });
    try {
      const res = await api('POST', `/gyms/${gym.id}/trainer-invitation/accept`, { token: person.token });
      expect([res.status, res.json.code]).toEqual([403, 'GYM_SUSPENDED']);
    } finally {
      await prisma.gym.update({ where: { id: gym.id }, data: { status: 'ACTIVE' } });
    }
    expect((await prisma.gymMember.findUniqueOrThrow({ where: { id: invited.json.trainerId } })).status).toBe('INVITED');
    const nobody = await adult('ln');
    const none = await api('POST', `/gyms/${gym.id}/trainer-invitation/accept`, { token: nobody.token });
    expect([none.status, none.json.code]).toEqual([404, 'INVITATION_NOT_FOUND']);
  });

  it('lists trainers for the owner with the member-list phone rule', async () => {
    const list = await api('GET', `/gyms/${gym.id}/trainers`, { token: owner.token });
    expect(list.status).toBe(200);
    expect(list.json.items.length).toBeGreaterThanOrEqual(3);
    for (const t of list.json.items) expect(['ACTIVE', 'INVITED']).toContain(t.status);
    expect(list.json.items.every((t: Json) => typeof t.phone === 'string')).toBe(true);
    const bad = await api('GET', `/gyms/${gym.id}/trainers?status=PENDING`, { token: owner.token });
    expect([bad.status, bad.json.code]).toEqual([400, 'VALIDATION_FAILED']);
  });
});

describe('assigning members', () => {
  it('assigns idempotently, lists names only, limits trainers to themselves, and unassigns', async () => {
    const owner = await adult('ao');
    const gym = await createGym(owner.token, 'Assign Gym');
    const { person: coach, trainerId } = await activeTrainer(owner, gym, 'ac');
    const { person: coach2, trainerId: trainer2Id } = await activeTrainer(owner, gym, 'ad');
    const member = await adult('am');
    const memberId = await activeMember(owner, gym, member);

    const first = await api('PUT', `/gyms/${gym.id}/trainers/${trainerId}/members/${memberId}`, { token: owner.token });
    expect([first.status, first.json.created]).toEqual([201, true]);
    const again = await api('PUT', `/gyms/${gym.id}/trainers/${trainerId}/members/${memberId}`, { token: owner.token });
    expect([again.status, again.json.created, again.json.assignedAt]).toEqual([200, false, first.json.assignedAt]);
    expect(await prisma.auditLog.count({ where: { gymId: gym.id, action: 'trainer.member_assigned' } })).toBe(1);

    const mine = await api('GET', `/gyms/${gym.id}/trainers/me/members`, { token: coach.token });
    expect(mine.json.items).toEqual([expect.objectContaining({ memberId, userId: member.id, name: 'User am' })]);
    expect(mine.text).not.toMatch(/\+91|"phone/);
    const notMine = await api('GET', `/gyms/${gym.id}/trainers/${trainerId}/members`, { token: coach2.token });
    expect([notMine.status, notMine.json.code]).toEqual([403, 'GYM_FORBIDDEN']);
    const byMember = await api('GET', `/gyms/${gym.id}/trainers/me/members`, { token: member.token });
    expect([byMember.status, byMember.json.code]).toEqual([403, 'GYM_FORBIDDEN']);
    expect((await api('GET', `/gyms/${gym.id}/trainers/${trainer2Id}/members`, { token: owner.token })).json.items).toEqual([]);

    const invitedPhone = newPhone();
    const invited = await api('POST', `/gyms/${gym.id}/trainers`, { token: owner.token, body: { name: 'Not Yet', phone: invitedPhone } });
    const notActive = await api('PUT', `/gyms/${gym.id}/trainers/${invited.json.trainerId}/members/${memberId}`, { token: owner.token });
    expect([notActive.status, notActive.json.code]).toEqual([409, 'TRAINER_NOT_ACTIVE']);
    const unknown = await api('PUT', `/gyms/${gym.id}/trainers/${trainerId}/members/${UNKNOWN_ID}`, { token: owner.token });
    expect([unknown.status, unknown.json.code]).toEqual([404, 'MEMBER_NOT_FOUND']);

    expect((await api('DELETE', `/gyms/${gym.id}/trainers/${trainerId}/members/${memberId}`, { token: owner.token })).status).toBe(204);
    const gone = await api('DELETE', `/gyms/${gym.id}/trainers/${trainerId}/members/${memberId}`, { token: owner.token });
    expect([gone.status, gone.json.code]).toEqual([404, 'TRAINER_ASSIGNMENT_NOT_FOUND']);
  });

  it('removing a trainer deletes their assignments and is refused twice', async () => {
    const owner = await adult('ro');
    const gym = await createGym(owner.token, 'Remove Gym');
    const { person: coach, trainerId } = await activeTrainer(owner, gym, 'rc');
    for (const label of ['r1', 'r2']) {
      const m = await adult(label);
      const id = await activeMember(owner, gym, m);
      await api('PUT', `/gyms/${gym.id}/trainers/${trainerId}/members/${id}`, { token: owner.token });
    }
    expect((await api('DELETE', `/gyms/${gym.id}/trainers/${trainerId}`, { token: owner.token })).status).toBe(204);
    expect(await prisma.trainerAssignment.count({ where: { trainerId } })).toBe(0);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: trainerId, action: 'trainer.removed' } });
    expect(audit.metadata).toEqual({ previousStatus: 'ACTIVE', unassignedMembers: 2 });
    const twice = await api('DELETE', `/gyms/${gym.id}/trainers/${trainerId}`, { token: owner.token });
    expect([twice.status, twice.json.code]).toEqual([409, 'TRAINER_NOT_REMOVABLE']);
    const asRemoved = await api('GET', `/gyms/${gym.id}/trainers/me/members`, { token: coach.token });
    expect([asRemoved.status, asRemoved.json.code]).toEqual([404, 'GYM_NOT_FOUND']);
  });

  it('refuses owner writes in read-only gyms', async () => {
    const owner = await adult('wo');
    const gym = await createGym(owner.token, 'Write Gym');
    await prisma.gymSubscription.update({ where: { gymId: gym.id }, data: { status: 'READ_ONLY' } });
    try {
      const res = await api('POST', `/gyms/${gym.id}/trainers`, { token: owner.token, body: { name: 'Coach X', phone: newPhone() } });
      expect([res.status, res.json.code]).toEqual([403, 'GYM_READ_ONLY']);
      expect((await api('GET', `/gyms/${gym.id}/trainers`, { token: owner.token })).status).toBe(200);
    } finally {
      await prisma.gymSubscription.update({ where: { gymId: gym.id }, data: { status: 'TRIAL' } });
    }
  });
});

describe('audit privacy', () => {
  it('keeps trainer audit metadata to the agreed fields', async () => {
    const users = await prisma.user.findMany({ where: { phone: { in: phones } }, select: { id: true } });
    const audits = await prisma.auditLog.findMany({ where: { actorId: { in: users.map((u) => u.id) }, action: { startsWith: 'trainer.' } } });
    const agreed: Record<string, string[]> = {
      'trainer.invited': ['reInvited'],
      'trainer.accepted': [],
      'trainer.removed': ['previousStatus', 'unassignedMembers'],
      'trainer.member_assigned': ['memberId', 'trainerId'],
      'trainer.member_unassigned': ['memberId', 'trainerId'],
    };
    expect(audits.length).toBeGreaterThan(5);
    for (const a of audits) expect([a.action, Object.keys(a.metadata as Json).sort()]).toEqual([a.action, agreed[a.action]]);
  });
});
