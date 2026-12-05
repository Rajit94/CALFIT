import { randomUUID } from 'node:crypto';
import { FakeUniqueError, makeGymDb } from './fake-gym-db.js';
import type { Row } from './fake-gym-db.js';

// The gym fake plus reminder settings, monthly message usage, fees, message logs, readable audit rows, the reminder
// lock and the allowance reservation, for the fee reminder unit tests. Transactions run one at a time and roll every
// table back when the callback throws. Raw SQL the fake does not know, and query shapes it does not expect, throw
// instead of quietly succeeding, so a change in the real queries cannot pass unnoticed.

export const SETTINGS_DEFAULTS = {
  whatsappEnabled: false,
  remindBeforeDays: 3,
  remindOnDueDate: true,
  remindWhenOverdue: true,
  overdueRepeatEveryDays: 3,
  maxOverdueReminders: 3,
  sendReceipts: true,
};

// Applies a Prisma-style select (top-level fields only), as the real client does.
const pick = (row: Row | undefined, select?: Row): Row | null =>
  row ? (select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : row) : null;

export function makeReminderDb() {
  const gym = makeGymDb();
  const state = { ...gym.state, usage: [] as Row[], fees: [] as Row[], logs: [] as Row[], locks: [] as Row[] };
  const control = {
    rawCalls: [] as string[],
    failAuditAction: null as string | null,
    beforeReserve: null as (() => void) | null, // runs just before the allowance reservation
    inTransaction: false, // true while a $transaction callback runs, so tests can prove no sending happens inside one
  };
  const expectKeys = (what: string, obj: Row, allowed: string[]): void => {
    const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
    if (extra.length) throw new Error(`fake-reminder-db: unexpected ${what} key(s) ${extra.join(', ')}`);
  };
  const sameDay = (a: unknown, b: unknown): boolean => a instanceof Date && b instanceof Date && a.getTime() === b.getTime();

  // The recovery's where clauses: AND / OR of gymId, type { in }, status, and null or { lt } on dates.
  const matchLog = (l: Row, where: Row): boolean =>
    Object.entries(where).every(([key, cond]) => {
      if (key === 'AND') return cond.every((w: Row) => matchLog(l, w));
      if (key === 'OR') return cond.some((w: Row) => matchLog(l, w));
      if (key === 'gymId' || key === 'status') return l[key] === cond;
      if (key === 'type') return cond.in.includes(l.type);
      if (key === 'sentAt' || key === 'queuedAt' || key === 'reminderDate') {
        if (cond === null) return l[key] === null || l[key] === undefined;
        return l[key] instanceof Date && l[key].getTime() < cond.lt.getTime();
      }
      throw new Error(`fake-reminder-db: unexpected whatsAppMessageLog where key ${key}`);
    });

  // job_locks, by the statements in reminder-lease.ts. "now" is Date.now(), so fake timers move it.
  const lockRaw = (sql: string, values: unknown[]): Row[] | number | undefined => {
    if (!sql.includes('"job_locks"')) return undefined;
    const now = Date.now();
    const live = (l: Row) => l.lockedUntil !== null && l.lockedUntil > now;
    if (sql.includes('INSERT INTO "job_locks"')) {
      if (state.locks.some((l) => l.name === values[0])) return 0;
      state.locks.push({ name: values[0], holder: null, fenceToken: 0, lockedUntil: null });
      return 1;
    }
    if (sql.includes('SET "holder"')) {
      const [holder, ttl, name] = values;
      const row = state.locks.find((l) => l.name === name);
      if (!row || live(row)) return [];
      Object.assign(row, { holder, fenceToken: row.fenceToken + 1, lockedUntil: now + Number(ttl) });
      return [{ fenceToken: row.fenceToken }];
    }
    if (sql.includes('SELECT 1 AS "ok"')) {
      const [name, holder, token] = values;
      const row = state.locks.find((l) => l.name === name && l.holder === holder && l.fenceToken === token && live(l));
      return row ? [{ ok: 1 }] : [];
    }
    if (sql.includes('"lockedUntil" = NULL')) {
      const [name, holder, token] = values;
      const row = state.locks.find((l) => l.name === name && l.holder === holder && l.fenceToken === token);
      if (row) row.lockedUntil = null;
      return row ? 1 : 0;
    }
    if (sql.includes('SET "lockedUntil" = timezone')) {
      const [ttl, name, holder, token] = values;
      const row = state.locks.find((l) => l.name === name && l.holder === holder && l.fenceToken === token && live(l));
      if (!row) return [];
      row.lockedUntil = now + Number(ttl);
      return [{ fenceToken: row.fenceToken }];
    }
    throw new Error(`fake-reminder-db: unexpected job_locks SQL: ${sql}`);
  };

  const models = {
    ...gym.models,
    gymSubscription: {
      ...gym.models.gymSubscription,
      findUnique: async ({ where, select }: Row) => pick(state.subs.find((s) => s.gymId === where.gymId), select),
    },
    gymReminderSettings: {
      ...gym.models.gymReminderSettings,
      // The job's list of gyms with reminders on, in id order.
      findMany: async ({ where, orderBy }: Row) => {
        expectKeys('gymReminderSettings.findMany where', where, ['whatsappEnabled']);
        const rows = state.settings.filter((r) => r.whatsappEnabled === where.whatsappEnabled);
        if (orderBy?.gymId === 'asc') rows.sort((a, b) => (a.gymId < b.gymId ? -1 : a.gymId > b.gymId ? 1 : 0));
        return rows.map((r) => ({ gymId: r.gymId }));
      },
      findUnique: async ({ where, select }: Row) => pick(state.settings.find((s) => s.gymId === where.gymId), select),
      update: async ({ where, data }: Row) => {
        const row = state.settings.find((s) => s.gymId === where.gymId);
        if (!row) throw new Error('Record to update not found');
        return Object.assign(row, data, { updatedAt: new Date() });
      },
      upsert: async ({ where, create, update }: Row) => {
        const row = state.settings.find((s) => s.gymId === where.gymId);
        if (row) return Object.assign(row, update, { updatedAt: new Date() });
        const created: Row = { id: randomUUID(), ...SETTINGS_DEFAULTS, ...create, updatedAt: new Date() };
        state.settings.push(created);
        return created;
      },
    },
    gymMessageUsage: {
      findUnique: async ({ where, select }: Row) =>
        pick(state.usage.find((u) => u.gymId === where.gymId_period.gymId && u.period === where.gymId_period.period), select),
      // The sender's usage changes: increments only, refused below zero like the CHECK constraint.
      updateMany: async ({ where, data }: Row) => {
        expectKeys('gymMessageUsage.updateMany where', where, ['gymId', 'period']);
        const row = state.usage.find((u) => u.gymId === where.gymId && u.period === where.period);
        if (!row) return { count: 0 };
        const sentCount = row.sentCount + (data.sentCount?.increment ?? 0);
        const failedCount = row.failedCount + (data.failedCount?.increment ?? 0);
        if (sentCount < 0 || failedCount < 0) throw new Error('violates check constraint "gym_message_usage_counts_non_negative"');
        Object.assign(row, { sentCount, failedCount, updatedAt: new Date() });
        return { count: 1 };
      },
    },
    // The sender's reads of one membership (with its account) and one fee.
    gymMember: {
      ...gym.models.gymMember,
      findUnique: async ({ where }: Row) => {
        const m = state.members.find((x) => x.id === where.id);
        if (!m) return null;
        const u = state.users.find((x) => x.id === m.userId);
        return {
          gymId: m.gymId,
          role: m.role,
          status: m.status,
          whatsappConsent: m.whatsappConsent,
          userId: m.userId,
          user: u
            ? { status: u.status, deletedAt: u.deletedAt, phone: u.phone, phoneVerifiedAt: u.phoneVerifiedAt, dateOfBirth: u.dateOfBirth, name: u.name }
            : null,
        };
      },
    },
    auditLog: {
      create: async (args: Row) => {
        if (control.failAuditAction && args.data.action === control.failAuditAction) throw new Error('audit insert failed');
        return gym.models.auditLog.create(args as never);
      },
      // The queue's "done today" check: gymId, action and a createdAt window.
      findFirst: async ({ where }: Row) => {
        expectKeys('auditLog.findFirst where', where, ['gymId', 'action', 'createdAt']);
        const row = state.audits.find(
          (a) =>
            a.gymId === where.gymId &&
            a.action === where.action &&
            a.createdAt.getTime() >= where.createdAt.gte.getTime() &&
            a.createdAt.getTime() < where.createdAt.lt.getTime(),
        );
        return row ? { id: row.id } : null;
      },
    },
    // The queue's fee query: unpaid stored statuses, due dates, active MEMBER memberships, with the member's account.
    memberFee: {
      findUnique: async ({ where, select }: Row) => pick(state.fees.find((f) => f.id === where.id), select),
      findMany: async ({ where, orderBy }: Row) => {
        expectKeys('memberFee.findMany where', where, ['gymId', 'status', 'dueDate', 'gymMember']);
        const rows = state.fees.filter((f) => {
          const member = state.members.find((m) => m.id === f.gymMemberId);
          return (
            f.gymId === where.gymId &&
            where.status.in.includes(f.status) &&
            where.dueDate.in.some((d: Date) => sameDay(d, f.dueDate)) &&
            member?.role === where.gymMember.role &&
            member?.status === where.gymMember.status
          );
        });
        if (orderBy?.id === 'asc') rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        return rows.map((f) => {
          const m = state.members.find((x) => x.id === f.gymMemberId);
          if (!m) throw new Error('fake-reminder-db: fee without a membership');
          const u = state.users.find((x) => x.id === m.userId);
          return {
            id: f.id,
            status: f.status,
            amount: f.amount,
            amountPaid: f.amountPaid,
            dueDate: f.dueDate,
            gymMember: {
              id: m.id,
              role: m.role,
              status: m.status,
              whatsappConsent: m.whatsappConsent,
              userId: m.userId,
              user: u
                ? { status: u.status, deletedAt: u.deletedAt, phone: u.phone, phoneVerifiedAt: u.phoneVerifiedAt, dateOfBirth: u.dateOfBirth }
                : null,
            },
          };
        });
      },
    },
    whatsAppMessageLog: {
      // The sender's claim: the oldest QUEUED fee reminder of a gym for a date.
      findFirst: async ({ where, select }: Row) => {
        // The history's cursor check: this id, in this gym, a fee reminder.
        if ('id' in where) {
          expectKeys('whatsAppMessageLog.findFirst where', where, ['id', 'gymId', 'type']);
          const row = state.logs.find((l) => l.id === where.id && l.gymId === where.gymId && where.type.in.includes(l.type));
          return pick(row, select);
        }
        expectKeys('whatsAppMessageLog.findFirst where', where, ['gymId', 'status', 'reminderDate', 'type']);
        const rows = state.logs
          .filter(
            (l) =>
              l.gymId === where.gymId &&
              l.status === where.status &&
              sameDay(l.reminderDate, where.reminderDate) &&
              where.type.in.includes(l.type),
          )
          .sort((a, b) => a.queuedAt.getTime() - b.queuedAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        return pick(rows[0], select);
      },
      // Conditional status changes: by id and current status. providerMessageId is unique.
      updateMany: async ({ where, data }: Row) => {
        expectKeys('whatsAppMessageLog.updateMany where', where, ['id', 'status']);
        const row = state.logs.find((l) => l.id === where.id && l.status === where.status);
        if (!row) return { count: 0 };
        if (data.providerMessageId && state.logs.some((l) => l !== row && l.providerMessageId === data.providerMessageId)) {
          throw new FakeUniqueError();
        }
        Object.assign(row, data);
        return { count: 1 };
      },
      // Either existing dedupe keys for some fees, memberships whose slot on a date is used, or the recovery's rows.
      findMany: async ({ where, distinct, orderBy, ...rest }: Row) => {
        if ('OR' in where || 'AND' in where) {
          const rows = state.logs
            .filter((l) => matchLog(l, where))
            .sort((a, b) => (orderBy?.gymId ? (a.gymId < b.gymId ? -1 : a.gymId > b.gymId ? 1 : 0) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          if (distinct) return [...new Set(rows.map((l) => l.gymId))].map((gymId) => ({ gymId }));
          return rows.map((l) => ({ id: l.id, status: l.status, reminderDate: l.reminderDate, queuedAt: l.queuedAt }));
        }
        // The owner's history: newest first (queuedAt, then id), filters, Prisma-style cursor paging.
        if ('gymId' in where) {
          expectKeys('whatsAppMessageLog.findMany where', where, ['gymId', 'type', 'status', 'gymMemberId', 'reminderDate']);
          const ms = (d: unknown) => (d instanceof Date ? d.getTime() : Number.NaN);
          let rows = state.logs
            .filter(
              (l) =>
                l.gymId === where.gymId &&
                where.type.in.includes(l.type) &&
                (where.status === undefined || l.status === where.status) &&
                (where.gymMemberId === undefined || l.gymMemberId === where.gymMemberId) &&
                (where.reminderDate?.gte === undefined || ms(l.reminderDate) >= ms(where.reminderDate.gte)) &&
                (where.reminderDate?.lte === undefined || ms(l.reminderDate) <= ms(where.reminderDate.lte)),
            )
            .sort((a, b) => ms(b.queuedAt) - ms(a.queuedAt) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
          if (rest.cursor) rows = rows.slice(rows.findIndex((l) => l.id === rest.cursor.id) + (rest.skip ?? 0));
          if (rest.take !== undefined) rows = rows.slice(0, rest.take);
          return rows.map((l) => {
            const m = state.members.find((x) => x.id === l.gymMemberId);
            const u = m ? state.users.find((x) => x.id === m.userId) : undefined;
            const f = state.fees.find((x) => x.id === l.memberFeeId);
            return {
              id: l.id,
              type: l.type,
              status: l.status,
              reminderDate: l.reminderDate ?? null,
              queuedAt: l.queuedAt,
              sentAt: l.sentAt ?? null,
              failedAt: l.failedAt ?? null,
              errorCode: l.errorCode ?? null,
              gymMember: m ? { id: m.id, invitedName: m.invitedName ?? null, user: u ? { name: u.name ?? null } : null } : null,
              memberFee: f ? { id: f.id, dueDate: f.dueDate } : null,
            };
          });
        }
        if ('memberFeeId' in where) {
          expectKeys('whatsAppMessageLog.findMany where', where, ['memberFeeId', 'dedupeKey']);
          return state.logs
            .filter((l) => where.memberFeeId.in.includes(l.memberFeeId) && l.dedupeKey !== null)
            .map((l) => ({ dedupeKey: l.dedupeKey }));
        }
        expectKeys('whatsAppMessageLog.findMany where', where, ['gymMemberId', 'reminderDate']);
        return state.logs
          .filter((l) => where.gymMemberId.in.includes(l.gymMemberId) && sameDay(l.reminderDate, where.reminderDate))
          .map((l) => ({ gymMemberId: l.gymMemberId }));
      },
      // All or nothing, with both unique indexes: dedupeKey, and (gymMemberId, reminderDate).
      createMany: async ({ data }: Row) => {
        const taken = [...state.logs];
        for (const row of data) {
          const clash = taken.some(
            (l) =>
              (row.dedupeKey != null && l.dedupeKey === row.dedupeKey) ||
              (row.gymMemberId != null && row.reminderDate != null && l.gymMemberId === row.gymMemberId && sameDay(l.reminderDate, row.reminderDate)),
          );
          if (clash) throw new FakeUniqueError();
          taken.push(row);
        }
        for (const row of data) {
          state.logs.push({ id: randomUUID(), providerMessageId: null, errorCode: null, errorMessage: null, sentAt: null, failedAt: null, ...row });
        }
        return { count: data.length };
      },
    },
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      control.rawCalls.push(sql);
      const lock = lockRaw(sql, values);
      if (Array.isArray(lock)) return lock;
      if (sql.includes('FROM "gym_reminder_settings"') && sql.includes('FOR UPDATE')) return [];
      // The conditional allowance reservation: INSERT ... ON CONFLICT DO UPDATE ... WHERE sentCount + n <= limit.
      if (sql.includes('INSERT INTO "gym_message_usage"')) {
        control.beforeReserve?.();
        const [gymId, period, count, limit] = [String(values[0]), String(values[1]), Number(values[2]), Number(values[3])];
        const row = state.usage.find((u) => u.gymId === gymId && u.period === period);
        if (!row) {
          state.usage.push({ id: randomUUID(), gymId, period, sentCount: count, failedCount: 0, updatedAt: new Date() });
          return [{ sentCount: count }];
        }
        if (row.sentCount + count > limit) return [];
        row.sentCount += count;
        row.updatedAt = new Date();
        return [{ sentCount: row.sentCount }];
      }
      throw new Error(`fake-reminder-db: unexpected $queryRaw: ${sql}`);
    },
    // Emulates the reminder lock's create-if-missing statement (INSERT ... ON CONFLICT ("gymId") DO NOTHING).
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      control.rawCalls.push(sql);
      const lock = lockRaw(sql, values);
      if (typeof lock === 'number') return lock;
      if (sql.includes('INSERT INTO "gym_reminder_settings"')) {
        const gymId = values[0];
        if (state.settings.some((s) => s.gymId === gymId)) return 0;
        state.settings.push({ id: randomUUID(), gymId, ...SETTINGS_DEFAULTS, updatedAt: new Date() });
        return 1;
      }
      throw new Error(`fake-reminder-db: unexpected $executeRaw: ${sql}`);
    },
  };

  const tables = (): Row[][] => [state.gyms, state.members, state.subs, state.settings, state.audits, state.usage, state.fees, state.logs];
  let queue: Promise<unknown> = Promise.resolve();
  const prisma = {
    ...models,
    $transaction: (fn: (tx: typeof models) => Promise<unknown>, _options?: Row) => {
      const run = async () => {
        control.inTransaction = true;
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
        } finally {
          control.inTransaction = false;
        }
      };
      const result = queue.then(run, run);
      queue = result.catch(() => undefined);
      return result;
    },
  };

  const seed = {
    ...gym.seed,
    settings: (over: Row = {}): Row => {
      const row: Row = { id: randomUUID(), ...SETTINGS_DEFAULTS, ...over };
      state.settings.push(row);
      return row;
    },
    usage: (over: Row): Row => {
      const row: Row = { id: randomUUID(), sentCount: 0, failedCount: 0, updatedAt: new Date(), ...over };
      state.usage.push(row);
      return row;
    },
    // dueDate as YYYY-MM-DD. Amounts in rupees, as Prisma returns Decimal columns (toPaise accepts numbers).
    fee: (over: Row & { gymId: string; gymMemberId: string; dueDate: string }): Row => {
      const row: Row = {
        id: randomUUID(), planId: null, amount: 1000, amountPaid: 0, status: 'PENDING', paidAt: null, ...over,
        dueDate: new Date(`${over.dueDate}T00:00:00.000Z`),
      };
      state.fees.push(row);
      return row;
    },
    log: (over: Row): Row => {
      const row: Row = { id: randomUUID(), dedupeKey: null, reminderDate: null, gymMemberId: null, memberFeeId: null, ...over };
      state.logs.push(row);
      return row;
    },
  };

  return { prisma, models, state, seed, control };
}
