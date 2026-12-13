import { createHmac, randomBytes, randomInt } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { addDays } from '../src/common/date-only.js';
import { fromDateOnly, istDateString, toDateOnly } from '../src/common/profile/age.js';
import { SubscriptionLifecycleService } from '../src/gyms/subscription-lifecycle.service.js';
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
const uname = (label: string) => `e2e${tag}${label}`;
const today = istDateString();
const day = (n: number) => addDays(today, n);
const HERE = { latitude: 23.1815, longitude: 79.9864 };
const UNKNOWN_ID = '33333333-3333-4333-8333-333333333333';
const BADGE_DAYS = [7, 14, 30, 60, 100, 200, 365];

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

  // Reference data, as prisma/seed.ts creates it. The scratch database uses the default rest-day rule.
  for (const days of BADGE_DAYS) {
    const data = { name: `${days} Day Streak`, description: `Checked in ${days} days in a row`, streakThreshold: days };
    await prisma.badge.upsert({ where: { code: `STREAK_${days}` }, create: { code: `STREAK_${days}`, ...data }, update: data });
  }
  const rule = { windowDays: 7, allowed: 1 };
  await prisma.appConfig.upsert({ where: { key: 'streak.rest_day' }, create: { key: 'streak.rest_day', value: rule }, update: { value: rule } });

  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
}, 60_000);

afterAll(async () => {
  try {
    if (prisma) {
      const users = await prisma.user.findMany({ where: { phone: { in: phones } }, select: { id: true } });
      const ids = users.map((u) => u.id);
      const gyms = await prisma.gym.findMany({ where: { createdById: { in: ids } }, select: { id: true } });
      // check_ins restrict deletion of their gym and user, so they go first.
      await prisma.checkIn.deleteMany({ where: { OR: [{ userId: { in: ids } }, { gymId: { in: gyms.map((g) => g.id) } }] } });
      await prisma.gym.deleteMany({ where: { createdById: { in: ids } } });
      await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
      await prisma.otpRequest.deleteMany({ where: { phone: { in: phones } } });
      await prisma.user.deleteMany({ where: { id: { in: ids } } }); // streaks, events and badges cascade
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
  const res = await fetch(`${baseUrl}/api/v1${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let json: Json = {};
  try {
    json = text ? (JSON.parse(text) as Json) : {};
  } catch {
    /* not JSON */
  }
  return { status: res.status, json, text, headers: res.headers };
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

async function adult(label: string): Promise<Person> {
  const session = await signIn();
  const res = await api('PUT', '/users/me/profile', {
    token: session.token,
    body: { name: `User ${label}`, username: uname(label), dateOfBirth: dobFor(30) },
  });
  expect(res.status).toBe(200);
  const id = (await prisma.user.findUniqueOrThrow({ where: { phone: session.phone } })).id;
  return { ...session, id };
}

async function createGym(token: string, name = 'Streak Gym'): Promise<Json> {
  const res = await api('POST', '/gyms', { token, body: { name: `${name} ${tag}`, city: 'Jabalpur', ...HERE } });
  expect(res.status).toBe(201);
  return res.json;
}

// Joins with the gym code and is approved: an ACTIVE MEMBER. joinedAt is moved back so past holidays can count.
async function activate(owner: Person, gym: Json, person: Person): Promise<string> {
  const joined = await api('POST', '/gyms/join', { token: person.token, body: { code: gym.code, whatsappConsent: false } });
  expect(joined.status).toBe(200);
  const row = await prisma.gymMember.findFirstOrThrow({ where: { gymId: gym.id, userId: person.id, role: 'MEMBER' } });
  if (row.status !== 'ACTIVE') {
    expect((await api('POST', `/gyms/${gym.id}/join-requests/${row.id}/approve`, { token: owner.token })).status).toBe(200);
  }
  await prisma.gymMember.update({ where: { id: row.id }, data: { joinedAt: new Date(`${day(-60)}T00:00:00.000Z`) } });
  return row.id;
}

const qr = (owner: Person, gymId: string) => api('GET', `/gyms/${gymId}/check-in-qr`, { token: owner.token });
async function scan(person: Person, owner: Person, gymId: string, over: Json = {}) {
  const code = await qr(owner, gymId);
  expect(code.status).toBe(200);
  return api('POST', `/gyms/${gymId}/check-ins`, {
    token: person.token,
    body: { token: code.json.token, ...HERE, accuracyM: 10, ...over },
  });
}
const streakOf = (person: Person) => api('GET', '/users/me/streak', { token: person.token });

// A token for any window, signed with the gym's secret read from the database (as the server would).
async function tokenFor(gymId: string, window: number): Promise<string> {
  const { qrSecret } = await prisma.gym.findUniqueOrThrow({ where: { id: gymId }, select: { qrSecret: true } });
  const mac = createHmac('sha256', qrSecret).update(`calfit:checkin:v1:${gymId}:${window}`).digest('base64url');
  return `v1.${window}.${mac}`;
}
const currentWindow = () => Math.floor(Date.now() / 60_000);

// Past check-ins on consecutive days, with the events and streak row the module itself would have written.
async function seedHistory(userId: string, gymId: string, days: string[]): Promise<string[]> {
  const ids: string[] = [];
  for (const d of days) {
    const row = await prisma.checkIn.create({
      data: { userId, gymId, checkInDate: fromDateOnly(d), checkedInAt: new Date(`${d}T05:00:00.000Z`), source: 'MANUAL' },
    });
    ids.push(row.id);
  }
  await prisma.streakEvent.createMany({
    data: days.map((d, i) => ({ userId, type: (i === 0 ? 'RESET' : 'INCREMENT') as 'RESET' | 'INCREMENT', eventDate: fromDateOnly(d), streakAfter: i + 1 })),
  });
  const n = days.length;
  const data = {
    currentStreak: n, longestStreak: n, totalCheckIns: n,
    streakStartDate: fromDateOnly(days[0]!), lastCheckInDate: fromDateOnly(days[n - 1]!),
  };
  await prisma.streak.upsert({ where: { userId }, create: { userId, ...data }, update: data });
  return ids;
}

const holiday = (gymId: string, d: string) =>
  prisma.gymHoliday.upsert({
    where: { gymId_date: { gymId, date: fromDateOnly(d) } },
    create: { gymId, date: fromDateOnly(d) },
    update: {},
  });

// ------------------------------------------------------------------ tests

describe('every check-in route needs a token', () => {
  it('answers 401 TOKEN_MISSING without one', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const routes: Array<[string, string]> = [
      ['GET', `/gyms/${id}/check-in-qr`], ['POST', `/gyms/${id}/check-ins`], ['POST', `/gyms/${id}/members/${id}/check-ins`],
      ['POST', `/gyms/${id}/check-ins/${id}/void`], ['GET', `/gyms/${id}/check-ins`], ['GET', '/users/me/streak'],
      ['GET', '/users/me/check-ins'],
    ];
    for (const [method, path] of routes) {
      const res = await api(method, path, { body: method === 'GET' ? undefined : {} });
      expect([method, path, res.status, res.json.code]).toEqual([method, path, 401, 'TOKEN_MISSING']);
    }
  });
});

describe('scanning in', () => {
  let owner: Person;
  let member: Person;
  let gym: Json;
  let otherGym: Json;

  beforeAll(async () => {
    owner = await adult('so');
    member = await adult('sm');
    gym = await createGym(owner.token);
    otherGym = await createGym(owner.token, 'Other');
    await activate(owner, gym, member);
  });

  it('gives the owner a short-lived QR that never contains the secret, and hides it from others', async () => {
    const res = await qr(owner, gym.id);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.json).toMatchObject({ gymId: gym.id, token: expect.stringMatching(/^v1\.\d+\./) });
    expect(Date.parse(res.json.expiresAt) - Date.parse(res.json.issuedAt)).toBe(60_000);
    const { qrSecret } = await prisma.gym.findUniqueOrThrow({ where: { id: gym.id }, select: { qrSecret: true } });
    expect(res.text).not.toContain(qrSecret);
    expect((await qr(member, gym.id)).json.code).toBe('GYM_FORBIDDEN');
  });

  it('refuses bad tokens and locations without writing anything', async () => {
    const before = await prisma.checkIn.count({ where: { userId: member.id } });
    const post = (body: Json) => api('POST', `/gyms/${gym.id}/check-ins`, { token: member.token, body });
    const good = (await qr(owner, gym.id)).json.token as string;
    const cases: Array<[Json, number, string]> = [
      [{ token: await tokenFor(gym.id, currentWindow() - 2), ...HERE, accuracyM: 10 }, 400, 'CHECKIN_TOKEN_EXPIRED'],
      [{ token: await tokenFor(otherGym.id, currentWindow()), ...HERE, accuracyM: 10 }, 400, 'CHECKIN_TOKEN_INVALID'],
      [{ token: `${good.slice(0, -2)}xx`, ...HERE, accuracyM: 10 }, 400, 'CHECKIN_TOKEN_INVALID'],
      [{ token: good, ...HERE, accuracyM: 101 }, 400, 'CHECKIN_LOCATION_INACCURATE'],
      [{ token: good, latitude: HERE.latitude + 0.01, longitude: HERE.longitude, accuracyM: 10 }, 400, 'CHECKIN_TOO_FAR'],
      [{ token: good, ...HERE }, 400, 'VALIDATION_FAILED'], // no accuracy: GPS unavailable
      [{ token: good }, 400, 'VALIDATION_FAILED'],
    ];
    for (const [body, status, code] of cases) {
      const res = await post(body);
      expect([code, res.status, res.json.code]).toEqual([code, status, code]);
    }
    expect(await prisma.checkIn.count({ where: { userId: member.id } })).toBe(before);
  });

  it('is for members of the gym only', async () => {
    const stranger = await adult('ss');
    expect((await scan(stranger, owner, gym.id)).json.code).toBe('GYM_NOT_FOUND');
    expect((await scan(owner, owner, gym.id)).json.code).toBe('MEMBERSHIP_NOT_FOUND'); // an owner without a MEMBER row
  });

  it('needs a finished profile (an imported member linked at sign-in)', async () => {
    const phone = newPhone();
    expect((await api('POST', `/gyms/${gym.id}/members`, { token: owner.token, body: { name: 'Imported', phone } })).status).toBe(201);
    const linked = await signIn(phone);
    const person = { ...linked, id: (await prisma.user.findUniqueOrThrow({ where: { phone } })).id };
    expect((await prisma.gymMember.findFirstOrThrow({ where: { gymId: gym.id, userId: person.id } })).status).toBe('ACTIVE');
    const res = await scan(person, owner, gym.id);
    expect([res.status, res.json.code]).toEqual([409, 'PROFILE_NOT_COMPLETED']);
  });

  it('records the check-in with the distance only, starts the streak, and allows one per day', async () => {
    const res = await scan(member, owner, gym.id, { latitude: HERE.latitude + 50 / 111195 });
    expect(res.status).toBe(201);
    expect(res.json.checkIn).toMatchObject({ gymId: gym.id, date: today, source: 'QR', distanceM: 50, voided: false });
    expect(res.json.streak).toMatchObject({ status: 'CHECKED_IN_TODAY', currentStreak: 1, checkedInToday: true });
    const row = await prisma.checkIn.findUniqueOrThrow({ where: { id: res.json.checkIn.checkInId } });
    expect([row.latitude, row.longitude, row.distanceM, toDateOnly(row.checkInDate)]).toEqual([null, null, 50, today]);
    expect(istDateString(row.checkedInAt)).toBe(today);

    const again = await scan(member, owner, gym.id);
    expect([again.status, again.json.code]).toEqual([409, 'ALREADY_CHECKED_IN_TODAY']);
  });
});

describe('radius changes by the owner', () => {
  it('applies a wider radius to the next scan, at the limit and just beyond it', async () => {
    const owner = await adult('wo');
    const member = await adult('wm');
    const gym = await createGym(owner.token, 'Basement');
    await activate(owner, gym, member);
    const at = (metres: number) => scan(member, owner, gym.id, { latitude: HERE.latitude + metres / 111195, accuracyM: 100 });
    const setRadius = (checkInRadiusM: number) => api('PATCH', `/gyms/${gym.id}`, { token: owner.token, body: { checkInRadiusM } });

    const narrowed = await setRadius(120);
    expect([narrowed.status, narrowed.json.checkInRadiusM]).toEqual([200, 120]);
    expect((await at(121)).json.code).toBe('CHECKIN_TOO_FAR');
    expect((await at(150)).json.code).toBe('CHECKIN_TOO_FAR');
    const widened = await setRadius(150);
    expect([widened.status, widened.json.checkInRadiusM]).toEqual([200, 150]);
    expect((await at(151)).json.code).toBe('CHECKIN_TOO_FAR');
    const inside = await at(150);
    expect([inside.status, inside.json.checkIn.distanceM]).toEqual([201, 150]);

    for (const radius of [49, 501, 120.5]) {
      expect([radius, (await setRadius(radius)).json.code]).toEqual([radius, 'VALIDATION_FAILED']);
    }
  });
});

describe('rest-day forgiveness', () => {
  it('forgives one missed day, but starts again after two', async () => {
    const owner = await adult('fo');
    const gym = await createGym(owner.token, 'Forgiving');
    const one = await adult('f1');
    await activate(owner, gym, one);
    await seedHistory(one.id, gym.id, [day(-3), day(-2)]);
    expect((await scan(one, owner, gym.id)).json.streak).toMatchObject({ currentStreak: 3 });
    const two = await adult('f2');
    await activate(owner, gym, two);
    await seedHistory(two.id, gym.id, [day(-4), day(-3)]);
    expect((await scan(two, owner, gym.id)).json.streak).toMatchObject({ currentStreak: 1, longestStreak: 2 });
  });

  it('starts the run again when a void leaves more missed days than the rest day covers', async () => {
    const owner = await adult('vo');
    const gym = await createGym(owner.token, 'Voiding');
    const member = await adult('vm');
    await activate(owner, gym, member);
    const ids = await seedHistory(member.id, gym.id, [day(-3), day(-2), day(-1)]);
    expect((await scan(member, owner, gym.id)).json.streak.currentStreak).toBe(4);
    const voidIt = (id: string) => api('POST', `/gyms/${gym.id}/check-ins/${id}/void`, { token: owner.token, body: { reason: 'Was not here' } });
    expect((await voidIt(ids[2]!)).json.streak).toMatchObject({ currentStreak: 3 }); // one missed day: forgiven
    expect((await voidIt(ids[1]!)).json.streak).toMatchObject({ currentStreak: 1 }); // two in a row: not
  });
});

describe('concurrency', () => {
  it('lets exactly one of many simultaneous scans by one person win, including the first streak row', async () => {
    const owner = await adult('co');
    const member = await adult('cm');
    const gymA = await createGym(owner.token, 'Race A');
    const gymB = await createGym(owner.token, 'Race B');
    await activate(owner, gymA, member);
    await activate(owner, gymB, member);
    const [tokenA, tokenB] = [(await qr(owner, gymA.id)).json.token, (await qr(owner, gymB.id)).json.token];
    const post = (gymId: string, token: string) =>
      api('POST', `/gyms/${gymId}/check-ins`, { token: member.token, body: { token, ...HERE, accuracyM: 10 } });

    const results = await Promise.all([
      ...Array.from({ length: 4 }, () => post(gymA.id, tokenA)),
      ...Array.from({ length: 4 }, () => post(gymB.id, tokenB)),
    ]);

    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status !== 201).map((r) => [r.status, r.json.code])).toEqual(
      Array.from({ length: 7 }, () => [409, 'ALREADY_CHECKED_IN_TODAY']),
    );
    expect(await prisma.checkIn.count({ where: { userId: member.id } })).toBe(1);
    expect(await prisma.streak.findUniqueOrThrow({ where: { userId: member.id } })).toMatchObject({ currentStreak: 1, totalCheckIns: 1 });
    expect(await prisma.streakEvent.count({ where: { userId: member.id } })).toBe(1);
  });
});

describe('holidays across several gyms', () => {
  let owner: Person;
  let gymA: Json;
  let gymB: Json;

  beforeAll(async () => {
    owner = await adult('ho');
    gymA = await createGym(owner.token, 'Holiday A');
    gymB = await createGym(owner.token, 'Holiday B');
  });

  it('does not excuse a missed day when only one of the gyms was on holiday', async () => {
    const member = await adult('h1');
    await activate(owner, gymA, member);
    await activate(owner, gymB, member);
    await seedHistory(member.id, gymA.id, [day(-2)]);
    await holiday(gymA.id, day(-1));
    const res = await scan(member, owner, gymA.id);
    expect(res.json.streak).toMatchObject({ currentStreak: 2 });
    const row = await prisma.streak.findUniqueOrThrow({ where: { userId: member.id } });
    expect(row.lastRestDayUsedOn && toDateOnly(row.lastRestDayUsedOn)).toBe(day(-1)); // the rest day was used
  });

  it('excuses the day when every gym was on holiday, keeping the rest day', async () => {
    const member = await adult('h2');
    await activate(owner, gymA, member);
    await activate(owner, gymB, member);
    await seedHistory(member.id, gymB.id, [day(-3)]);
    await holiday(gymA.id, day(-2));
    await holiday(gymB.id, day(-2));
    await holiday(gymA.id, day(-1));
    await holiday(gymB.id, day(-1));
    const res = await scan(member, owner, gymB.id);
    expect(res.json.streak).toMatchObject({ currentStreak: 2 });
    expect((await prisma.streak.findUniqueOrThrow({ where: { userId: member.id } })).lastRestDayUsedOn).toBeNull();
  });
});

describe('owner actions', () => {
  let owner: Person;
  let gym: Json;

  beforeAll(async () => {
    owner = await adult('oo');
    gym = await createGym(owner.token, 'Owner Actions');
  });

  it('marks an active member present for today, once, with an audit entry', async () => {
    const member = await adult('o1');
    const memberId = await activate(owner, gym, member);
    const res = await api('POST', `/gyms/${gym.id}/members/${memberId}/check-ins`, { token: owner.token });
    expect(res.status).toBe(201);
    expect(res.json.checkIn).toMatchObject({ source: 'MANUAL', date: today, distanceM: null });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: res.json.checkIn.checkInId, action: 'check_in.manual' } });
    expect(audit.metadata).toEqual({ checkInDate: today });
    const again = await api('POST', `/gyms/${gym.id}/members/${memberId}/check-ins`, { token: owner.token });
    expect([again.status, again.json.code]).toEqual([409, 'ALREADY_CHECKED_IN_TODAY']);

    const invited = await api('POST', `/gyms/${gym.id}/members`, { token: owner.token, body: { name: 'Not yet', phone: newPhone() } });
    const notActive = await api('POST', `/gyms/${gym.id}/members/${invited.json.memberId}/check-ins`, { token: owner.token });
    expect([notActive.status, notActive.json.code]).toEqual([409, 'MEMBER_NOT_ACTIVE']);
    const unknown = await api('POST', `/gyms/${gym.id}/members/${UNKNOWN_ID}/check-ins`, { token: owner.token });
    expect([unknown.status, unknown.json.code]).toEqual([404, 'MEMBER_NOT_FOUND']);
  });

  it('voids a recent check-in with a reason and recalculates the streak', async () => {
    const member = await adult('o2');
    await activate(owner, gym, member);
    const [, middle] = await seedHistory(member.id, gym.id, [day(-2), day(-1)]);
    expect((await scan(member, owner, gym.id)).json.streak.currentStreak).toBe(3);

    const res = await api('POST', `/gyms/${gym.id}/check-ins/${middle}/void`, { token: owner.token, body: { reason: 'Was not here' } });
    expect(res.status).toBe(200);
    expect(res.json.checkIn).toMatchObject({ voided: true, date: day(-1) });
    expect(res.json.streak).toMatchObject({ status: 'CHECKED_IN_TODAY', currentStreak: 2 });
    const row = await prisma.checkIn.findUniqueOrThrow({ where: { id: middle! } });
    expect([row.voidReason, row.voidedById]).toEqual(['Was not here', owner.id]);
    expect(await prisma.streakEvent.count({ where: { userId: member.id, type: 'RECALCULATED' } })).toBe(1);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: middle!, action: 'check_in.voided' } });
    expect(audit.metadata).toEqual({ checkInDate: day(-1), source: 'MANUAL' });

    const twice = await api('POST', `/gyms/${gym.id}/check-ins/${middle}/void`, { token: owner.token, body: { reason: 'Again' } });
    expect([twice.status, twice.json.code]).toEqual([409, 'CHECKIN_ALREADY_VOIDED']);
    const noReason = await api('POST', `/gyms/${gym.id}/check-ins/${UNKNOWN_ID}/void`, { token: owner.token, body: {} });
    expect(noReason.json.code).toBe('VALIDATION_FAILED');
    const unknown = await api('POST', `/gyms/${gym.id}/check-ins/${UNKNOWN_ID}/void`, { token: owner.token, body: { reason: 'Unknown' } });
    expect([unknown.status, unknown.json.code]).toEqual([404, 'CHECKIN_NOT_FOUND']);
  });

  it('refuses to void check-ins older than 7 days', async () => {
    const member = await adult('o3');
    await activate(owner, gym, member);
    const [old] = await seedHistory(member.id, gym.id, [day(-8)]);
    const res = await api('POST', `/gyms/${gym.id}/check-ins/${old}/void`, { token: owner.token, body: { reason: 'Too late' } });
    expect([res.status, res.json.code]).toEqual([409, 'CHECKIN_VOID_WINDOW_PASSED']);
  });

  it('awards the 7-day badge and removes it when the check-in that earned it is voided', async () => {
    const member = await adult('o4');
    await activate(owner, gym, member);
    await seedHistory(member.id, gym.id, [-6, -5, -4, -3, -2, -1].map(day));
    const res = await scan(member, owner, gym.id);
    expect(res.json.newBadges.map((b: Json) => b.code)).toEqual(['STREAK_7']);
    expect((await streakOf(member)).json.badges.map((b: Json) => b.code)).toEqual(['STREAK_7']);

    await api('POST', `/gyms/${gym.id}/check-ins/${res.json.checkIn.checkInId}/void`, { token: owner.token, body: { reason: 'Shared photo' } });
    const after = await streakOf(member);
    expect(after.json).toMatchObject({ currentStreak: 6, longestStreak: 6, badges: [] });
  });
});

describe('read-only and suspended gyms', () => {
  it('lets members check in when read-only but blocks owner actions; blocks check-ins when suspended', async () => {
    const owner = await adult('ro');
    const member = await adult('rm');
    const other = await adult('rx');
    const gym = await createGym(owner.token, 'Status');
    await activate(owner, gym, member);
    const otherId = await activate(owner, gym, other);

    await prisma.gymSubscription.update({ where: { gymId: gym.id }, data: { status: 'READ_ONLY' } });
    try {
      const scanned = await scan(member, owner, gym.id);
      expect(scanned.status).toBe(201);
      const mark = await api('POST', `/gyms/${gym.id}/members/${otherId}/check-ins`, { token: owner.token });
      expect([mark.status, mark.json.code]).toEqual([403, 'GYM_READ_ONLY']);
      const voided = await api('POST', `/gyms/${gym.id}/check-ins/${scanned.json.checkIn.checkInId}/void`, {
        token: owner.token,
        body: { reason: 'Read only' },
      });
      expect([voided.status, voided.json.code]).toEqual([403, 'GYM_READ_ONLY']);
    } finally {
      await prisma.gymSubscription.update({ where: { gymId: gym.id }, data: { status: 'TRIAL' } });
    }

    await prisma.gym.update({ where: { id: gym.id }, data: { status: 'SUSPENDED' } });
    try {
      expect((await qr(owner, gym.id)).json.code).toBe('GYM_SUSPENDED');
      const token = await tokenFor(gym.id, currentWindow());
      const blocked = await api('POST', `/gyms/${gym.id}/check-ins`, { token: other.token, body: { token, ...HERE, accuracyM: 10 } });
      expect([blocked.status, blocked.json.code]).toEqual([403, 'GYM_SUSPENDED']);
      expect((await api('GET', `/gyms/${gym.id}/check-ins`, { token: owner.token })).status).toBe(200);
    } finally {
      await prisma.gym.update({ where: { id: gym.id }, data: { status: 'ACTIVE' } });
    }
  });
});

describe('an ended trial', () => {
  it('blocks owner writes but keeps members and streaks, which carry on', async () => {
    const owner = await adult('eo');
    const member = await adult('em');
    const gym = await createGym(owner.token, 'Ended');
    const memberId = await activate(owner, gym, member);
    await seedHistory(member.id, gym.id, [day(-2), day(-1)]);
    const before = await prisma.gymMember.findUniqueOrThrow({ where: { id: memberId } });

    await prisma.gymSubscription.update({ where: { gymId: gym.id }, data: { trialEndsAt: new Date(Date.now() - 1000) } });
    const mark = await api('POST', `/gyms/${gym.id}/members/${memberId}/check-ins`, { token: owner.token });
    expect([mark.status, mark.json.code]).toEqual([403, 'GYM_READ_ONLY']);
    await app.get(SubscriptionLifecycleService).expireTrials(new Date());
    expect((await prisma.gymSubscription.findUniqueOrThrow({ where: { gymId: gym.id } })).status).toBe('READ_ONLY');

    expect(await prisma.gymMember.findUniqueOrThrow({ where: { id: memberId } })).toEqual(before);
    expect((await streakOf(member)).json).toMatchObject({ currentStreak: 2, totalCheckIns: 2 });
    expect((await scan(member, owner, gym.id)).json.streak).toMatchObject({ currentStreak: 3 });
  });
});

describe('reading', () => {
  it('shows attendance with names only, and my streak and check-ins', async () => {
    const owner = await adult('ao');
    const member = await adult('am');
    const gym = await createGym(owner.token, 'Reading');
    const memberId = await activate(owner, gym, member);
    expect((await streakOf(member)).json).toMatchObject({ status: 'NONE', currentStreak: 0, nextBadge: { code: 'STREAK_7', daysToGo: 7 } });
    await seedHistory(member.id, gym.id, [day(-1)]);
    await scan(member, owner, gym.id);

    const list = await api('GET', `/gyms/${gym.id}/check-ins`, { token: owner.token });
    expect(list.status).toBe(200);
    expect(list.json).toMatchObject({ date: today, nextCursor: null });
    expect(list.json.items).toEqual([
      expect.objectContaining({ memberId, userId: member.id, name: 'User am', source: 'QR', voided: false }),
    ]);
    expect(list.text).not.toMatch(/latitude|longitude|\+91/);
    for (const query of [`date=${day(1)}`, `date=${day(-91)}`, 'date=2026-02-30', 'limit=0', 'cursor=nope']) {
      const r = await api('GET', `/gyms/${gym.id}/check-ins?${query}`, { token: owner.token });
      expect([query, r.status, r.json.code]).toEqual([query, 400, 'VALIDATION_FAILED']);
    }
    expect((await api('GET', `/gyms/${gym.id}/check-ins`, { token: member.token })).json.code).toBe('GYM_FORBIDDEN');

    const mine = await streakOf(member);
    expect(mine.json).toMatchObject({ status: 'CHECKED_IN_TODAY', currentStreak: 2, totalCheckIns: 2, streakStartDate: day(-1) });
    const history = await api('GET', '/users/me/check-ins?limit=1', { token: member.token });
    expect(history.json.items).toEqual([expect.objectContaining({ gymId: gym.id, date: today, voided: false })]);
    const next = await api('GET', `/users/me/check-ins?limit=1&cursor=${history.json.nextCursor}`, { token: member.token });
    expect(next.json.items.map((i: Json) => i.date)).toEqual([day(-1)]);
  });
});

describe('privacy', () => {
  it('stores no coordinates and keeps check-in audit metadata to the agreed fields', async () => {
    const users = await prisma.user.findMany({ where: { phone: { in: phones } }, select: { id: true } });
    const ids = users.map((u) => u.id);
    const located = await prisma.checkIn.count({
      where: { userId: { in: ids }, OR: [{ latitude: { not: null } }, { longitude: { not: null } }] },
    });
    expect(located).toBe(0);
    const audits = await prisma.auditLog.findMany({ where: { actorId: { in: ids }, action: { startsWith: 'check_in.' } } });
    expect(audits.length).toBeGreaterThan(0);
    // Exactly the agreed fields for each action, nothing more.
    const agreed: Record<string, string[]> = {
      'check_in.manual': ['checkInDate'],
      'check_in.voided': ['checkInDate', 'source'],
    };
    for (const a of audits) {
      expect([a.action, Object.keys(a.metadata as Json).sort()]).toEqual([a.action, agreed[a.action]]);
    }
  });
});
