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

const WORKOUT = {
  title: 'Push day',
  description: 'Chest and shoulders\nKeep form strict',
  exercises: [
    { dayLabel: 'Day 1', exerciseName: 'Bench press', sets: 4, reps: '8-12', restSeconds: 90 },
    { exerciseName: 'Shoulder press', sets: 3, reps: '10', notes: 'Light weight' },
  ],
};
const DIET = {
  title: 'Lean bulk',
  targetCalories: 2600,
  meals: [
    { mealName: 'Breakfast', timeOfDay: '07:30', description: 'Oats, milk, banana', calories: 600, proteinG: 25.5 },
    { mealName: 'Lunch', description: 'Rice, dal, paneer' },
  ],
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
      const users = await prisma.user.findMany({ where: { phone: { in: phones } }, select: { id: true } });
      const ids = users.map((u) => u.id);
      // Plans, items, assignments, memberships and trainer links all cascade with the gym.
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

async function activeTrainer(owner: Person, gym: Json, label: string): Promise<{ person: Person; trainerId: string }> {
  const phone = newPhone();
  const invited = await api('POST', `/gyms/${gym.id}/trainers`, { token: owner.token, body: { name: `Coach ${label}`, phone } });
  expect(invited.status).toBe(201);
  const person = await adult(label, phone);
  expect((await api('POST', `/gyms/${gym.id}/trainer-invitation/accept`, { token: person.token })).status).toBe(200);
  return { person, trainerId: invited.json.trainerId };
}

const templateOf = (kind: 'workout' | 'diet') => (kind === 'workout' ? WORKOUT : DIET);
async function createTemplate(token: string, gymId: string, kind: 'workout' | 'diet', body: Json = templateOf(kind)) {
  const res = await api('POST', `/gyms/${gymId}/${kind}-templates`, { token, body });
  expect(res.status).toBe(201);
  return res.json;
}
const send = (token: string, gymId: string, memberId: string, body: Json) =>
  api('POST', `/gyms/${gymId}/members/${memberId}/plans`, { token, body });

// A gym with an owner, two trainers, two active members, and member A assigned to trainer 1.
async function world(label: string) {
  const owner = await adult(`${label}o`);
  const gym = await createGym(owner.token, `Plans ${label}`);
  const t1 = await activeTrainer(owner, gym, `${label}t`);
  const t2 = await activeTrainer(owner, gym, `${label}u`);
  const a = await adult(`${label}a`);
  const aId = await activeMember(owner, gym, a);
  const b = await adult(`${label}b`);
  const bId = await activeMember(owner, gym, b);
  expect((await api('PUT', `/gyms/${gym.id}/trainers/${t1.trainerId}/members/${aId}`, { token: owner.token })).status).toBe(201);
  return { owner, gym, t1, t2, a, aId, b, bId };
}

// ------------------------------------------------------------------ tests

describe('every plan route needs a token', () => {
  it('answers 401 TOKEN_MISSING without one', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const routes: Array<[string, string]> = [
      ['POST', `/gyms/${id}/workout-templates`], ['GET', `/gyms/${id}/workout-templates`], ['GET', `/gyms/${id}/workout-templates/${id}`],
      ['PUT', `/gyms/${id}/workout-templates/${id}`], ['DELETE', `/gyms/${id}/workout-templates/${id}`],
      ['POST', `/gyms/${id}/diet-templates`], ['GET', `/gyms/${id}/diet-templates`], ['GET', `/gyms/${id}/diet-templates/${id}`],
      ['PUT', `/gyms/${id}/diet-templates/${id}`], ['DELETE', `/gyms/${id}/diet-templates/${id}`],
      ['POST', `/gyms/${id}/members/${id}/plans`], ['GET', `/gyms/${id}/members/${id}/plans`],
      ['POST', `/gyms/${id}/plan-assignments/${id}/archive`], ['GET', '/users/me/plans'], ['GET', `/users/me/plans/${id}`],
    ];
    for (const [method, path] of routes) {
      const res = await api(method, path, { body: method === 'GET' || method === 'DELETE' ? undefined : {} });
      expect([method, path, res.status, res.json.code]).toEqual([method, path, 401, 'TOKEN_MISSING']);
    }
  });
});

describe('templates', () => {
  it('lets staff manage templates; only the creator or the owner edits; members and strangers are refused', async () => {
    const { owner, gym, t1, t2, a } = await world('tm');
    const w = await createTemplate(t1.person.token, gym.id, 'workout');
    expect(w).toMatchObject({ kind: 'WORKOUT', title: 'Push day', itemCount: 2, createdBy: { userId: t1.person.id } });
    expect(w.exercises[1]).toEqual({ dayLabel: 'Day 1', exerciseName: 'Shoulder press', sets: 3, reps: '10', restSeconds: null, notes: 'Light weight' });
    const d = await createTemplate(owner.token, gym.id, 'diet');
    expect(d).toMatchObject({ kind: 'DIET', targetCalories: 2600, meals: [{ mealName: 'Breakfast', proteinG: 25.5 }, { mealName: 'Lunch' }] });

    const list = await api('GET', `/gyms/${gym.id}/workout-templates`, { token: t2.person.token });
    expect(list.json.items.map((i: Json) => i.templateId)).toEqual([w.templateId]);
    expect((await api('GET', `/gyms/${gym.id}/diet-templates/${d.templateId}`, { token: t1.person.token })).json.title).toBe('Lean bulk');

    const changed = { title: 'Push day v2', exercises: [{ exerciseName: 'Dips', sets: 3, reps: '12' }] };
    const byOther = await api('PUT', `/gyms/${gym.id}/workout-templates/${w.templateId}`, { token: t2.person.token, body: changed });
    expect([byOther.status, byOther.json.code]).toEqual([403, 'TEMPLATE_NOT_EDITABLE']);
    const byCreator = await api('PUT', `/gyms/${gym.id}/workout-templates/${w.templateId}`, { token: t1.person.token, body: changed });
    expect([byCreator.status, byCreator.json.itemCount, byCreator.json.description]).toEqual([200, 1, null]);
    const byOwner = await api('PUT', `/gyms/${gym.id}/workout-templates/${w.templateId}`, { token: owner.token, body: WORKOUT });
    expect(byOwner.status).toBe(200);

    expect((await api('GET', `/gyms/${gym.id}/workout-templates`, { token: a.token })).json.code).toBe('GYM_FORBIDDEN');
    const stranger = await adult('tms');
    expect((await api('GET', `/gyms/${gym.id}/workout-templates`, { token: stranger.token })).json.code).toBe('GYM_NOT_FOUND');
    const invalid = await api('POST', `/gyms/${gym.id}/workout-templates`, { token: owner.token, body: { title: 'ab', exercises: [] } });
    expect([invalid.status, invalid.json.code]).toEqual([400, 'VALIDATION_FAILED']);

    const delByOther = await api('DELETE', `/gyms/${gym.id}/diet-templates/${d.templateId}`, { token: t1.person.token });
    expect(delByOther.json.code).toBe('TEMPLATE_NOT_EDITABLE');
    expect((await api('DELETE', `/gyms/${gym.id}/diet-templates/${d.templateId}`, { token: owner.token })).status).toBe(204);
    expect((await api('GET', `/gyms/${gym.id}/diet-templates/${d.templateId}`, { token: owner.token })).json.code).toBe('TEMPLATE_NOT_FOUND');
  });

  it('stops at 200 templates of a kind per gym', async () => {
    const owner = await adult('lim');
    const gym = await createGym(owner.token, 'Limit');
    await prisma.workoutPlan.createMany({
      data: Array.from({ length: 200 }, (_, i) => ({ gymId: gym.id, createdById: owner.id, title: `Seed ${i}`, isTemplate: true })),
    });
    const over = await api('POST', `/gyms/${gym.id}/workout-templates`, { token: owner.token, body: WORKOUT });
    expect([over.status, over.json.code]).toEqual([409, 'TEMPLATE_LIMIT_REACHED']);
    expect((await api('POST', `/gyms/${gym.id}/diet-templates`, { token: owner.token, body: DIET })).status).toBe(201);
  });
});

describe('sending, history and archiving', () => {
  it('sends to assigned members only (trainer) or anyone (owner), clones, and archives the previous plan of a kind', async () => {
    const { owner, gym, t1, t2, aId, bId } = await world('sd');
    const w = await createTemplate(t2.person.token, gym.id, 'workout');
    const d = await createTemplate(owner.token, gym.id, 'diet');

    const first = await send(t1.person.token, gym.id, aId, { workoutTemplateId: w.templateId, dietTemplateId: d.templateId, note: 'Week 1', startDate: today });
    expect(first.status).toBe(201);
    expect(first.json.assignments.map((x: Json) => [x.kind, x.status, x.note, x.startDate])).toEqual([
      ['WORKOUT', 'ACTIVE', 'Week 1', today], ['DIET', 'ACTIVE', 'Week 1', today],
    ]);
    const copy = await prisma.workoutPlan.findUniqueOrThrow({ where: { id: first.json.assignments[0].planId } });
    expect([copy.isTemplate, copy.sourceTemplateId, copy.createdById]).toEqual([false, w.templateId, t2.person.id]);

    const notified = await prisma.notification.findMany({ where: { gymId: gym.id, type: 'NEW_PLAN' } });
    expect(notified).toHaveLength(1); // one alert for both plans
    expect(notified[0]).toMatchObject({ body: 'Your workout and diet plans are ready.', data: { gymId: gym.id, memberId: aId } });

    const unassigned = await send(t1.person.token, gym.id, bId, { workoutTemplateId: w.templateId });
    expect([unassigned.status, unassigned.json.code]).toEqual([403, 'MEMBER_NOT_ASSIGNED']);
    expect((await send(owner.token, gym.id, bId, { workoutTemplateId: w.templateId })).status).toBe(201);

    const second = await send(t1.person.token, gym.id, aId, { workoutTemplateId: w.templateId });
    const history = await api('GET', `/gyms/${gym.id}/members/${aId}/plans`, { token: t1.person.token });
    const rows = history.json.items.map((x: Json) => `${x.kind}:${x.status}`);
    expect(rows[0]).toBe('WORKOUT:ACTIVE'); // the newest
    // The first send wrote both rows in one transaction, so they share sentAt: compare them without order.
    expect(rows.slice(1).sort()).toEqual(['DIET:ACTIVE', 'WORKOUT:ARCHIVED']);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: second.json.assignments[0].assignmentId, action: 'plan.sent' } });
    expect(audit.metadata).toEqual({
      kind: 'WORKOUT', templateId: w.templateId, planId: second.json.assignments[0].planId, memberId: aId,
      replacedAssignmentId: first.json.assignments[0].assignmentId,
    });

    // The copy is fixed: changing and deleting the template does not touch it.
    await api('PUT', `/gyms/${gym.id}/workout-templates/${w.templateId}`, { token: owner.token, body: { title: 'Changed', exercises: [{ exerciseName: 'X', sets: 1, reps: '1' }] } });
    await api('DELETE', `/gyms/${gym.id}/workout-templates/${w.templateId}`, { token: owner.token });
    expect(await prisma.workoutPlanExercise.count({ where: { planId: copy.id } })).toBe(2);

    const missing = await send(owner.token, gym.id, aId, { dietTemplateId: UNKNOWN_ID });
    expect([missing.status, missing.json.code]).toEqual([404, 'TEMPLATE_NOT_FOUND']);
    const noTemplate = await send(owner.token, gym.id, aId, {});
    expect([noTemplate.status, noTemplate.json.code]).toEqual([400, 'VALIDATION_FAILED']);
  });

  it('leaves exactly one ACTIVE plan of a kind after two simultaneous sends', async () => {
    const { owner, gym, aId } = await world('cc');
    const w = await createTemplate(owner.token, gym.id, 'workout');
    const results = await Promise.all([1, 2, 3].map(() => send(owner.token, gym.id, aId, { workoutTemplateId: w.templateId })));
    expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
    const active = await prisma.planAssignment.count({ where: { memberId: aId, status: 'ACTIVE', workoutPlanId: { not: null } } });
    expect(active).toBe(1);
    expect(await prisma.planAssignment.count({ where: { memberId: aId, status: 'ARCHIVED' } })).toBe(2);
  });

  it('archives by the sender or the owner only, once', async () => {
    const { owner, gym, t1, t2, aId } = await world('ar');
    const w = await createTemplate(owner.token, gym.id, 'workout');
    const sent = (await send(t1.person.token, gym.id, aId, { workoutTemplateId: w.templateId })).json.assignments[0];
    const byOther = await api('POST', `/gyms/${gym.id}/plan-assignments/${sent.assignmentId}/archive`, { token: t2.person.token });
    expect([byOther.status, byOther.json.code]).toEqual([403, 'GYM_FORBIDDEN']);
    const bySender = await api('POST', `/gyms/${gym.id}/plan-assignments/${sent.assignmentId}/archive`, { token: t1.person.token });
    expect([bySender.status, bySender.json.status]).toEqual([200, 'ARCHIVED']);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: sent.assignmentId, action: 'plan.archived' } });
    expect(audit.metadata).toEqual({ kind: 'WORKOUT', memberId: aId });
    const twice = await api('POST', `/gyms/${gym.id}/plan-assignments/${sent.assignmentId}/archive`, { token: owner.token });
    expect([twice.status, twice.json.code]).toEqual([409, 'ASSIGNMENT_ALREADY_ARCHIVED']);
  });

  it('blocks staff writes in read-only and suspended gyms but keeps reads (D9)', async () => {
    const { owner, gym, aId, a } = await world('ro');
    const w = await createTemplate(owner.token, gym.id, 'workout');
    const sent = (await send(owner.token, gym.id, aId, { workoutTemplateId: w.templateId })).json.assignments[0];
    await prisma.gymSubscription.update({ where: { gymId: gym.id }, data: { status: 'READ_ONLY' } });
    try {
      expect((await send(owner.token, gym.id, aId, { workoutTemplateId: w.templateId })).json.code).toBe('GYM_READ_ONLY');
      expect((await api('POST', `/gyms/${gym.id}/diet-templates`, { token: owner.token, body: DIET })).json.code).toBe('GYM_READ_ONLY');
      expect((await api('GET', `/gyms/${gym.id}/members/${aId}/plans`, { token: owner.token })).status).toBe(200);
      expect((await api('GET', `/users/me/plans/${sent.assignmentId}`, { token: a.token })).status).toBe(200);
    } finally {
      await prisma.gymSubscription.update({ where: { gymId: gym.id }, data: { status: 'TRIAL' } });
    }
    await prisma.gym.update({ where: { id: gym.id }, data: { status: 'SUSPENDED' } });
    try {
      const archive = await api('POST', `/gyms/${gym.id}/plan-assignments/${sent.assignmentId}/archive`, { token: owner.token });
      expect(archive.json.code).toBe('GYM_SUSPENDED');
      expect((await api('GET', '/users/me/plans', { token: a.token })).json.items).toHaveLength(1);
    } finally {
      await prisma.gym.update({ where: { id: gym.id }, data: { status: 'ACTIVE' } });
    }
  });
});

describe('my plans', () => {
  it('lists across gyms, opens a plan once-viewed, and hides a gym the member left (D7)', async () => {
    const { owner, gym, a, aId } = await world('mp');
    const w = await createTemplate(owner.token, gym.id, 'workout');
    const sentA = (await send(owner.token, gym.id, aId, { workoutTemplateId: w.templateId })).json.assignments[0];

    const owner2 = await adult('mpo2');
    const gym2 = await createGym(owner2.token, 'Second');
    const a2 = await activeMember(owner2, gym2, a);
    const d = await createTemplate(owner2.token, gym2.id, 'diet');
    const sentB = (await send(owner2.token, gym2.id, a2, { dietTemplateId: d.templateId })).json.assignments[0];

    const list = await api('GET', '/users/me/plans', { token: a.token });
    expect(list.json.items.map((i: Json) => [i.kind, i.gym.gymId])).toEqual([['DIET', gym2.id], ['WORKOUT', gym.id]]);
    expect(list.text).not.toMatch(/\+91|"phone/);

    const opened = await api('GET', `/users/me/plans/${sentA.assignmentId}`, { token: a.token });
    expect(opened.json).toMatchObject({ kind: 'WORKOUT', plan: { title: 'Push day', exercises: [{ exerciseName: 'Bench press' }, { exerciseName: 'Shoulder press' }] } });
    expect(opened.json.viewedAt).not.toBeNull();
    const reopened = await api('GET', `/users/me/plans/${sentA.assignmentId}`, { token: a.token });
    expect(reopened.json.viewedAt).toBe(opened.json.viewedAt);

    expect((await api('DELETE', `/gyms/${gym2.id}/members/${a2}`, { token: owner2.token })).status).toBe(204);
    const after = await api('GET', '/users/me/plans', { token: a.token });
    expect(after.json.items.map((i: Json) => i.gym.gymId)).toEqual([gym.id]);
    const hidden = await api('GET', `/users/me/plans/${sentB.assignmentId}`, { token: a.token });
    expect([hidden.status, hidden.json.code]).toEqual([404, 'PLAN_NOT_FOUND']);
    expect(await prisma.planAssignment.count({ where: { id: sentB.assignmentId } })).toBe(1); // history is kept
  });

  it('keeps plans sent by a trainer who is later removed (D8)', async () => {
    const { owner, gym, t1, a, aId } = await world('rm');
    const w = await createTemplate(t1.person.token, gym.id, 'workout');
    await send(t1.person.token, gym.id, aId, { workoutTemplateId: w.templateId });
    expect((await api('DELETE', `/gyms/${gym.id}/trainers/${t1.trainerId}`, { token: owner.token })).status).toBe(204);
    const mine = await api('GET', '/users/me/plans', { token: a.token });
    expect(mine.json.items).toEqual([expect.objectContaining({ assignedBy: { userId: t1.person.id, name: 'User rmt' } })]);
    expect((await api('GET', `/gyms/${gym.id}/workout-templates/${w.templateId}`, { token: owner.token })).json.createdBy.userId).toBe(t1.person.id);
  });
});

describe('audit privacy', () => {
  it('keeps plan audit metadata to the agreed fields', async () => {
    const users = await prisma.user.findMany({ where: { phone: { in: phones } }, select: { id: true } });
    const audits = await prisma.auditLog.findMany({ where: { actorId: { in: users.map((u) => u.id) }, action: { startsWith: 'plan.' } } });
    const agreed: Record<string, string[]> = {
      'plan.sent': ['kind', 'memberId', 'planId', 'replacedAssignmentId', 'templateId'],
      'plan.archived': ['kind', 'memberId'],
    };
    expect(audits.length).toBeGreaterThan(5);
    for (const a of audits) expect([a.action, Object.keys(a.metadata as Json).sort()]).toEqual([a.action, agreed[a.action]]);
  });
});
