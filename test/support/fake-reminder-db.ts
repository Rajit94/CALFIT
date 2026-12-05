import { randomUUID } from 'node:crypto';
import { makeGymDb } from './fake-gym-db.js';
import type { Row } from './fake-gym-db.js';

// The gym fake plus reminder settings, monthly message usage, readable audit rows and the reminder lock, for the
// fee reminder unit tests. Transactions run one at a time and roll every table back when the callback throws.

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
  const state = { ...gym.state, usage: [] as Row[] };
  const control = { rawCalls: [] as string[], failAuditAction: null as string | null };

  const models = {
    ...gym.models,
    gymSubscription: {
      ...gym.models.gymSubscription,
      findUnique: async ({ where, select }: Row) => pick(state.subs.find((s) => s.gymId === where.gymId), select),
    },
    gymReminderSettings: {
      ...gym.models.gymReminderSettings,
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
    },
    auditLog: {
      create: async (args: Row) => {
        if (control.failAuditAction && args.data.action === control.failAuditAction) throw new Error('audit insert failed');
        return gym.models.auditLog.create(args as never);
      },
    },
    $queryRaw: async (strings: TemplateStringsArray) => {
      control.rawCalls.push(strings.join('?'));
      return [];
    },
    // Emulates the reminder lock's create-if-missing statement (INSERT ... ON CONFLICT ("gymId") DO NOTHING).
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join('?');
      control.rawCalls.push(sql);
      if (sql.includes('INSERT INTO "gym_reminder_settings"')) {
        const gymId = values[0];
        if (state.settings.some((s) => s.gymId === gymId)) return 0;
        state.settings.push({ id: randomUUID(), gymId, ...SETTINGS_DEFAULTS, updatedAt: new Date() });
        return 1;
      }
      return 0;
    },
  };

  const tables = (): Row[][] => [state.gyms, state.members, state.subs, state.settings, state.audits, state.usage];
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
  };

  return { prisma, models, state, seed, control };
}
