import { randomBytes, randomInt } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { addDays } from '../src/common/date-only.js';
import { istDayStart } from '../src/common/ist-boundaries.js';
import { fromDateOnly, istDateString } from '../src/common/profile/age.js';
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
// Figures are built around the IST date at load time. A run that crosses IST midnight can fail; run it again.
const today = istDateString();
const day = (n: number) => addDays(today, n);
const month = today.slice(0, 7);
const monthStart = istDayStart(`${month}-01`);
const monthOfInstant = (d: Date) => istDateString(d).slice(0, 7);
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
      const gyms = await prisma.gym.findMany({ where: { createdById: { in: ids } }, select: { id: true } });
      // check_ins restrict deletion of their gym and user, so they go first. Everything else cascades with the gym.
      await prisma.checkIn.deleteMany({ where: { OR: [{ userId: { in: ids } }, { gymId: { in: gyms.map((g) => g.id) } }] } });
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


// A user who never signs in: enough for memberships, check-ins and fees.
let plainCounter = 0;
async function plainUser(label: string) {
  plainCounter += 1;
  return prisma.user.create({
    data: { phone: newPhone(), name: `Plain ${label}`, username: `e2e${tag}p${plainCounter}`, profileCompletedAt: new Date() },
  });
}

async function member(gymId: string, data: Json) {
  return prisma.gymMember.create({ data: { gymId, role: 'MEMBER', status: 'ACTIVE', ...data } as never });
}

// ------------------------------------------------------------------ tests

describe('every dashboard route needs a token', () => {
  it('answers 401 TOKEN_MISSING without one', async () => {
    for (const path of [`/gyms/${UNKNOWN_ID}/dashboard`, `/gyms/${UNKNOWN_ID}/dashboard/quiet-members`, `/gyms/${UNKNOWN_ID}/dashboard/trends`]) {
      const res = await api('GET', path);
      expect([path, res.status, res.json.code]).toEqual([path, 401, 'TOKEN_MISSING']);
    }
  });
});

describe('dashboard access', () => {
  it('is for the owner only, validates queries and keeps working in read-only and suspended gyms', async () => {
    const owner = await adult('ao');
    const gym = await createGym(owner.token, 'Dash access');
    const memberPerson = await adult('am');
    await activeMember(owner, gym, memberPerson);
    const trainer = await adult('at');
    await prisma.gymMember.create({ data: { gymId: gym.id, userId: trainer.id, role: 'TRAINER', status: 'ACTIVE', joinedAt: new Date() } });
    const stranger = await adult('as');
    const paths = [`/gyms/${gym.id}/dashboard`, `/gyms/${gym.id}/dashboard/quiet-members`, `/gyms/${gym.id}/dashboard/trends`];

    for (const path of paths) {
      expect((await api('GET', path, { token: owner.token })).status).toBe(200);
      for (const [who, token, status, code] of [
        ['trainer', trainer.token, 403, 'GYM_FORBIDDEN'],
        ['member', memberPerson.token, 403, 'GYM_FORBIDDEN'],
        ['stranger', stranger.token, 404, 'GYM_NOT_FOUND'],
      ] as const) {
        const res = await api('GET', path, { token });
        expect([path, who, res.status, res.json.code]).toEqual([path, who, status, code]);
      }
    }
    expect((await api('GET', '/gyms/not-a-uuid/dashboard', { token: owner.token })).json.code).toBe('GYM_NOT_FOUND');
    expect((await api('GET', `/gyms/${UNKNOWN_ID}/dashboard`, { token: owner.token })).json.code).toBe('GYM_NOT_FOUND');

    for (const query of ['days=10', 'days=abc', 'limit=0', 'limit=101', 'cursor=garbage!']) {
      const res = await api('GET', `/gyms/${gym.id}/dashboard/quiet-members?${query}`, { token: owner.token });
      expect([query, res.status, res.json.code]).toEqual([query, 400, 'VALIDATION_FAILED']);
    }
    for (const query of ['months=3', 'months=24']) {
      const res = await api('GET', `/gyms/${gym.id}/dashboard/trends?${query}`, { token: owner.token });
      expect([query, res.status, res.json.code]).toEqual([query, 400, 'VALIDATION_FAILED']);
    }
    for (const days of [7, 14, 30]) {
      const res = await api('GET', `/gyms/${gym.id}/dashboard/quiet-members?days=${days}`, { token: owner.token });
      expect([res.status, res.json.days]).toEqual([200, days]);
    }
    expect((await api('GET', `/gyms/${gym.id}/dashboard/trends?months=12`, { token: owner.token })).json.months).toHaveLength(12);

    const auditsBefore = await prisma.auditLog.count({ where: { gymId: gym.id } });
    await prisma.gymSubscription.update({ where: { gymId: gym.id }, data: { status: 'READ_ONLY' } });
    await prisma.gym.update({ where: { id: gym.id }, data: { status: 'SUSPENDED' } });
    for (const path of paths) expect((await api('GET', path, { token: owner.token })).status).toBe(200);
    expect(await prisma.auditLog.count({ where: { gymId: gym.id } })).toBe(auditsBefore); // reads are not audited
  });
});

describe('dashboard figures', () => {
  it('match hand-computed members, attendance, fees, team, quiet members and trends', async () => {
    const owner = await adult('fo');
    const gym = await createGym(owner.token, 'Dash figures');
    const g = gym.id as string;
    const now = new Date();

    const trainerUser = await plainUser('t');
    await prisma.gymMember.create({ data: { gymId: g, userId: trainerUser.id, role: 'TRAINER', status: 'ACTIVE', joinedAt: now } });
    await prisma.gymMember.create({ data: { gymId: g, userId: (await plainUser('t2')).id, role: 'TRAINER', status: 'REMOVED' } });

    const a = await plainUser('a');
    const mA = await member(g, { userId: a.id, joinedAt: monthStart }); // joined this month (first instant)
    const b = await plainUser('b');
    const mB = await member(g, { userId: b.id, joinedAt: new Date(monthStart.getTime() - 1000) }); // previous month
    const c = await plainUser('c');
    const mC = await member(g, { userId: c.id, joinedAt: istDayStart(day(-60)) });
    const mD = await member(g, { invitedName: 'Unlinked D', invitedPhone: newPhone() }); // ACTIVE, no account, no join date
    await member(g, { status: 'INVITED', invitedName: 'Invited E', invitedPhone: newPhone() });
    await member(g, { status: 'PENDING', userId: (await plainUser('f')).id });
    const mG = await member(g, { status: 'REMOVED', userId: (await plainUser('g')).id, joinedAt: istDayStart(day(-100)), removedAt: monthStart });
    const mH = await member(g, {
      status: 'REMOVED', userId: (await plainUser('h')).id, joinedAt: istDayStart(day(-100)), removedAt: new Date(monthStart.getTime() - 1),
    });

    const checkIn = (userId: string, n: number, voided = false) =>
      prisma.checkIn.create({
        data: { gymId: g, userId, checkInDate: fromDateOnly(day(n)), source: 'MANUAL', ...(voided ? { voidedAt: now, voidReason: 'test' } : {}) },
      });
    await checkIn(a.id, 0);
    await checkIn(trainerUser.id, 0);
    await checkIn(c.id, 0, true); // voided: not counted
    await checkIn(a.id, -1);
    await checkIn(c.id, -6);
    await checkIn(b.id, -7);
    await checkIn(a.id, -29);
    await checkIn(a.id, -30); // outside the 30 days

    const fee = (memberId: string, due: number, amount: string, amountPaid: string, status: string) =>
      prisma.memberFee.create({
        data: {
          gymId: g, gymMemberId: memberId, periodStart: fromDateOnly(day(due)), periodEnd: fromDateOnly(day(due + 29)),
          dueDate: fromDateOnly(day(due)), amount, amountPaid, status: status as never,
        },
      });
    await fee(mB.id, -1, '1000.00', '0.00', 'PENDING'); // overdue 1000
    await fee(mC.id, -10, '1500.00', '500.50', 'PARTIAL'); // overdue 999.50
    await fee(mA.id, -5, '500.00', '600.00', 'OVERDUE'); // overpaid: max(0, ...) = 0, not counted
    await fee(mC.id, -3, '800.00', '0.00', 'WAIVED');
    await fee(mG.id, -20, '700.00', '0.00', 'OVERDUE'); // a member who left: still counted
    const dueToday = await fee(mA.id, 0, '800.00', '0.00', 'PENDING'); // due within 7 days: 800
    await fee(mC.id, 6, '1200.00', '200.25', 'PARTIAL'); // due within 7 days: 999.75
    await fee(mA.id, 7, '650.00', '0.00', 'PENDING'); // outside the 7 days

    let receipt = 0;
    const pay = (paidAt: Date, amount: string) =>
      prisma.feePayment.create({
        data: {
          gymId: g, memberFeeId: dueToday.id, gymMemberId: mA.id, amount, method: 'CASH', paidAt,
          receiptNo: `E2E-${tag}-${++receipt}`, recordedById: owner.id,
        },
      });
    await pay(monthStart, '1000.00');
    await pay(now, '-200.00'); // a reversal
    await pay(new Date(monthStart.getTime() - 1), '450.00'); // previous month

    const plan = await prisma.workoutPlan.create({ data: { gymId: g, createdById: owner.id, title: 'Plan' } });
    for (const [memberId, status] of [[mA.id, 'ACTIVE'], [mB.id, 'ACTIVE'], [mC.id, 'ARCHIVED']] as const) {
      await prisma.planAssignment.create({ data: { gymId: g, memberId, assignedById: owner.id, workoutPlanId: plan.id, status } });
    }
    const sub = await prisma.gymSubscription.findUniqueOrThrow({ where: { gymId: g } });

    const snap = await api('GET', `/gyms/${g}/dashboard`, { token: owner.token });
    expect(snap.status).toBe(200);
    expect(snap.json).toEqual({
      gymId: g,
      date: today,
      month,
      members: { active: 4, invited: 1, pendingRequests: 1, joinedThisMonth: 1, leftThisMonth: 1 },
      attendance: {
        today: 2,
        last7Days: [-6, -5, -4, -3, -2, -1, 0].map((n) => ({ date: day(n), count: n === 0 ? 2 : n === -1 || n === -6 ? 1 : 0 })),
        dailyAverage30: 0.2, // 6 valid check-ins in the last 30 days
      },
      quietMembers: { days: 7, count: 2 },
      fees: {
        collectedThisMonth: 800,
        overdue: { count: 3, outstanding: 2699.5 },
        dueNext7Days: { count: 2, amount: 1799.75 },
      },
      team: { activeTrainers: 1, activePlans: 2 },
      subscription: {
        status: sub.status,
        trialEndsAt: sub.trialEndsAt.toISOString(),
        currentPeriodEnd: sub.currentPeriodEnd?.toISOString() ?? null,
        graceEndsAt: sub.graceEndsAt?.toISOString() ?? null,
      },
    });

    const quiet = await api('GET', `/gyms/${g}/dashboard/quiet-members`, { token: owner.token });
    expect(quiet.json).toEqual({
      days: 7,
      nextCursor: null,
      items: [
        { memberId: mD.id, userId: null, name: 'Unlinked D', username: null, avatarUrl: null, phone: mD.invitedPhone, lastCheckInDate: null, joinedOn: null, daysSince: null },
        {
          memberId: mB.id, userId: b.id, name: 'Plain b', username: b.username, avatarUrl: null, phone: b.phone,
          lastCheckInDate: day(-7), joinedOn: istDateString(mB.joinedAt!), daysSince: 7,
        },
      ],
    });
    const firstPage = await api('GET', `/gyms/${g}/dashboard/quiet-members?limit=1`, { token: owner.token });
    expect(firstPage.json.items.map((i: Json) => i.memberId)).toEqual([mD.id]);
    const secondPage = await api('GET', `/gyms/${g}/dashboard/quiet-members?limit=1&cursor=${firstPage.json.nextCursor}`, { token: owner.token });
    expect([secondPage.json.items.map((i: Json) => i.memberId), secondPage.json.nextCursor]).toEqual([[mB.id], null]);
    // At 14 days only the never-dated member is quiet.
    expect((await api('GET', `/gyms/${g}/dashboard/quiet-members?days=14`, { token: owner.token })).json.items.map((i: Json) => i.memberId)).toEqual([mD.id]);

    // Trends: work out the expected months from the rows created above.
    const trends = await api('GET', `/gyms/${g}/dashboard/trends?months=6`, { token: owner.token });
    expect(trends.status).toBe(200);
    const months: string[] = trends.json.months.map((m: Json) => m.month);
    expect(months).toHaveLength(6);
    expect(months[5]).toBe(month);
    const expected = new Map(months.map((m) => [m, { month: m, joined: 0, left: 0, collectedPaise: 0 }]));
    for (const m of [mA, mB, mC, mG, mH]) {
      const row = expected.get(monthOfInstant(m.joinedAt!));
      if (row) row.joined += 1;
    }
    for (const m of [mG, mH]) expected.get(monthOfInstant(m.removedAt!))!.left += 1;
    for (const [paidAt, paise] of [[monthStart, 100_000], [now, -20_000], [new Date(monthStart.getTime() - 1), 45_000]] as const) {
      expected.get(monthOfInstant(paidAt))!.collectedPaise += paise;
    }
    expect(trends.json.months).toEqual(
      [...expected.values()].map((r) => ({ month: r.month, joined: r.joined, left: r.left, collected: r.collectedPaise / 100 })),
    );
    expect(trends.json.months[5]).toEqual({ month, joined: 1, left: 1, collected: 800 });
    expect(trends.json.months[4]).toMatchObject({ joined: 1, left: 1, collected: 450 });
    const year = await api('GET', `/gyms/${g}/dashboard/trends?months=12`, { token: owner.token });
    expect([year.json.months.length, year.json.months[11].month]).toEqual([12, month]);
  });
});
