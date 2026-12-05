import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ReminderAvailabilityService } from './reminder-availability.service.js';

type Row = Record<string, unknown>;

// A whatsappTemplate table that applies the same filter as Postgres: equality, plus "in" for messageType.
function fakeTemplates(rows: Row[]) {
  const calls: Row[] = [];
  const prisma = {
    whatsAppTemplate: {
      findMany: async ({ where, select }: { where: Row; select: Row }) => {
        calls.push(where);
        return rows
          .filter((r) =>
            Object.entries(where).every(([key, cond]) =>
              cond !== null && typeof cond === 'object' ? (cond as { in: unknown[] }).in.includes(r[key]) : r[key] === cond,
            ),
          )
          .map((r) => Object.fromEntries(Object.keys(select).map((k) => [k, r[k]])));
      },
    },
  };
  return { prisma, calls };
}

const template = (messageType: string, over: Row = {}): Row => ({
  id: randomUUID(),
  name: `${messageType.toLowerCase()}_${randomUUID().slice(0, 6)}`,
  language: 'en',
  category: 'UTILITY',
  messageType,
  body: 'Hello {{1}}',
  status: 'APPROVED',
  providerTemplateId: null,
  ...over,
});
const allThree = () => [template('FEE_REMINDER_BEFORE'), template('FEE_REMINDER_DUE'), template('FEE_REMINDER_OVERDUE')];
const sender = (configured: boolean) => ({ isConfigured: () => configured }) as never;

async function check(rows: Row[], configured = true) {
  const { prisma, calls } = fakeTemplates(rows);
  const result = await new ReminderAvailabilityService(prisma as never, sender(configured)).check();
  return { result, calls };
}

describe('reminder availability', () => {
  it('is unavailable while the provider is not configured, without reading templates', async () => {
    const { result, calls } = await check(allThree(), false);
    expect(result).toEqual({ available: false, reason: 'PROVIDER_UNAVAILABLE' });
    expect(calls).toHaveLength(0);
  });

  it('maps each reminder type to its own approved template through messageType', async () => {
    const rows = allThree();
    const { result, calls } = await check(rows);
    const view = (r: Row) => ({ id: r.id, name: r.name, language: 'en' });
    expect(result).toEqual({
      available: true,
      templates: { FEE_REMINDER_BEFORE: view(rows[0]!), FEE_REMINDER_DUE: view(rows[1]!), FEE_REMINDER_OVERDUE: view(rows[2]!) },
    });
    expect(calls).toEqual([
      {
        messageType: { in: ['FEE_REMINDER_BEFORE', 'FEE_REMINDER_DUE', 'FEE_REMINDER_OVERDUE'] },
        status: 'APPROVED',
        category: 'UTILITY',
        language: 'en',
      },
    ]);
  });

  it('is unavailable when any reminder type has no approved template', async () => {
    for (const missing of [0, 1, 2]) {
      const rows = allThree().filter((_, i) => i !== missing);
      expect([missing, (await check(rows)).result]).toEqual([missing, { available: false, reason: 'TEMPLATES_NOT_APPROVED' }]);
    }
    expect((await check([])).result).toEqual({ available: false, reason: 'TEMPLATES_NOT_APPROVED' });
  });

  it('ignores templates that are not approved, not UTILITY, not English, or for other message types', async () => {
    const [before, due] = allThree();
    const others = [
      template('FEE_REMINDER_OVERDUE', { status: 'PENDING' }),
      template('FEE_REMINDER_OVERDUE', { status: 'REJECTED' }),
      template('FEE_REMINDER_OVERDUE', { category: 'MARKETING' }),
      template('FEE_REMINDER_OVERDUE', { language: 'hi' }),
      template('FEE_RECEIPT'),
      template('BROADCAST'),
    ];
    expect((await check([before!, due!, ...others])).result).toEqual({ available: false, reason: 'TEMPLATES_NOT_APPROVED' });
    // The same extras alongside a valid overdue template change nothing.
    const valid = allThree();
    expect((await check([...valid, ...others])).result).toMatchObject({ available: true });
  });

  it('never lets one template count for another reminder type', async () => {
    // Two DUE templates and no OVERDUE template: the second DUE template does not fill the OVERDUE gap.
    const rows = [template('FEE_REMINDER_BEFORE'), template('FEE_REMINDER_DUE'), template('FEE_REMINDER_DUE')];
    expect((await check(rows)).result).toEqual({ available: false, reason: 'TEMPLATES_NOT_APPROVED' });
  });

  it('is ambiguous, not silently picked, when a reminder type has more than one approved template', async () => {
    for (const type of ['FEE_REMINDER_BEFORE', 'FEE_REMINDER_DUE', 'FEE_REMINDER_OVERDUE']) {
      const rows = [...allThree(), template(type)];
      expect([type, (await check(rows)).result]).toEqual([type, { available: false, reason: 'TEMPLATES_AMBIGUOUS' }]);
    }
  });

  it('is ambiguous when two reminder types point at the same provider template', async () => {
    const rows = [
      template('FEE_REMINDER_BEFORE', { providerTemplateId: 'p-1' }),
      template('FEE_REMINDER_DUE', { providerTemplateId: 'p-1' }),
      template('FEE_REMINDER_OVERDUE', { providerTemplateId: 'p-3' }),
    ];
    expect((await check(rows)).result).toEqual({ available: false, reason: 'TEMPLATES_AMBIGUOUS' });
    // Distinct provider ids, or none recorded, are fine.
    const distinct = [
      template('FEE_REMINDER_BEFORE', { providerTemplateId: 'p-1' }),
      template('FEE_REMINDER_DUE', { providerTemplateId: 'p-2' }),
      template('FEE_REMINDER_OVERDUE'),
    ];
    expect((await check(distinct)).result).toMatchObject({ available: true });
  });

  it('reports a missing type before a duplicated one', async () => {
    const rows = [template('FEE_REMINDER_BEFORE'), template('FEE_REMINDER_BEFORE'), template('FEE_REMINDER_DUE')];
    expect((await check(rows)).result).toEqual({ available: false, reason: 'TEMPLATES_NOT_APPROVED' });
  });

  it('reads the templates afresh on every check', async () => {
    const rows = allThree();
    const { prisma, calls } = fakeTemplates(rows);
    const service = new ReminderAvailabilityService(prisma as never, sender(true));
    expect((await service.check()).available).toBe(true);
    rows[1]!.status = 'REJECTED';
    expect(await service.check()).toEqual({ available: false, reason: 'TEMPLATES_NOT_APPROVED' });
    expect(calls).toHaveLength(2);
  });
});
