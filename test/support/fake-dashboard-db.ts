import { randomUUID } from 'node:crypto';
import { makeGymDb } from './fake-gym-db.js';
import type { Row } from './fake-gym-db.js';

// The gym fake plus check-ins, fees, payments, plan assignments, broadcasts and readable audit rows, for the
// dashboard and broadcast unit tests. Supports OR, groupBy, count and cursor paging. Transactions run one at a
// time (as the gyms row lock makes them in Postgres) and roll every table back when the callback throws.

const num = (v: unknown): number | null => (v instanceof Date ? v.getTime() : v === null || v === undefined ? null : Number(v));

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (cond === undefined) return true;
    if (key === 'OR') return (cond as Row[]).some((w) => matches(row, w));
    if (key === 'AND') return (cond as Row[]).every((w) => matches(row, w));
    const actual = row[key];
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
      const c = cond as Row;
      if ('in' in c) return (c.in as unknown[]).includes(actual);
      if ('not' in c) return actual !== c.not;
      const a = num(actual);
      if (a === null) return false;
      if ('gte' in c && !(a >= num(c.gte)!)) return false;
      if ('gt' in c && !(a > num(c.gt)!)) return false;
      if ('lte' in c && !(a <= num(c.lte)!)) return false;
      if ('lt' in c && !(a < num(c.lt)!)) return false;
      return true;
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

function groupBy(rows: Row[], { by, where, _count, _max }: Row): Row[] {
  const groups = new Map<string, Row[]>();
  for (const row of rows.filter((r) => matches(r, where))) {
    const key = JSON.stringify((by as string[]).map((k) => (row[k] instanceof Date ? row[k].getTime() : row[k])));
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups.values()].map((members) => {
    const out: Row = {};
    for (const k of by as string[]) out[k] = members[0]![k];
    if (_count) out._count = { _all: members.length };
    if (_max) {
      out._max = {};
      for (const k of Object.keys(_max)) {
        out._max[k] = members.reduce<unknown>((best, m) => (best === null || num(m[k])! > num(best)! ? m[k] : best), null);
      }
    }
    return out;
  });
}

export function makeDashboardDb() {
  const gym = makeGymDb();
  const state = {
    ...gym.state,
    checkIns: [] as Row[],
    fees: [] as Row[],
    payments: [] as Row[],
    assignments: [] as Row[],
    broadcasts: [] as Row[],
  };
  const control = { rawCalls: [] as string[], failAuditAction: null as string | null };

  const userOf = (id: string) => state.users.find((u) => u.id === id) ?? null;
  const broadcastRel = (b: Row): Row => ({ ...b, createdBy: userOf(b.createdById) });
  const list = (rows: Row[]) => ({
    count: async ({ where }: Row) => rows.filter((r) => matches(r, where)).length,
    findMany: async (args: Row) => page(sortRows(rows.filter((r) => matches(r, args.where)), args.orderBy), args),
  });

  const models = {
    ...gym.models,
    gymMember: {
      ...gym.models.gymMember,
      count: async ({ where }: Row) => state.members.filter((m) => matches(m, where)).length,
      findMany: async (args: Row) =>
        page(sortRows(state.members.filter((m) => matches(m, args.where)), args.orderBy), args).map((m) => ({
          ...m,
          user: userOf(m.userId),
          gym: (() => {
            const g = state.gyms.find((x) => x.id === m.gymId);
            return g ? { ...g, subscription: state.subs.find((s) => s.gymId === g.id) ?? null } : null;
          })(),
        })),
    },
    gymSubscription: {
      ...gym.models.gymSubscription,
      findUnique: async ({ where }: Row) => state.subs.find((s) => s.gymId === where.gymId) ?? null,
    },
    checkIn: { ...list(state.checkIns), groupBy: async (args: Row) => groupBy(state.checkIns, args) },
    memberFee: list(state.fees),
    feePayment: list(state.payments),
    planAssignment: list(state.assignments),
    broadcast: {
      count: async ({ where }: Row) => state.broadcasts.filter((b) => matches(b, where)).length,
      findMany: async (args: Row) =>
        page(sortRows(state.broadcasts.filter((b) => matches(b, args.where)), args.orderBy), args).map(broadcastRel),
      findFirst: async ({ where }: Row) => {
        const b = state.broadcasts.find((x) => matches(x, where));
        return b ? broadcastRel(b) : null;
      },
      findUniqueOrThrow: async ({ where }: Row) => {
        const b = state.broadcasts.find((x) => x.id === where.id);
        if (!b) throw new Error('No Broadcast found');
        return broadcastRel(b);
      },
      create: async ({ data }: Row) => {
        const row: Row = {
          id: randomUUID(), sendPush: true, sendWhatsApp: false, isPinned: true, pinnedUntil: null, recipientsCount: 0,
          sentAt: null, createdAt: new Date(), ...data,
        };
        state.broadcasts.push(row);
        return broadcastRel(row);
      },
      updateMany: async ({ where, data }: Row) => {
        const hit = state.broadcasts.filter((b) => matches(b, where));
        for (const b of hit) Object.assign(b, data);
        return { count: hit.length };
      },
      deleteMany: async ({ where }: Row) => {
        const keep = state.broadcasts.filter((b) => !matches(b, where));
        const count = state.broadcasts.length - keep.length;
        state.broadcasts.splice(0, state.broadcasts.length, ...keep);
        return { count };
      },
    },
    auditLog: {
      create: async (args: Row) => {
        if (control.failAuditAction && args.data.action === control.failAuditAction) throw new Error('audit insert failed');
        return gym.models.auditLog.create(args);
      },
      count: async ({ where }: Row) => state.audits.filter((a) => matches(a, where)).length,
    },
    $queryRaw: async (strings: TemplateStringsArray) => {
      control.rawCalls.push(strings.join('?'));
      return [];
    },
  };

  const tables = (): Row[][] => [
    state.users, state.gyms, state.members, state.subs, state.audits, state.checkIns, state.fees, state.payments,
    state.assignments, state.broadcasts,
  ];

  let queue: Promise<unknown> = Promise.resolve();
  const prisma = {
    ...models,
    $transaction: (fn: (tx: typeof models) => Promise<unknown>) => {
      const run = async () => {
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
      };
      const result = queue.then(run, run);
      queue = result.catch(() => undefined);
      return result;
    },
  };

  const seed = {
    ...gym.seed,
    checkIn: (over: Row): Row => {
      const row: Row = { id: randomUUID(), source: 'QR', voidedAt: null, checkedInAt: new Date(), createdAt: new Date(), ...over };
      state.checkIns.push(row);
      return row;
    },
    fee: (over: Row): Row => {
      const row: Row = { id: randomUUID(), amountPaid: '0.00', status: 'PENDING', paidAt: null, ...over };
      state.fees.push(row);
      return row;
    },
    payment: (over: Row): Row => {
      const row: Row = { id: randomUUID(), method: 'CASH', ...over };
      state.payments.push(row);
      return row;
    },
    assignment: (over: Row): Row => {
      const row: Row = { id: randomUUID(), status: 'ACTIVE', sentAt: new Date(), ...over };
      state.assignments.push(row);
      return row;
    },
  };

  return { prisma, models, state, seed, control };
}
