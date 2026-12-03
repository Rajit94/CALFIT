import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { failure } from '../../test/support/failure.js';
import { makeDashboardDb } from '../../test/support/fake-dashboard-db.js';
import { parseWith } from '../common/validation/parse-with.js';
import { GymAccessService } from '../gyms/gym-access.service.js';
import { quietMembersQuerySchema, trendsQuerySchema } from './dashboard.schemas.js';
import { DashboardService } from './dashboard.service.js';

// 11:30 IST on Friday 4 December 2026.
const NOW = new Date('2026-12-04T06:00:00.000Z');
const day = (date: string) => new Date(`${date}T00:00:00.000Z`); // a @db.Date value
const at = (iso: string) => new Date(iso);

function setup() {
  const db = makeDashboardDb();
  const user = (name: string, over = {}) => db.seed.user({ name, ...over });
  const owner = user('Owner');
  const gym = db.seed.gym({ name: 'Iron Gym', createdById: owner.id });
  const other = db.seed.gym({ name: 'Other Gym', code: 'OTHER2' });
  const sub = db.seed.sub({ gymId: gym.id, status: 'TRIAL', trialEndsAt: at('2026-12-20T00:00:00.000Z') });
  db.seed.sub({ gymId: other.id });
  db.seed.member({ gymId: gym.id, userId: owner.id, role: 'OWNER', status: 'ACTIVE' });
  const trainer = user('Coach');
  db.seed.member({ gymId: gym.id, userId: trainer.id, role: 'TRAINER', status: 'ACTIVE', joinedAt: at('2026-12-01T05:00:00.000Z') });
  db.seed.member({ gymId: gym.id, userId: user('Old Coach').id, role: 'TRAINER', status: 'REMOVED' });

  const asha = user('Asha');
  const m1 = db.seed.member({ gymId: gym.id, userId: asha.id, status: 'ACTIVE', joinedAt: at('2026-11-30T18:30:00.000Z') }); // IST 1 Dec 00:00
  const bina = user('Bina', { avatarUrl: 'https://cdn.example/b.jpg' });
  const m2 = db.seed.member({ gymId: gym.id, userId: bina.id, status: 'ACTIVE', joinedAt: at('2026-11-30T18:29:59.000Z') }); // IST 30 Nov
  const chirag = user('Chirag');
  const m3 = db.seed.member({ gymId: gym.id, userId: chirag.id, status: 'ACTIVE', joinedAt: at('2026-10-01T05:00:00.000Z') });
  const dev = user('Dev');
  const m4 = db.seed.member({ gymId: gym.id, userId: dev.id, status: 'ACTIVE', joinedAt: at('2026-11-24T05:00:00.000Z') });
  const m5 = db.seed.member({ gymId: gym.id, status: 'ACTIVE', invitedName: 'Esha', invitedPhone: '+919800000005' });
  db.seed.member({ gymId: gym.id, status: 'INVITED', invitedName: 'Farah', invitedPhone: '+919800000006' });
  db.seed.member({ gymId: gym.id, userId: user('Gopal').id, status: 'PENDING' });
  const m8 = db.seed.member({
    gymId: gym.id, userId: user('Hari').id, status: 'REMOVED', joinedAt: at('2026-06-10T05:00:00.000Z'), removedAt: at('2026-12-02T05:00:00.000Z'),
  });
  db.seed.member({
    gymId: gym.id, userId: user('Indu').id, status: 'REMOVED', joinedAt: at('2026-07-15T05:00:00.000Z'), removedAt: at('2026-11-30T18:29:00.000Z'),
  });
  const aarav = user('Aarav');
  const m10 = db.seed.member({ gymId: gym.id, userId: aarav.id, status: 'ACTIVE', joinedAt: at('2026-11-24T09:00:00.000Z') });
  // Someone ACTIVE in the other gym only.
  db.seed.member({ gymId: other.id, userId: user('Jaya').id, status: 'ACTIVE', joinedAt: at('2026-12-02T05:00:00.000Z') });

  const checkIn = (userId: string, date: string, over = {}) => db.seed.checkIn({ gymId: gym.id, userId, checkInDate: day(date), ...over });
  checkIn(asha.id, '2026-12-04');
  checkIn(trainer.id, '2026-12-04');
  checkIn(chirag.id, '2026-12-04', { voidedAt: at('2026-12-04T05:00:00.000Z') });
  checkIn(asha.id, '2026-12-03');
  checkIn(bina.id, '2026-12-03', { voidedAt: at('2026-12-03T09:00:00.000Z') });
  checkIn(chirag.id, '2026-11-28');
  checkIn(bina.id, '2026-11-27');
  checkIn(asha.id, '2026-11-05'); // today - 29: inside the 30 days
  checkIn(asha.id, '2026-11-04'); // today - 30: outside
  db.seed.checkIn({ gymId: other.id, userId: bina.id, checkInDate: day('2026-12-02') });

  const fee = (memberId: string, dueDate: string, amount: string, amountPaid: string, status: string, gymId = gym.id) =>
    db.seed.fee({ gymId, gymMemberId: memberId, dueDate: day(dueDate), amount, amountPaid, status });
  fee(m2.id, '2026-12-03', '1000.00', '0.00', 'PENDING'); // overdue 1000
  fee(m3.id, '2026-11-24', '1500.00', '500.50', 'PARTIAL'); // overdue 999.50
  fee(m1.id, '2026-11-20', '500.00', '600.00', 'OVERDUE'); // overpaid: owes 0, not counted
  fee(m4.id, '2026-11-01', '800.00', '0.00', 'WAIVED');
  fee(m1.id, '2026-11-15', '900.00', '900.00', 'PAID');
  fee(m8.id, '2026-11-10', '700.00', '0.00', 'OVERDUE'); // a member who has left: still counted
  fee(m1.id, '2026-12-04', '800.00', '0.00', 'PENDING'); // due today
  fee(m3.id, '2026-12-10', '1200.00', '200.25', 'PARTIAL'); // due today + 6
  fee(m4.id, '2026-12-11', '650.00', '0.00', 'PENDING'); // today + 7: outside
  fee(m2.id, '2026-12-05', '300.00', '300.00', 'PENDING'); // nothing owed
  fee(m2.id, '2026-12-01', '999.00', '0.00', 'PENDING', other.id);

  const pay = (paidAt: string, amount: string, gymId = gym.id) =>
    db.seed.payment({ gymId, memberFeeId: 'fee', gymMemberId: m1.id, amount, paidAt: at(paidAt), receiptNo: 'R', recordedById: owner.id });
  pay('2026-11-30T18:30:00.000Z', '1000.00'); // IST 1 Dec 00:00
  pay('2026-12-03T10:00:00.000Z', '-200.00'); // reversal
  pay('2026-12-02T10:00:00.000Z', '0.10');
  pay('2026-12-02T11:00:00.000Z', '0.20');
  pay('2026-11-30T18:29:59.000Z', '450.00'); // IST 30 Nov
  pay('2026-07-01T00:00:00.000Z', '250.00'); // IST 1 Jul 05:30
  pay('2026-06-30T18:29:59.000Z', '100.00'); // IST 30 Jun
  pay('2026-12-02T10:00:00.000Z', '5000.00', other.id);

  db.seed.assignment({ gymId: gym.id, memberId: m1.id, status: 'ACTIVE' });
  db.seed.assignment({ gymId: gym.id, memberId: m2.id, status: 'ACTIVE' });
  db.seed.assignment({ gymId: gym.id, memberId: m3.id, status: 'ARCHIVED' });
  db.seed.assignment({ gymId: other.id, memberId: 'x', status: 'ACTIVE' });

  const service = new DashboardService(db.prisma as never, new GymAccessService(db.prisma as never));
  return { db, gym, other, sub, owner, trainer, asha, bina, dev, aarav, m1, m2, m4, m5, m10, service };
}

const badQuery = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    const err = e as { getStatus(): number; getResponse(): { code: string } };
    return { status: err.getStatus(), code: err.getResponse().code };
  }
  return null;
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('dashboard snapshot (A1)', () => {
  it('adds up members, attendance, fees, team and subscription for today and this IST month', async () => {
    const { gym, owner, service, db } = setup();
    const snap = await service.snapshot(owner.id, gym.id);
    expect(snap).toEqual({
      gymId: gym.id,
      date: '2026-12-04',
      month: '2026-12',
      members: { active: 6, invited: 1, pendingRequests: 1, joinedThisMonth: 1, leftThisMonth: 1 },
      attendance: {
        today: 2,
        last7Days: [
          { date: '2026-11-28', count: 1 },
          { date: '2026-11-29', count: 0 },
          { date: '2026-11-30', count: 0 },
          { date: '2026-12-01', count: 0 },
          { date: '2026-12-02', count: 0 },
          { date: '2026-12-03', count: 1 },
          { date: '2026-12-04', count: 2 },
        ],
        dailyAverage30: 0.2,
      },
      quietMembers: { days: 7, count: 4 },
      fees: {
        collectedThisMonth: 800.3,
        overdue: { count: 3, outstanding: 2699.5 },
        dueNext7Days: { count: 2, amount: 1799.75 },
      },
      team: { activeTrainers: 1, activePlans: 2 },
      subscription: { status: 'TRIAL', trialEndsAt: '2026-12-20T00:00:00.000Z', currentPeriodEnd: null, graceEndsAt: null },
    });
    expect(db.state.audits).toHaveLength(0); // reads are not audited
  });

  it('rounds the 30-day average to one decimal', async () => {
    const { gym, owner, service, db, asha } = setup();
    for (let i = 6; i <= 20; i += 1) db.seed.checkIn({ gymId: gym.id, userId: asha.id, checkInDate: day(`2026-11-${String(i).padStart(2, '0')}`) });
    // 6 + 15 = 21 check-ins over 30 days = 0.7
    expect((await service.snapshot(owner.id, gym.id)).attendance.dailyAverage30).toBe(0.7);
    db.seed.checkIn({ gymId: gym.id, userId: asha.id, checkInDate: day('2026-11-21') });
    expect((await service.snapshot(owner.id, gym.id)).attendance.dailyAverage30).toBe(0.7); // 22 / 30 = 0.733
    db.seed.checkIn({ gymId: gym.id, userId: asha.id, checkInDate: day('2026-11-22') });
    expect((await service.snapshot(owner.id, gym.id)).attendance.dailyAverage30).toBe(0.8); // 23 / 30 = 0.767
  });

  it('uses the IST date just after midnight IST', async () => {
    const { gym, owner, service } = setup();
    vi.setSystemTime(at('2026-12-04T18:30:00.000Z')); // 00:00 IST on 5 December
    const snap = await service.snapshot(owner.id, gym.id);
    expect([snap.date, snap.attendance.today, snap.attendance.last7Days[0]!.date]).toEqual(['2026-12-05', 0, '2026-11-29']);
    // The fee due on 4 December is now overdue; the one due on 11 December is now inside the 7 days.
    expect(snap.fees).toMatchObject({ overdue: { count: 4, outstanding: 3499.5 }, dueNext7Days: { count: 2, amount: 1649.75 } });
  });

  it('shows a missing subscription as null and the period ends when present', async () => {
    const { gym, owner, service, sub, db } = setup();
    Object.assign(sub, { status: 'GRACE', currentPeriodEnd: at('2026-12-01T00:00:00.000Z'), graceEndsAt: at('2026-12-08T00:00:00.000Z') });
    expect((await service.snapshot(owner.id, gym.id)).subscription).toEqual({
      status: 'GRACE', trialEndsAt: '2026-12-20T00:00:00.000Z', currentPeriodEnd: '2026-12-01T00:00:00.000Z', graceEndsAt: '2026-12-08T00:00:00.000Z',
    });
    db.state.subs.splice(db.state.subs.indexOf(sub), 1);
    expect((await service.snapshot(owner.id, gym.id)).subscription).toBeNull();
  });
});

describe('quiet members (A2)', () => {
  it('lists active members quiet for 7+ days: undated first, then longest quiet, then name', async () => {
    const { gym, owner, service, bina, dev, aarav, m2, m4, m5, m10 } = setup();
    const result = await service.quietMembers(owner.id, gym.id, { days: 7, limit: 50 });
    expect(result).toEqual({
      days: 7,
      nextCursor: null,
      items: [
        { memberId: m5.id, userId: null, name: 'Esha', username: null, avatarUrl: null, phone: '+919800000005', lastCheckInDate: null, joinedOn: null, daysSince: null },
        { memberId: m10.id, userId: aarav.id, name: 'Aarav', username: aarav.username, avatarUrl: null, phone: aarav.phone, lastCheckInDate: null, joinedOn: '2026-11-24', daysSince: 10 },
        { memberId: m4.id, userId: dev.id, name: 'Dev', username: dev.username, avatarUrl: null, phone: dev.phone, lastCheckInDate: null, joinedOn: '2026-11-24', daysSince: 10 },
        // Bina's voided check-in and her check-in at another gym do not count.
        { memberId: m2.id, userId: bina.id, name: 'Bina', username: bina.username, avatarUrl: 'https://cdn.example/b.jpg', phone: bina.phone, lastCheckInDate: '2026-11-27', joinedOn: '2026-11-30', daysSince: 7 },
      ],
    });
  });

  it('applies the 14 and 30 day thresholds', async () => {
    const { gym, owner, service, m5, asha, m1 } = setup();
    expect((await service.quietMembers(owner.id, gym.id, { days: 14, limit: 50 })).items.map((i) => i.memberId)).toEqual([m5.id]);
    expect((await service.quietMembers(owner.id, gym.id, { days: 30, limit: 50 })).items.map((i) => i.memberId)).toEqual([m5.id]);
    // 14 days exactly is quiet.
    vi.setSystemTime(at('2026-12-18T06:00:00.000Z'));
    const items = (await service.quietMembers(owner.id, gym.id, { days: 14, limit: 50 })).items;
    expect(items.find((i) => i.memberId === m1.id)).toMatchObject({ userId: asha.id, lastCheckInDate: '2026-12-04', daysSince: 14 });
  });

  it('pages with a cursor and refuses a bad one', async () => {
    const { gym, owner, service, m2, m4, m5, m10 } = setup();
    const first = await service.quietMembers(owner.id, gym.id, { days: 7, limit: 2 });
    expect(first.items.map((i) => i.memberId)).toEqual([m5.id, m10.id]);
    const second = await service.quietMembers(owner.id, gym.id, { days: 7, limit: 2, cursor: first.nextCursor! });
    expect([second.items.map((i) => i.memberId), second.nextCursor]).toEqual([[m4.id, m2.id], null]);
    expect(await failure(service.quietMembers(owner.id, gym.id, { days: 7, limit: 2, cursor: 'garbage!' }))).toEqual({ status: 400, code: 'VALIDATION_FAILED' });
  });

  it('validates the query', () => {
    expect(parseWith(quietMembersQuerySchema, {})).toEqual({ days: 7, limit: 50 });
    expect(parseWith(quietMembersQuerySchema, { days: '14', limit: '5' })).toEqual({ days: 14, limit: 5 });
    expect(parseWith(quietMembersQuerySchema, { days: '30' }).days).toBe(30);
    for (const days of ['10', '0', 'abc', '', '7.5']) {
      expect([days, badQuery(() => parseWith(quietMembersQuerySchema, { days }))]).toEqual([days, { status: 400, code: 'VALIDATION_FAILED' }]);
    }
    for (const limit of ['0', '101', '2.5']) {
      expect(badQuery(() => parseWith(quietMembersQuerySchema, { limit }))).toEqual({ status: 400, code: 'VALIDATION_FAILED' });
    }
  });
});

describe('trends (A3)', () => {
  it('gives joined, left and net collected per IST month, oldest first', async () => {
    const { gym, owner, service } = setup();
    expect(await service.trends(owner.id, gym.id, { months: 6 })).toEqual({
      months: [
        { month: '2026-07', joined: 1, left: 0, collected: 250 },
        { month: '2026-08', joined: 0, left: 0, collected: 0 },
        { month: '2026-09', joined: 0, left: 0, collected: 0 },
        { month: '2026-10', joined: 1, left: 0, collected: 0 },
        { month: '2026-11', joined: 3, left: 1, collected: 450 },
        { month: '2026-12', joined: 1, left: 1, collected: 800.3 },
      ],
    });
    const year = (await service.trends(owner.id, gym.id, { months: 12 })).months;
    expect(year).toHaveLength(12);
    expect(year[0]).toEqual({ month: '2026-01', joined: 0, left: 0, collected: 0 });
    expect(year[5]).toEqual({ month: '2026-06', joined: 1, left: 0, collected: 100 });
  });

  it('crosses the year end', async () => {
    const { gym, owner, service } = setup();
    vi.setSystemTime(at('2027-01-02T06:00:00.000Z'));
    const months = (await service.trends(owner.id, gym.id, { months: 6 })).months.map((m) => m.month);
    expect(months).toEqual(['2026-08', '2026-09', '2026-10', '2026-11', '2026-12', '2027-01']);
  });

  it('validates the query', () => {
    expect(parseWith(trendsQuerySchema, {})).toEqual({ months: 6 });
    expect(parseWith(trendsQuerySchema, { months: '12' })).toEqual({ months: 12 });
    for (const months of ['3', '24', 'x']) {
      expect(badQuery(() => parseWith(trendsQuerySchema, { months }))).toEqual({ status: 400, code: 'VALIDATION_FAILED' });
    }
  });
});

describe('dashboard access', () => {
  it('is for the owner only and keeps working in read-only and suspended gyms', async () => {
    const { db, gym, owner, trainer, asha, sub, service } = setup();
    const calls = (userId: string, gymId = gym.id) => [
      service.snapshot(userId, gymId),
      service.quietMembers(userId, gymId, { days: 7, limit: 50 }),
      service.trends(userId, gymId, { months: 6 }),
    ];
    for (const call of [...calls(trainer.id), ...calls(asha.id)]) expect(await failure(call)).toEqual({ status: 403, code: 'GYM_FORBIDDEN' });
    for (const call of [...calls(db.seed.user().id), ...calls(owner.id, 'not-a-uuid')]) {
      expect(await failure(call)).toEqual({ status: 404, code: 'GYM_NOT_FOUND' });
    }
    sub.status = 'READ_ONLY';
    gym.status = 'SUSPENDED';
    for (const call of calls(owner.id)) await call;
    expect(db.state.audits).toHaveLength(0);
  });
});
