import { afterEach, describe, expect, it, vi } from 'vitest';
import { failure } from '../../test/support/failure.js';
import { makePlansDb } from '../../test/support/fake-plans-db.js';
import { GymAccessService } from '../gyms/gym-access.service.js';
import { MyPlansService } from './my-plans.service.js';
import { PlanSendingService } from './plan-sending.service.js';
import { StaffAccessService } from './staff-access.js';
import { TemplatesService } from './templates.service.js';

const WORKOUT = {
  title: 'Push day',
  description: 'Chest and shoulders',
  exercises: [
    { dayLabel: 'Day 1', exerciseName: 'Bench press', sets: 4, reps: '8-12', restSeconds: 90, notes: 'Slow down' },
    { dayLabel: 'Day 1', exerciseName: 'Shoulder press', sets: 3, reps: '10' },
  ],
};
const DIET = {
  title: 'Lean bulk',
  targetCalories: 2600,
  meals: [
    { mealName: 'Breakfast', timeOfDay: '07:30', description: 'Oats, milk, banana', calories: 600, proteinG: 25.5, carbsG: 90, fatG: 12 },
    { mealName: 'Lunch', description: 'Rice, dal, chicken' },
  ],
};

function setup() {
  const db = makePlansDb();
  const owner = db.seed.user({ name: 'Owner' });
  const gym = db.seed.gym({ name: 'Iron Gym', createdById: owner.id });
  const sub = db.seed.sub({ gymId: gym.id, status: 'TRIAL' });
  db.seed.member({ gymId: gym.id, userId: owner.id, role: 'OWNER', status: 'ACTIVE' });
  const coach = db.seed.user({ name: 'Coach Ravi' });
  const coachRow = db.seed.member({ gymId: gym.id, userId: coach.id, role: 'TRAINER', status: 'ACTIVE' });
  const coach2 = db.seed.user({ name: 'Coach Meena' });
  const coach2Row = db.seed.member({ gymId: gym.id, userId: coach2.id, role: 'TRAINER', status: 'ACTIVE' });
  const asha = db.seed.user({ name: 'Asha' });
  const ashaRow = db.seed.member({ gymId: gym.id, userId: asha.id, role: 'MEMBER', status: 'ACTIVE' });
  const bina = db.seed.user({ name: 'Bina' });
  const binaRow = db.seed.member({ gymId: gym.id, userId: bina.id, role: 'MEMBER', status: 'ACTIVE' });
  db.state.trainerLinks.push({ id: 'link-asha', gymId: gym.id, trainerId: coachRow.id, memberId: ashaRow.id, createdAt: new Date() });

  const access = new GymAccessService(db.prisma as never);
  const staff = new StaffAccessService(db.prisma as never, access);
  const templates = new TemplatesService(db.prisma as never, staff);
  const sending = new PlanSendingService(db.prisma as never, staff);
  const myPlans = new MyPlansService(db.prisma as never);
  const auditsOf = (action: string) => db.state.audits.filter((a) => a.action === action);
  const snapshot = () => JSON.stringify([db.state.workouts, db.state.exercises, db.state.diets, db.state.meals, db.state.assignments, db.state.audits]);

  return { db, owner, gym, sub, coach, coachRow, coach2, coach2Row, asha, ashaRow, bina, binaRow, templates, sending, myPlans, auditsOf, snapshot };
}

afterEach(() => vi.restoreAllMocks());

describe('templates (D3, D10)', () => {
  it('lets staff create, list, read, replace and delete; members and strangers cannot', async () => {
    const { db, owner, gym, coach, asha, templates } = setup();
    const w = await templates.create(coach.id, gym.id, 'WORKOUT', WORKOUT as never);
    expect(w).toMatchObject({
      kind: 'WORKOUT', title: 'Push day', itemCount: 2, createdBy: { userId: coach.id, name: 'Coach Ravi' },
      exercises: [
        { dayLabel: 'Day 1', exerciseName: 'Bench press', sets: 4, reps: '8-12', restSeconds: 90, notes: 'Slow down' },
        { dayLabel: 'Day 1', exerciseName: 'Shoulder press', sets: 3, reps: '10', restSeconds: null, notes: null },
      ],
    });
    expect(w).not.toHaveProperty('meals');
    const d = await templates.create(owner.id, gym.id, 'DIET', DIET as never);
    expect(d).toMatchObject({ kind: 'DIET', targetCalories: 2600, itemCount: 2, meals: [{ mealName: 'Breakfast', proteinG: 25.5 }, { mealName: 'Lunch', proteinG: null }] });
    expect(db.control.rawCalls.some((c) => c.includes('FROM "gyms"') && c.includes('FOR UPDATE'))).toBe(true);

    const list = await templates.list(coach.id, gym.id, 'WORKOUT', { limit: 50 } as never);
    expect(list.items.map((i) => [i.title, i.itemCount])).toEqual([['Push day', 2]]);
    expect(await templates.get(owner.id, gym.id, 'DIET', d.templateId)).toMatchObject({ title: 'Lean bulk' });

    expect(await failure(templates.list(asha.id, gym.id, 'WORKOUT', { limit: 50 } as never))).toEqual({ status: 403, code: 'GYM_FORBIDDEN' });
    expect(await failure(templates.create(db.seed.user().id, gym.id, 'WORKOUT', WORKOUT as never))).toEqual({ status: 404, code: 'GYM_NOT_FOUND' });
  });

  it('lets only the creator or the owner change or delete a template', async () => {
    const { owner, gym, coach, coach2, templates } = setup();
    const w = await templates.create(coach.id, gym.id, 'WORKOUT', WORKOUT as never);
    const replaced = { title: 'Push day v2', exercises: [{ exerciseName: 'Dips', sets: 3, reps: '12', dayLabel: 'Day 2' }] };
    expect(await failure(templates.replace(coach2.id, gym.id, 'WORKOUT', w.templateId, replaced as never))).toEqual({
      status: 403, code: 'TEMPLATE_NOT_EDITABLE',
    });
    expect(await failure(templates.remove(coach2.id, gym.id, 'WORKOUT', w.templateId))).toEqual({ status: 403, code: 'TEMPLATE_NOT_EDITABLE' });
    const byCreator = await templates.replace(coach.id, gym.id, 'WORKOUT', w.templateId, replaced as never);
    expect(byCreator).toMatchObject({ title: 'Push day v2', description: null, itemCount: 1, exercises: [{ exerciseName: 'Dips' }] });
    await templates.replace(owner.id, gym.id, 'WORKOUT', w.templateId, WORKOUT as never);
    await templates.remove(owner.id, gym.id, 'WORKOUT', w.templateId);
    expect(await failure(templates.get(coach.id, gym.id, 'WORKOUT', w.templateId))).toEqual({ status: 404, code: 'TEMPLATE_NOT_FOUND' });
  });

  it('stops at 200 templates of a kind per gym', async () => {
    const { db, owner, gym, templates } = setup();
    for (let i = 0; i < 200; i += 1) {
      db.state.workouts.push({ id: `w${i}`, gymId: gym.id, createdById: owner.id, title: `T${i}`, isTemplate: true, createdAt: new Date(), updatedAt: new Date() });
    }
    db.state.workouts.push({ id: 'copy', gymId: gym.id, createdById: owner.id, title: 'Sent copy', isTemplate: false, createdAt: new Date(), updatedAt: new Date() });
    expect(await failure(templates.create(owner.id, gym.id, 'WORKOUT', WORKOUT as never))).toEqual({ status: 409, code: 'TEMPLATE_LIMIT_REACHED' });
    await expect(templates.create(owner.id, gym.id, 'DIET', DIET as never)).resolves.toBeDefined(); // the other kind has its own limit
  });

  it('refuses writes in read-only and suspended gyms but still allows reads (D9)', async () => {
    const { gym, sub, coach, templates } = setup();
    const w = await templates.create(coach.id, gym.id, 'WORKOUT', WORKOUT as never);
    sub.status = 'READ_ONLY';
    expect(await failure(templates.create(coach.id, gym.id, 'WORKOUT', WORKOUT as never))).toEqual({ status: 403, code: 'GYM_READ_ONLY' });
    gym.status = 'SUSPENDED';
    expect(await failure(templates.remove(coach.id, gym.id, 'WORKOUT', w.templateId))).toEqual({ status: 403, code: 'GYM_SUSPENDED' });
    await expect(templates.get(coach.id, gym.id, 'WORKOUT', w.templateId)).resolves.toMatchObject({ title: 'Push day' });
  });
});

describe('sending (D4, D5, D6, D8)', () => {
  async function withTemplates(ctx: ReturnType<typeof setup>) {
    const w = await ctx.templates.create(ctx.coach2.id, ctx.gym.id, 'WORKOUT', WORKOUT as never); // written by another trainer
    const d = await ctx.templates.create(ctx.owner.id, ctx.gym.id, 'DIET', DIET as never);
    return { w, d };
  }

  it('clones the template into a fixed copy credited to its author, with exact audit metadata', async () => {
    const ctx = setup();
    const { db, gym, coach, coach2, ashaRow, sending, auditsOf } = ctx;
    const { w } = await withTemplates(ctx);
    const { assignments } = await sending.send(coach.id, gym.id, ashaRow.id, { workoutTemplateId: w.templateId, note: 'Start light', startDate: '2026-12-07' } as never, '1.2.3.4');

    expect(assignments).toEqual([
      expect.objectContaining({
        kind: 'WORKOUT', title: 'Push day', status: 'ACTIVE', note: 'Start light', startDate: '2026-12-07', endDate: null,
        viewedAt: null, assignedBy: { userId: coach.id, name: 'Coach Ravi' },
      }),
    ]);
    const copy = db.state.workouts.find((p) => p.id === assignments[0]!.planId)!;
    expect(copy).toMatchObject({ isTemplate: false, sourceTemplateId: w.templateId, createdById: coach2.id, title: 'Push day' });
    expect(db.state.exercises.filter((e) => e.planId === copy.id).map((e) => [e.sortOrder, e.exerciseName])).toEqual([
      [0, 'Bench press'], [1, 'Shoulder press'],
    ]);
    expect(auditsOf('plan.sent')).toEqual([
      expect.objectContaining({
        actorId: coach.id, entityType: 'plan_assignment', entityId: assignments[0]!.assignmentId,
        metadata: { kind: 'WORKOUT', templateId: w.templateId, planId: copy.id, memberId: ashaRow.id, replacedAssignmentId: null },
      }),
    ]);
    expect(db.control.rawCalls.some((c) => c.includes('FROM "gym_members"') && c.includes('FOR UPDATE'))).toBe(true);
  });

  it('keeps the copy unchanged when the template is edited or deleted later', async () => {
    const ctx = setup();
    const { gym, owner, coach, ashaRow, asha, sending, templates, myPlans } = ctx;
    const { w } = await withTemplates(ctx);
    const { assignments } = await sending.send(coach.id, gym.id, ashaRow.id, { workoutTemplateId: w.templateId } as never, undefined);
    await templates.replace(owner.id, gym.id, 'WORKOUT', w.templateId, { title: 'Changed', exercises: [{ exerciseName: 'X', sets: 1, reps: '1' }] } as never);
    await templates.remove(owner.id, gym.id, 'WORKOUT', w.templateId);
    const mine = await myPlans.get(asha.id, assignments[0]!.assignmentId);
    expect(mine.plan).toMatchObject({ title: 'Push day', exercises: [{ exerciseName: 'Bench press' }, { exerciseName: 'Shoulder press' }] });
  });

  it('creates one row per kind (D6) and archives only the previous plan of the same kind (D5)', async () => {
    const ctx = setup();
    const { gym, owner, ashaRow, sending, auditsOf } = ctx;
    const { w, d } = await withTemplates(ctx);
    const first = await sending.send(owner.id, gym.id, ashaRow.id, { workoutTemplateId: w.templateId, dietTemplateId: d.templateId } as never, undefined);
    expect(first.assignments.map((a) => a.kind)).toEqual(['WORKOUT', 'DIET']);

    const second = await sending.send(owner.id, gym.id, ashaRow.id, { workoutTemplateId: w.templateId } as never, undefined);
    const history = await sending.history(owner.id, gym.id, ashaRow.id, { limit: 50 } as never);
    expect(history.items.map((i) => [i.kind, i.status])).toEqual([['WORKOUT', 'ACTIVE'], ['DIET', 'ACTIVE'], ['WORKOUT', 'ARCHIVED']]);
    expect(auditsOf('plan.sent').at(-1)!.metadata).toMatchObject({ replacedAssignmentId: first.assignments[0]!.assignmentId });
    expect(second.assignments[0]!.status).toBe('ACTIVE');
    const onlyWorkout = await sending.history(owner.id, gym.id, ashaRow.id, { kind: 'WORKOUT', status: 'ACTIVE', limit: 50 } as never);
    expect(onlyWorkout.items).toHaveLength(1);
  });

  it('lets a trainer send only to assigned members; the owner to any active member (D4)', async () => {
    const ctx = setup();
    const { gym, owner, coach, binaRow, sending } = ctx;
    const { w } = await withTemplates(ctx);
    expect(await failure(sending.send(coach.id, gym.id, binaRow.id, { workoutTemplateId: w.templateId } as never, undefined))).toEqual({
      status: 403, code: 'MEMBER_NOT_ASSIGNED',
    });
    expect(await failure(sending.history(coach.id, gym.id, binaRow.id, { limit: 50 } as never))).toEqual({ status: 403, code: 'MEMBER_NOT_ASSIGNED' });
    await expect(sending.send(owner.id, gym.id, binaRow.id, { workoutTemplateId: w.templateId } as never, undefined)).resolves.toBeDefined();
  });

  it('refuses inactive or unknown members and unknown templates, writing nothing', async () => {
    const ctx = setup();
    const { db, gym, owner, binaRow, sending, snapshot } = ctx;
    const { w } = await withTemplates(ctx);
    const before = snapshot();
    binaRow.status = 'REMOVED';
    expect(await failure(sending.send(owner.id, gym.id, binaRow.id, { workoutTemplateId: w.templateId } as never, undefined))).toEqual({ status: 409, code: 'MEMBER_NOT_ACTIVE' });
    expect(await failure(sending.send(owner.id, gym.id, 'nope', { workoutTemplateId: w.templateId } as never, undefined))).toEqual({ status: 404, code: 'MEMBER_NOT_FOUND' });
    binaRow.status = 'ACTIVE';
    // The workout copy is made first, then the diet template is missing: everything rolls back.
    const missing = '22222222-2222-4222-8222-222222222222';
    expect(await failure(sending.send(owner.id, gym.id, binaRow.id, { workoutTemplateId: w.templateId, dietTemplateId: missing } as never, undefined))).toEqual({
      status: 404, code: 'TEMPLATE_NOT_FOUND',
    });
    expect(snapshot()).toBe(before);
    expect(db.state.workouts.filter((p) => !p.isTemplate)).toHaveLength(0);
  });

  it('checks the trainer assignment again under the lock', async () => {
    const ctx = setup();
    const { db, gym, coach, ashaRow, sending, snapshot } = ctx;
    const { w } = await withTemplates(ctx);
    const before = snapshot();
    const raw = db.models.$queryRaw;
    Object.assign(db.models, {
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        db.state.trainerLinks.splice(0); // unassigned while the send waited for the lock
        return raw(strings, ...values);
      },
    });
    expect(await failure(sending.send(coach.id, gym.id, ashaRow.id, { workoutTemplateId: w.templateId } as never, undefined))).toEqual({
      status: 403, code: 'MEMBER_NOT_ASSIGNED',
    });
    expect(snapshot()).toBe(before);
  });

  it('refuses to send in read-only gyms (D9)', async () => {
    const ctx = setup();
    const { gym, sub, owner, ashaRow, sending } = ctx;
    const { w } = await withTemplates(ctx);
    sub.status = 'READ_ONLY';
    expect(await failure(sending.send(owner.id, gym.id, ashaRow.id, { workoutTemplateId: w.templateId } as never, undefined))).toEqual({ status: 403, code: 'GYM_READ_ONLY' });
  });

  it('keeps plans sent by a trainer who is later removed (D8)', async () => {
    const ctx = setup();
    const { db, gym, coach, coachRow, asha, ashaRow, sending, myPlans } = ctx;
    const { w } = await withTemplates(ctx);
    await sending.send(coach.id, gym.id, ashaRow.id, { workoutTemplateId: w.templateId } as never, undefined);
    coachRow.status = 'REMOVED';
    db.state.trainerLinks.splice(0);
    expect((await myPlans.list(asha.id, { status: 'ACTIVE', limit: 50 } as never)).items).toEqual([
      expect.objectContaining({ assignedBy: { userId: coach.id, name: 'Coach Ravi' } }),
    ]);
    expect(await failure(sending.send(coach.id, gym.id, ashaRow.id, { workoutTemplateId: w.templateId } as never, undefined))).toEqual({ status: 404, code: 'GYM_NOT_FOUND' });
  });
});

describe('archiving (B4)', () => {
  it('lets the sender or the owner archive, once; other trainers cannot', async () => {
    const ctx = setup();
    const { gym, owner, coach, coach2, ashaRow, binaRow, sending, templates, auditsOf } = ctx;
    const w = await templates.create(coach.id, gym.id, 'WORKOUT', WORKOUT as never);
    const sent = (await sending.send(coach.id, gym.id, ashaRow.id, { workoutTemplateId: w.templateId } as never, undefined)).assignments[0]!;
    expect(await failure(sending.archive(coach2.id, gym.id, sent.assignmentId, undefined))).toEqual({ status: 403, code: 'GYM_FORBIDDEN' });
    expect(await sending.archive(coach.id, gym.id, sent.assignmentId, undefined)).toMatchObject({ status: 'ARCHIVED' });
    expect(auditsOf('plan.archived')[0]!.metadata).toEqual({ kind: 'WORKOUT', memberId: ashaRow.id });
    expect(await failure(sending.archive(owner.id, gym.id, sent.assignmentId, undefined))).toEqual({ status: 409, code: 'ASSIGNMENT_ALREADY_ARCHIVED' });
    expect(await failure(sending.archive(owner.id, gym.id, '33333333-3333-4333-8333-333333333333', undefined))).toEqual({ status: 404, code: 'ASSIGNMENT_NOT_FOUND' });
    const byOwner = (await sending.send(owner.id, gym.id, binaRow.id, { workoutTemplateId: w.templateId } as never, undefined)).assignments[0]!;
    await expect(sending.archive(owner.id, gym.id, byOwner.assignmentId, undefined)).resolves.toMatchObject({ status: 'ARCHIVED' });
  });
});

describe('my plans (B5, B6, D7)', () => {
  it('lists plans from every gym where the person is an active member, and hides gyms they left', async () => {
    const ctx = setup();
    const { db, gym, owner, asha, ashaRow, sending, templates, myPlans } = ctx;
    const w = await templates.create(owner.id, gym.id, 'WORKOUT', WORKOUT as never);
    await sending.send(owner.id, gym.id, ashaRow.id, { workoutTemplateId: w.templateId } as never, undefined);

    const gymB = db.seed.gym({ name: 'Gym B', code: 'GYMBBB' });
    db.seed.sub({ gymId: gymB.id });
    const ownerB = db.seed.user({ name: 'Owner B' });
    db.seed.member({ gymId: gymB.id, userId: ownerB.id, role: 'OWNER', status: 'ACTIVE' });
    const ashaB = db.seed.member({ gymId: gymB.id, userId: asha.id, role: 'MEMBER', status: 'ACTIVE' });
    const d = await templates.create(ownerB.id, gymB.id, 'DIET', DIET as never);
    await sending.send(ownerB.id, gymB.id, ashaB.id, { dietTemplateId: d.templateId } as never, undefined);

    const both = await myPlans.list(asha.id, { status: 'ACTIVE', limit: 50 } as never);
    expect(both.items.map((i) => [i.kind, i.gym.gymName])).toEqual([['DIET', 'Gym B'], ['WORKOUT', 'Iron Gym']]);
    const page1 = await myPlans.list(asha.id, { status: 'ACTIVE', limit: 1 } as never);
    const page2 = await myPlans.list(asha.id, { status: 'ACTIVE', limit: 1, cursor: page1.nextCursor } as never);
    expect([page1.items[0]!.kind, page2.items[0]!.kind, page2.nextCursor]).toEqual(['DIET', 'WORKOUT', null]);

    ashaB.status = 'REMOVED';
    const after = await myPlans.list(asha.id, { status: 'ACTIVE', limit: 50 } as never);
    expect(after.items.map((i) => i.gym.gymName)).toEqual(['Iron Gym']);
    const hidden = both.items.find((i) => i.gym.gymName === 'Gym B')!;
    expect(await failure(myPlans.get(asha.id, hidden.assignmentId))).toEqual({ status: 404, code: 'PLAN_NOT_FOUND' });
  });

  it('shows the full plan, sets viewedAt once, and still works in read-only and suspended gyms', async () => {
    const ctx = setup();
    const { gym, sub, owner, asha, ashaRow, bina, sending, templates, myPlans } = ctx;
    const d = await templates.create(owner.id, gym.id, 'DIET', DIET as never);
    const sent = (await sending.send(owner.id, gym.id, ashaRow.id, { dietTemplateId: d.templateId } as never, undefined)).assignments[0]!;
    sub.status = 'READ_ONLY';
    gym.status = 'SUSPENDED';
    const first = await myPlans.get(asha.id, sent.assignmentId);
    expect(first).toMatchObject({ kind: 'DIET', gym: { gymId: gym.id, gymName: 'Iron Gym' }, plan: { title: 'Lean bulk', targetCalories: 2600 } });
    expect(first.plan.meals).toHaveLength(2);
    expect(first.viewedAt).not.toBeNull();
    const second = await myPlans.get(asha.id, sent.assignmentId);
    expect(second.viewedAt).toBe(first.viewedAt);
    expect(await failure(myPlans.get(bina.id, sent.assignmentId))).toEqual({ status: 404, code: 'PLAN_NOT_FOUND' });
    expect(await failure(myPlans.get(asha.id, 'nope'))).toEqual({ status: 404, code: 'PLAN_NOT_FOUND' });
  });

  it('never exposes phone numbers', async () => {
    const ctx = setup();
    const { gym, owner, asha, ashaRow, sending, templates, myPlans } = ctx;
    const w = await templates.create(owner.id, gym.id, 'WORKOUT', WORKOUT as never);
    const sent = (await sending.send(owner.id, gym.id, ashaRow.id, { workoutTemplateId: w.templateId } as never, undefined)).assignments[0]!;
    const text = JSON.stringify([await myPlans.list(asha.id, { status: 'ACTIVE', limit: 50 } as never), await myPlans.get(asha.id, sent.assignmentId)]);
    expect(text).not.toMatch(/\+91|phone/);
  });
});
