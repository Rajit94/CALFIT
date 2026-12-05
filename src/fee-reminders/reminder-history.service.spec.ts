import { describe, expect, it } from 'vitest';
import { failure } from '../../test/support/failure.js';
import { makeReminderDb } from '../../test/support/fake-reminder-db.js';
import type { Row } from '../../test/support/fake-gym-db.js';
import { GymAccessService } from '../gyms/gym-access.service.js';
import { reminderHistoryQuerySchema } from './reminder-activity.schemas.js';
import { ReminderHistoryService } from './reminder-history.service.js';

const day = (date: string) => new Date(`${date}T00:00:00.000Z`);
const at = (iso: string) => new Date(iso);

function setup() {
  const db = makeReminderDb();
  const owner = db.seed.user({ name: 'Owner' });
  const trainer = db.seed.user({ name: 'Coach' });
  const gym = db.seed.gym({ createdById: owner.id });
  db.seed.sub({ gymId: gym.id, status: 'TRIAL', monthlyMessageLimit: 1000 });
  db.seed.settings({ gymId: gym.id });
  db.seed.member({ gymId: gym.id, userId: owner.id, role: 'OWNER' });
  db.seed.member({ gymId: gym.id, userId: trainer.id, role: 'TRAINER' });
  const asha = db.seed.user({ name: 'Asha Verma', phone: '+919811111111' });
  const ashaM = db.seed.member({ gymId: gym.id, userId: asha.id, role: 'MEMBER', status: 'ACTIVE' });
  const invited = db.seed.member({ gymId: gym.id, userId: null, invitedName: 'Ravi (imported)', role: 'MEMBER', status: 'ACTIVE' });
  const fee = db.seed.fee({ gymId: gym.id, gymMemberId: ashaM.id, dueDate: '2026-12-04' });
  const service = new ReminderHistoryService(db.prisma as never, new GymAccessService(db.prisma as never));
  const log = (over: Row) =>
    db.seed.log({
      gymId: gym.id,
      type: 'FEE_REMINDER_DUE',
      status: 'SENT',
      gymMemberId: ashaM.id,
      memberFeeId: fee.id,
      toPhone: asha.phone,
      reminderDate: day('2026-12-04'),
      queuedAt: at('2026-12-04T04:30:00.000Z'),
      sentAt: at('2026-12-04T04:30:05.000Z'),
      failedAt: null,
      errorCode: null,
      providerMessageId: 'wamid.secret',
      ...over,
    });
  const list = (query: Row = {}, userId: string = owner.id) =>
    service.list(userId, gym.id, reminderHistoryQuerySchema.parse(query));
  return { db, gym, owner, trainer, ashaM, invited, fee, log, list };
}

describe('reminder history', () => {
  it('lists the gym\'s fee reminders newest first, with the member\'s name and the fee, and nothing private', async () => {
    const { ashaM, invited, fee, log, list } = setup();
    const sent = log({});
    const cancelled = log({
      gymMemberId: invited.id,
      memberFeeId: null,
      status: 'FAILED',
      sentAt: null,
      failedAt: at('2026-12-05T04:30:01.000Z'),
      errorCode: 'CANCELLED_NO_CONSENT',
      reminderDate: day('2026-12-05'),
      queuedAt: at('2026-12-05T04:30:00.000Z'),
    });
    log({ gymId: 'another-gym', queuedAt: at('2026-12-06T04:30:00.000Z') });
    log({ type: 'FEE_RECEIPT', reminderDate: null, queuedAt: at('2026-12-06T04:30:00.000Z') });

    const page = await list();
    expect(page).toEqual({
      items: [
        {
          id: cancelled.id,
          type: 'FEE_REMINDER_DUE',
          status: 'FAILED',
          reminderDate: '2026-12-05',
          queuedAt: '2026-12-05T04:30:00.000Z',
          sentAt: null,
          failedAt: '2026-12-05T04:30:01.000Z',
          outcome: 'CANCELLED_NO_CONSENT',
          member: { id: invited.id, name: 'Ravi (imported)' },
          fee: null,
        },
        {
          id: sent.id,
          type: 'FEE_REMINDER_DUE',
          status: 'SENT',
          reminderDate: '2026-12-04',
          queuedAt: '2026-12-04T04:30:00.000Z',
          sentAt: '2026-12-04T04:30:05.000Z',
          failedAt: null,
          outcome: null,
          member: { id: ashaM.id, name: 'Asha Verma' },
          fee: { id: fee.id, dueDate: '2026-12-04' },
        },
      ],
      nextCursor: null,
    });
    const text = JSON.stringify(page);
    for (const secret of ['+919811111111', '9811111111', 'wamid.secret', 'toPhone', 'providerMessageId']) expect(text.includes(secret)).toBe(false);
  });

  it('hides the claim time of a message still SENDING, and shows a member or fee that is gone as null', async () => {
    const { log, list } = setup();
    log({ status: 'SENDING', sentAt: at('2026-12-04T04:30:01.000Z'), gymMemberId: 'gone', memberFeeId: 'gone' });
    const [item] = (await list()).items;
    expect(item).toMatchObject({ status: 'SENDING', sentAt: null, member: null, fee: null });
  });

  it('filters by IST reminder date, status and member', async () => {
    const { invited, log, list } = setup();
    const d3 = log({ reminderDate: day('2026-12-03'), queuedAt: at('2026-12-03T04:30:00.000Z') });
    const d4 = log({ reminderDate: day('2026-12-04'), queuedAt: at('2026-12-04T04:30:00.000Z'), status: 'FAILED', errorCode: 'EXPIRED' });
    const d5 = log({ reminderDate: day('2026-12-05'), queuedAt: at('2026-12-05T04:30:00.000Z'), gymMemberId: invited.id });
    const ids = async (query: Row) => (await list(query)).items.map((i) => i.id);
    expect(await ids({ from: '2026-12-04' })).toEqual([d5.id, d4.id]);
    expect(await ids({ to: '2026-12-04' })).toEqual([d4.id, d3.id]);
    expect(await ids({ from: '2026-12-04', to: '2026-12-04' })).toEqual([d4.id]);
    expect(await ids({ status: 'failed' })).toEqual([d4.id]);
    expect(await ids({ memberId: invited.id })).toEqual([d5.id]);
  });

  it('pages with a cursor, with no gaps or repeats even when rows share a queue time', async () => {
    const { log, list } = setup();
    const same = at('2026-12-04T04:30:00.000Z');
    const rows = Array.from({ length: 5 }, () => log({ queuedAt: same }));
    const expected = rows.map((r) => r.id).sort().reverse(); // same time: id, descending
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 4; i += 1) {
      const page = await list({ limit: '2', ...(cursor ? { cursor } : {}) });
      seen.push(...page.items.map((x) => x.id));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(expected);
  });

  it('refuses a cursor from another gym or another kind of message', async () => {
    const { log, list } = setup();
    const foreign = log({ gymId: 'another-gym' });
    const receipt = log({ type: 'FEE_RECEIPT' });
    for (const cursor of [foreign.id, receipt.id, '44444444-4444-4444-8444-444444444444']) {
      expect(await failure(list({ cursor }))).toEqual({ status: 400, code: 'VALIDATION_FAILED' });
    }
  });

  it('is for the gym owner only', async () => {
    const { db, trainer, list } = setup();
    const stranger = db.seed.user({ name: 'Stranger' });
    expect((await failure(list({}, trainer.id))).status).toBe(403);
    expect((await failure(list({}, stranger.id))).status).toBeGreaterThanOrEqual(403);
  });
});
