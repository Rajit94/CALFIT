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

export class FakeTxError extends Error {
  constructor(public code: string) {
    super(`Transaction failed (${code})`);
    this.name = 'PrismaClientKnownRequestError';
  }
}

// The gym fake plus check-ins, streaks, streak events, badges and app_config, with transactions that roll back
// every table in place when the callback throws. failTransactions makes the next N transactions fail with a code.
export function makeCheckInDb() {
  const gym = makeGymDb();
  const state = {
    ...gym.state,
    checkIns: [] as Row[],
    streaks: [] as Row[],
    events: [] as Row[],
    badges: [] as Row[],
    userBadges: [] as Row[],
    config: [] as Row[],
  };
  const control = { failTransactions: [] as string[], transactions: 0, rawCalls: [] as string[] };

  const userOf = (id: string) => state.users.find((u) => u.id === id) ?? null;
  const gymOf = (id: string) => state.gyms.find((g) => g.id === id) ?? null;
  const relateCheckIn = (c: Row): Row => ({ ...c, user: userOf(c.userId), gym: gymOf(c.gymId) });

  const models = {
    ...gym.models,
    gym: {
      ...gym.models.gym,
      findUniqueOrThrow: async ({ where }: Row) => {
        const g = state.gyms.find((x) => x.id === where.id);
        if (!g) throw new Error('No Gym found');
        return g;
      },
    },
    appConfig: {
      findUnique: async ({ where }: Row) => state.config.find((c) => c.key === where.key) ?? null,
    },
    checkIn: {
      findFirst: async ({ where }: Row) => {
        const c = state.checkIns.find((x) => matches(x, where));
        return c ? relateCheckIn(c) : null;
      },
      findUniqueOrThrow: async ({ where }: Row) => {
        const c = state.checkIns.find((x) => x.id === where.id);
        if (!c) throw new Error('No CheckIn found');
        return relateCheckIn(c);
      },
      findMany: async (args: Row) =>
        page(sortRows(state.checkIns.filter((c) => matches(c, args.where)), args.orderBy), args).map(relateCheckIn),
      create: async ({ data }: Row) => {
        // The partial unique index: one valid check-in per person per day.
        if (state.checkIns.some((c) => c.userId === data.userId && num(c.checkInDate) === num(data.checkInDate) && c.voidedAt === null)) {
          throw new FakeUniqueError();
        }
        const row: Row = {
          id: randomUUID(), checkedInAt: new Date(), source: 'QR', latitude: null, longitude: null, distanceM: null,
          markedById: null, voidedAt: null, voidReason: null, voidedById: null, createdAt: new Date(), ...data,
        };
        state.checkIns.push(row);
        return relateCheckIn(row);
      },
      updateMany: async ({ where, data }: Row) => {
        const hit = state.checkIns.filter((c) => matches(c, where));
        for (const c of hit) Object.assign(c, data);
        return { count: hit.length };
      },
    },
    streak: {
      findUnique: async ({ where }: Row) => state.streaks.find((s) => s.userId === where.userId) ?? null,
      update: async ({ where, data }: Row) => {
        const row = state.streaks.find((s) => s.userId === where.userId);
        if (!row) throw new Error('Record to update not found');
        Object.assign(row, data, { updatedAt: new Date() });
        return row;
      },
    },
    streakEvent: {
      findMany: async ({ where }: Row) => state.events.filter((e) => matches(e, where)),
      createMany: async ({ data, skipDuplicates }: Row) => {
        let count = 0;
        for (const d of data as Row[]) {
          const dup = state.events.some((e) => e.userId === d.userId && e.type === d.type && num(e.eventDate) === num(d.eventDate));
          if (dup) {
            if (skipDuplicates) continue;
            throw new FakeUniqueError();
          }
          state.events.push({ id: randomUUID(), note: null, createdAt: new Date(), ...d });
          count += 1;
        }
        return { count };
      },
      deleteMany: async ({ where }: Row) => {
        const keep = state.events.filter((e) => !matches(e, where));
        const count = state.events.length - keep.length;
        state.events.splice(0, state.events.length, ...keep);
        return { count };
      },
      upsert: async ({ where, create, update }: Row) => {
        const key = where.userId_eventDate_type;
        const row = state.events.find(
          (e) => e.userId === key.userId && e.type === key.type && num(e.eventDate) === num(key.eventDate),
        );
        if (row) return Object.assign(row, update);
        const created = { id: randomUUID(), createdAt: new Date(), ...create };
        state.events.push(created);
        return created;
      },
    },
    badge: {
      findMany: async ({ orderBy }: Row = {}) => sortRows(state.badges, orderBy),
    },
    userBadge: {
      findMany: async ({ where }: Row) => state.userBadges.filter((b) => matches(b, where)),
      createMany: async ({ data }: Row) => {
        let count = 0;
        for (const d of data as Row[]) {
          if (state.userBadges.some((b) => b.userId === d.userId && b.badgeId === d.badgeId)) continue;
          state.userBadges.push({ awardedAt: new Date(), ...d });
          count += 1;
        }
        return { count };
      },
      deleteMany: async ({ where }: Row) => {
        const keep = state.userBadges.filter((b) => !matches(b, where));
        const count = state.userBadges.length - keep.length;
        state.userBadges.splice(0, state.userBadges.length, ...keep);
        return { count };
      },
    },
    // INSERT ... ON CONFLICT DO NOTHING creates the streak row; the FOR UPDATE select is recorded only.
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      control.rawCalls.push(strings.join('?'));
      const userId = values[0] as string;
      if (!state.streaks.some((s) => s.userId === userId)) {
        state.streaks.push({
          userId, currentStreak: 0, longestStreak: 0, lastCheckInDate: null, streakStartDate: null,
          lastRestDayUsedOn: null, totalCheckIns: 0, totalWorkouts: 0, totalVolumeKg: 0, updatedAt: new Date(),
        });
      }
      return 1;
    },
    $queryRaw: async (strings: TemplateStringsArray) => {
      control.rawCalls.push(strings.join('?'));
      return [];
    },
  };

  const tables = (): Row[][] => [
    state.users, state.gyms, state.members, state.subs, state.holidays, state.consents, state.audits,
    state.checkIns, state.streaks, state.events, state.badges, state.userBadges,
  ];

  const prisma = {
    ...models,
    $transaction: async (fn: (tx: typeof models) => Promise<unknown>) => {
      control.transactions += 1;
      const forced = control.failTransactions.shift();
      if (forced) throw new FakeTxError(forced);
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

  const seed = {
    ...gym.seed,
    badges: (thresholds = [7, 14, 30, 60, 100, 200, 365]) =>
      thresholds.map((t, i) => {
        const row = { id: i + 1, code: `STREAK_${t}`, name: `${t} Day Streak`, description: null, streakThreshold: t };
        state.badges.push(row);
        return row;
      }),
    holiday: (gymId: string, date: string) => {
      const row = { id: randomUUID(), gymId, date: new Date(`${date}T00:00:00.000Z`), reason: null };
      state.holidays.push(row);
      return row;
    },
  };

  return { prisma, models, state, seed, control };
}
