import { randomUUID } from 'node:crypto';
import { FakeUniqueError, makeGymDb } from './fake-gym-db.js';
import type { Row } from './fake-gym-db.js';

export { FakeUniqueError };

const num = (v: unknown): number => (v instanceof Date ? v.getTime() : Number(v));

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (cond === undefined) return true;
    const actual = row[key];
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as Row;
      if ('in' in c) return (c.in as unknown[]).includes(actual);
      if ('not' in c) return actual !== c.not;
      let ok = true;
      if ('gte' in c) ok = ok && num(actual) >= num(c.gte);
      if ('gt' in c) ok = ok && num(actual) > num(c.gt);
      if ('lte' in c) ok = ok && num(actual) <= num(c.lte);
      if ('lt' in c) ok = ok && num(actual) < num(c.lt);
      return ok;
    }
    if (cond instanceof Date) return actual instanceof Date && actual.getTime() === cond.getTime();
    return actual === cond;
  });
}

function sortRows(rows: Row[], orderBy: Row | Row[] | undefined): Row[] {
  if (!orderBy) return rows;
  const specs = (Array.isArray(orderBy) ? orderBy : [orderBy]).flatMap((o) => Object.entries(o));
  return [...rows].sort((x, y) => {
    for (const [key, dir] of specs) {
      const a = x[key] instanceof Date ? x[key].getTime() : x[key];
      const b = y[key] instanceof Date ? y[key].getTime() : y[key];
      if (a !== b) return (a < b ? -1 : 1) * (dir === 'desc' ? -1 : 1);
    }
    return 0;
  });
}

function page(rows: Row[], { take, cursor, skip }: Row): Row[] {
  let out = rows;
  if (cursor) {
    const i = out.findIndex((r) => r.id === cursor.id);
    out = i >= 0 ? out.slice(i + (skip ?? 0)) : [];
  }
  return take === undefined ? out : out.slice(0, take);
}

// The gym fake plus trainer assignments, workout and diet plans with their items, and plan assignments.
// Transactions roll back every table in place when the callback throws, like a real database.
export function makePlansDb() {
  const gym = makeGymDb();
  const state = {
    ...gym.state,
    trainerLinks: [] as Row[],
    workouts: [] as Row[],
    exercises: [] as Row[],
    diets: [] as Row[],
    meals: [] as Row[],
    assignments: [] as Row[],
  };
  const control = { rawCalls: [] as string[], tick: 0 };
  // Strictly increasing timestamps, so "newest first" is well defined in tests.
  const now = () => new Date(Date.now() + ++control.tick);

  const userOf = (id: string) => state.users.find((u) => u.id === id) ?? null;
  const memberRel = (m: Row): Row => {
    const g = state.gyms.find((x) => x.id === m.gymId);
    return { ...m, gym: g ? { ...g, subscription: state.subs.find((s) => s.gymId === g.id) ?? null } : null, user: userOf(m.userId) };
  };
  const workoutRel = (p: Row): Row => {
    const items = sortRows(state.exercises.filter((e) => e.planId === p.id), { sortOrder: 'asc' });
    return { ...p, createdBy: userOf(p.createdById), exercises: items, _count: { exercises: items.length } };
  };
  const dietRel = (p: Row): Row => {
    const items = sortRows(state.meals.filter((e) => e.planId === p.id), { sortOrder: 'asc' });
    return { ...p, createdBy: userOf(p.createdById), meals: items, _count: { meals: items.length } };
  };
  const assignmentRel = (a: Row): Row => ({
    ...a,
    workoutPlan: a.workoutPlanId ? state.workouts.find((p) => p.id === a.workoutPlanId) ?? null : null,
    dietPlan: a.dietPlanId ? state.diets.find((p) => p.id === a.dietPlanId) ?? null : null,
    assignedBy: userOf(a.assignedById),
  });

  const planModel = (plans: Row[], items: Row[], itemKey: 'exercises' | 'meals', rel: (p: Row) => Row) => ({
    count: async ({ where }: Row) => plans.filter((p) => matches(p, where)).length,
    findFirst: async ({ where }: Row) => {
      const p = plans.find((x) => matches(x, where));
      return p ? rel(p) : null;
    },
    findUnique: async ({ where }: Row) => {
      const p = plans.find((x) => x.id === where.id);
      return p ? rel(p) : null;
    },
    findMany: async (args: Row) => page(sortRows(plans.filter((p) => matches(p, args.where)), args.orderBy), args).map(rel),
    create: async ({ data }: Row) => {
      const { [itemKey]: nested, ...fields } = data;
      const t = now();
      const row: Row = { id: randomUUID(), description: null, sourceTemplateId: null, createdAt: t, updatedAt: t, ...fields };
      plans.push(row);
      for (const item of nested?.create ?? []) items.push({ id: randomUUID(), planId: row.id, ...item });
      return rel(row);
    },
    update: async ({ where, data }: Row) => {
      const row = plans.find((p) => p.id === where.id);
      if (!row) throw new Error('Record to update not found');
      const { [itemKey]: nested, ...fields } = data;
      Object.assign(row, fields, { updatedAt: now() });
      if (nested?.deleteMany) {
        const keep = items.filter((i) => i.planId !== row.id);
        items.splice(0, items.length, ...keep);
      }
      for (const item of nested?.create ?? []) items.push({ id: randomUUID(), planId: row.id, ...item });
      return rel(row);
    },
    delete: async ({ where }: Row) => {
      const i = plans.findIndex((p) => p.id === where.id);
      if (i < 0) throw new Error('Record to delete does not exist');
      const [row] = plans.splice(i, 1);
      const keep = items.filter((x) => x.planId !== row!.id);
      items.splice(0, items.length, ...keep);
      for (const a of state.assignments) {
        if (a.workoutPlanId === row!.id) a.workoutPlanId = null; // onDelete: SetNull
        if (a.dietPlanId === row!.id) a.dietPlanId = null;
      }
      return row;
    },
  });

  const models = {
    ...gym.models,
    gymMember: {
      ...gym.models.gymMember,
      create: async (args: Row) => {
        const d = args.data;
        if (d.invitedPhone && state.members.some((m) => m.gymId === d.gymId && m.invitedPhone === d.invitedPhone && m.role === d.role)) {
          throw new FakeUniqueError();
        }
        return gym.models.gymMember.create(args);
      },
      findUnique: async ({ where }: Row) => {
        const m = state.members.find((x) => x.id === where.id);
        return m ? memberRel(m) : null;
      },
      findUniqueOrThrow: async ({ where }: Row) => {
        const m = state.members.find((x) => x.id === where.id);
        if (!m) throw new Error('No GymMember found');
        return memberRel(m);
      },
    },
    trainerAssignment: {
      findUnique: async ({ where }: Row) => {
        const k = where.trainerId_memberId;
        return state.trainerLinks.find((l) => l.trainerId === k.trainerId && l.memberId === k.memberId) ?? null;
      },
      findFirst: async ({ where }: Row) => state.trainerLinks.find((l) => matches(l, where)) ?? null,
      findMany: async ({ where }: Row) => state.trainerLinks.filter((l) => matches(l, where)),
      create: async ({ data }: Row) => {
        if (state.trainerLinks.some((l) => l.trainerId === data.trainerId && l.memberId === data.memberId)) {
          throw new FakeUniqueError();
        }
        const row = { id: randomUUID(), createdAt: now(), ...data };
        state.trainerLinks.push(row);
        return row;
      },
      deleteMany: async ({ where }: Row) => {
        const keep = state.trainerLinks.filter((l) => !matches(l, where));
        const count = state.trainerLinks.length - keep.length;
        state.trainerLinks.splice(0, state.trainerLinks.length, ...keep);
        return { count };
      },
    },
    workoutPlan: planModel(state.workouts, state.exercises, 'exercises', workoutRel),
    dietPlan: planModel(state.diets, state.meals, 'meals', dietRel),
    planAssignment: {
      findFirst: async ({ where }: Row) => {
        const a = state.assignments.find((x) => matches(x, where));
        return a ? assignmentRel(a) : null;
      },
      findUnique: async ({ where }: Row) => {
        const a = state.assignments.find((x) => x.id === where.id);
        return a ? assignmentRel(a) : null;
      },
      findUniqueOrThrow: async ({ where }: Row) => {
        const a = state.assignments.find((x) => x.id === where.id);
        if (!a) throw new Error('No PlanAssignment found');
        return assignmentRel(a);
      },
      findMany: async (args: Row) =>
        page(sortRows(state.assignments.filter((a) => matches(a, args.where)), args.orderBy), args).map(assignmentRel),
      create: async ({ data }: Row) => {
        if (!data.workoutPlanId && !data.dietPlanId) throw new Error('plan_assignments_has_a_plan violated');
        const row: Row = {
          id: randomUUID(), workoutPlanId: null, dietPlanId: null, note: null, startDate: null, endDate: null,
          status: 'ACTIVE', sentAt: now(), viewedAt: null, ...data,
        };
        state.assignments.push(row);
        return assignmentRel(row);
      },
      update: async ({ where, data }: Row) => {
        const row = state.assignments.find((a) => a.id === where.id);
        if (!row) throw new Error('Record to update not found');
        return Object.assign(row, data);
      },
      updateMany: async ({ where, data }: Row) => {
        const hit = state.assignments.filter((a) => matches(a, where));
        for (const a of hit) Object.assign(a, data);
        return { count: hit.length };
      },
    },
    $queryRaw: async (strings: TemplateStringsArray) => {
      control.rawCalls.push(strings.join('?'));
      return [];
    },
  };

  const tables = (): Row[][] => [
    state.users, state.gyms, state.members, state.subs, state.audits, state.trainerLinks,
    state.workouts, state.exercises, state.diets, state.meals, state.assignments,
  ];

  const prisma = {
    ...models,
    $transaction: async (fn: (tx: typeof models) => Promise<unknown>) => {
      const saved = tables().map((rows) => ({ rows, items: rows.map((row) => ({ row, copy: { ...row } })) }));
      try {
        return await fn(models);
      } catch (error) {
        for (const { rows, items } of saved) {
          rows.splice(0, rows.length, ...items.map((i) => i.row));
          for (const { row, copy } of items) {
            for (const key of Object.keys(row)) if (!(key in copy)) delete row[key];
            Object.assign(row, copy);
          }
        }
        throw error;
      }
    },
  };

  return { prisma, models, state, seed: gym.seed, control };
}
