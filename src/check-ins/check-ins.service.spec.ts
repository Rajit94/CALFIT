import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { failure } from '../../test/support/failure.js';
import { makeCheckInDb } from '../../test/support/fake-checkin-db.js';
import type { Row } from '../../test/support/fake-gym-db.js';
import { addDays } from '../common/date-only.js';
import { GymAccessService } from '../gyms/gym-access.service.js';
import { CheckInsService } from './check-ins.service.js';
import { qrWindow, signQrToken } from './qr-token.js';
import { StreakConfigService } from './streak-config.js';
import { StreakService } from './streak.service.js';

const DAY1 = '2026-11-02'; // a Monday
const day = (n: number) => addDays(DAY1, n - 1); // day(1) = DAY1
const at = (date: string, istTime = '10:30:00') => {
  const [h, m, s] = istTime.split(':').map(Number) as [number, number, number];
  return new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), h - 5, m - 30, s));
};
const GYM_POINT = { latitude: 23.1815, longitude: 79.9864 };

function setup() {
  const db = makeCheckInDb();
  db.seed.badges();
  db.state.config.push({ key: 'streak.rest_day', value: { windowDays: 7, allowed: 1 } });
  const owner = db.seed.user({ name: 'Owner' });
  const gym = db.seed.gym({ code: 'GYMAAA', createdById: owner.id, qrSecret: 'secret-a', checkInRadiusM: 150, ...GYM_POINT });
  const sub = db.seed.sub({ gymId: gym.id, status: 'TRIAL' });
  db.seed.member({ gymId: gym.id, userId: owner.id, role: 'OWNER', status: 'ACTIVE' });
  const member = db.seed.user({ name: 'Asha Rao' });
  const memberRow = db.seed.member({
    gymId: gym.id, userId: member.id, role: 'MEMBER', status: 'ACTIVE', joinedAt: new Date('2026-10-01T00:00:00.000Z'),
  });

  const access = new GymAccessService(db.prisma as never);
  const streaks = new StreakService(db.prisma as never, new StreakConfigService(db.prisma as never));
  const service = new CheckInsService(db.prisma as never, access, streaks);

  const token = (g: Row = gym, ms = Date.now()) => signQrToken(g.qrSecret, g.id, qrWindow(ms));
  const body = (over: Row = {}) => ({ token: token(), ...GYM_POINT, accuracyM: 10, ...over }) as never;
  const scan = (userId = member.id, g: Row = gym, over: Row = {}) =>
    service.checkIn(userId, g.id, { token: token(g), ...GYM_POINT, accuracyM: 10, ...over } as never);
  // A QR check-in by the member on the given IST day.
  const scanOn = async (date: string, userId = member.id, g: Row = gym) => {
    vi.setSystemTime(at(date));
    return scan(userId, g);
  };
  const streakRow = (userId = member.id) => db.state.streaks.find((s) => s.userId === userId);
  const eventsOf = (userId = member.id) =>
    db.state.events
      .filter((e) => e.userId === userId)
      .map((e) => `${e.type}@${e.eventDate.toISOString().slice(0, 10)}:${e.streakAfter}`)
      .sort();

  return { db, owner, gym, sub, member, memberRow, access, streaks, service, token, body, scan, scanOn, streakRow, eventsOf };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(at(DAY1));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('QR for the gym screen', () => {
  it('gives the owner the current token and never the secret', async () => {
    const { owner, gym, service } = setup();
    const qr = await service.qr(owner.id, gym.id);
    expect(qr).toMatchObject({ gymId: gym.id, refreshAfterSeconds: 60 });
    expect(qr.qrPayload).toContain(`gym=${gym.id}`);
    expect(JSON.stringify(qr)).not.toContain('secret-a');
  });

  it('is for owners only, works when read-only and is refused when suspended', async () => {
    const { db, owner, member, gym, sub, service } = setup();
    expect(await failure(service.qr(member.id, gym.id))).toEqual({ status: 403, code: 'GYM_FORBIDDEN' });
    expect(await failure(service.qr(db.seed.user().id, gym.id))).toEqual({ status: 404, code: 'GYM_NOT_FOUND' });
    sub.status = 'READ_ONLY';
    await expect(service.qr(owner.id, gym.id)).resolves.toBeDefined();
    gym.status = 'SUSPENDED';
    expect(await failure(service.qr(owner.id, gym.id))).toEqual({ status: 403, code: 'GYM_SUSPENDED' });
  });
});

describe('member check-in', () => {
  it('records today, keeps only the distance, starts the streak and takes the row lock first', async () => {
    const { db, member, gym, scan, streakRow, eventsOf } = setup();
    const result = await scan();

    expect(result.checkIn).toEqual({
      checkInId: expect.any(String), gymId: gym.id, date: DAY1, checkedInAt: at(DAY1).toISOString(),
      source: 'QR', distanceM: 0, voided: false,
    });
    expect(db.state.checkIns[0]).toMatchObject({ latitude: null, longitude: null, distanceM: 0, markedById: null });
    expect(streakRow()).toMatchObject({ currentStreak: 1, longestStreak: 1, totalCheckIns: 1 });
    expect(eventsOf()).toEqual([`RESET@${DAY1}:1`]);
    expect(result.streak).toMatchObject({ status: 'CHECKED_IN_TODAY', currentStreak: 1, checkedInToday: true });
    expect(db.control.rawCalls[0]).toContain('ON CONFLICT ("userId") DO NOTHING');
    expect(db.control.rawCalls[1]).toContain('FOR UPDATE');
    expect(db.state.audits).toHaveLength(0); // member scans are recorded in check_ins only
    expect(JSON.stringify(result)).not.toMatch(/23\.1815|79\.9864/);
    expect(member.id).toBe(db.state.checkIns[0]!.userId);
  });

  it('refuses bad tokens, poor or far locations, and the wrong people, before writing anything', async () => {
    const { db, owner, member, gym, service, body, token } = setup();
    const otherGym = db.seed.gym({ code: 'GYMBBB', qrSecret: 'secret-b', ...GYM_POINT });
    const twoWindowsAgo = Date.now() - 120_000;
    const cases: Array<[Promise<unknown>, number, string]> = [
      [service.checkIn(member.id, gym.id, body({ token: token(gym, twoWindowsAgo) })), 400, 'CHECKIN_TOKEN_EXPIRED'],
      [service.checkIn(member.id, gym.id, body({ token: token(otherGym) })), 400, 'CHECKIN_TOKEN_INVALID'],
      [service.checkIn(member.id, gym.id, body({ token: 'v1.1.abc' })), 400, 'CHECKIN_TOKEN_INVALID'],
      [service.checkIn(member.id, gym.id, body({ accuracyM: 101 })), 400, 'CHECKIN_LOCATION_INACCURATE'],
      [service.checkIn(member.id, gym.id, body({ latitude: 23.1815 + 200 / 111195 })), 400, 'CHECKIN_TOO_FAR'],
      [service.checkIn(owner.id, gym.id, body()), 404, 'MEMBERSHIP_NOT_FOUND'],
      [service.checkIn(db.seed.user().id, gym.id, body()), 404, 'GYM_NOT_FOUND'],
    ];
    for (const [call, status, code] of cases) expect([code, await failure(call)]).toEqual([code, { status, code }]);
    expect(db.state.checkIns).toHaveLength(0);
    expect(db.state.streaks).toHaveLength(0);
  });

  it('accepts the previous token window and a location exactly at the radius', async () => {
    const { member, gym, service, body, token } = setup();
    const result = await service.checkIn(
      member.id,
      gym.id,
      body({ token: token(gym, Date.now() - 60_000), latitude: 23.1815 + 150 / 111195, accuracyM: 100 }),
    );
    expect(result.checkIn.distanceM).toBe(150);
  });

  it('follows the radius the owner set: in at the limit, out one metre beyond it', async () => {
    for (const radius of [120, 150]) {
      const { member, gym, service, body } = setup();
      gym.checkInRadiusM = radius;
      const from = (metres: number) => service.checkIn(member.id, gym.id, body({ latitude: 23.1815 + metres / 111195 }));
      expect(await failure(from(radius + 1))).toEqual({ status: 400, code: 'CHECKIN_TOO_FAR' });
      expect((await from(radius)).checkIn.distanceM).toBe(radius);
    }
  });

  it('needs a finished profile; works in read-only gyms; is refused in suspended gyms', async () => {
    const { member, gym, sub, scan } = setup();
    member.profileCompletedAt = null;
    expect(await failure(scan())).toEqual({ status: 409, code: 'PROFILE_NOT_COMPLETED' });
    member.profileCompletedAt = new Date('2026-10-01T00:00:00.000Z');
    sub.status = 'READ_ONLY';
    await expect(scan()).resolves.toBeDefined();
    gym.status = 'SUSPENDED';
    expect(await failure(scan())).toEqual({ status: 403, code: 'GYM_SUSPENDED' });
  });

  it('allows one valid check-in per person per day, across gyms', async () => {
    const { db, member, gym, scan } = setup();
    const gymB = db.seed.gym({ code: 'GYMBBB', qrSecret: 'secret-b', checkInRadiusM: 150, ...GYM_POINT });
    db.seed.sub({ gymId: gymB.id });
    db.seed.member({ gymId: gymB.id, userId: member.id, role: 'MEMBER', status: 'ACTIVE', joinedAt: new Date('2026-10-01T00:00:00.000Z') });
    await scan();
    expect(await failure(scan())).toEqual({ status: 409, code: 'ALREADY_CHECKED_IN_TODAY' });
    expect(await failure(scan(member.id, gymB))).toEqual({ status: 409, code: 'ALREADY_CHECKED_IN_TODAY' });
    expect(db.state.checkIns).toHaveLength(1);
    expect(gym.id).toBe(db.state.checkIns[0]!.gymId);
  });
});

describe('streak rules through the service', () => {
  it('counts days, forgives one missed day per 7, and starts again after that', async () => {
    const { scanOn, streakRow, eventsOf } = setup();
    await scanOn(day(1));
    await scanOn(day(2));
    await scanOn(day(4)); // day 3 forgiven
    expect(streakRow()).toMatchObject({ currentStreak: 3, lastRestDayUsedOn: new Date(`${day(3)}T00:00:00.000Z`) });
    await scanOn(day(6)); // day 5 missed, only 2 days after the rest day
    expect(streakRow()).toMatchObject({ currentStreak: 1, longestStreak: 3, totalCheckIns: 4 });
    expect(eventsOf()).toContain(`REST_DAY_USED@${day(3)}:3`);
    expect(eventsOf()).toContain(`RESET@${day(6)}:1`);
  });

  it('awards a badge once, when the streak reaches it', async () => {
    const { db, scanOn } = setup();
    let last;
    for (let n = 1; n <= 7; n += 1) last = await scanOn(day(n));
    expect(last!.newBadges.map((b) => b.code)).toEqual(['STREAK_7']);
    expect(last!.streak.badges.map((b) => b.code)).toEqual(['STREAK_7']);
    expect(last!.streak.nextBadge).toMatchObject({ code: 'STREAK_14', daysToGo: 7 });
    expect((await scanOn(day(8))).newBadges).toEqual([]);
    expect(db.state.userBadges).toHaveLength(1);
  });

  it('excuses a day only when every gym of the person is on holiday', async () => {
    const { db, member, gym, scanOn, streakRow } = setup();
    const gymB = db.seed.gym({ code: 'GYMBBB', qrSecret: 'secret-b', checkInRadiusM: 150, ...GYM_POINT });
    db.seed.sub({ gymId: gymB.id });
    db.seed.member({ gymId: gymB.id, userId: member.id, role: 'MEMBER', status: 'ACTIVE', joinedAt: new Date('2026-10-01T00:00:00.000Z') });

    db.seed.holiday(gym.id, day(2)); // gym A only: day 2 is missed and uses the rest day
    await scanOn(day(1));
    await scanOn(day(3));
    expect(streakRow()).toMatchObject({ currentStreak: 2, lastRestDayUsedOn: new Date(`${day(2)}T00:00:00.000Z`) });

    db.seed.holiday(gym.id, day(11)); // both gyms: day 11 is excused, the rest day is not needed
    db.seed.holiday(gymB.id, day(11));
    await scanOn(day(10), member.id, gymB); // days 4-9 missed: starts again
    await scanOn(day(12));
    expect(streakRow()).toMatchObject({ currentStreak: 2, lastRestDayUsedOn: new Date(`${day(2)}T00:00:00.000Z`) });
  });

  it('ignores a gym joined after the missed day, and excuses nothing for a person with no gyms', async () => {
    const { db, member, gym, memberRow, scanOn, streakRow, streaks } = setup();
    const gymB = db.seed.gym({ code: 'GYMBBB', qrSecret: 'secret-b', checkInRadiusM: 150, ...GYM_POINT });
    db.seed.sub({ gymId: gymB.id });
    db.seed.member({ gymId: gymB.id, userId: member.id, role: 'MEMBER', status: 'ACTIVE', joinedAt: at(day(3)) });
    db.seed.holiday(gym.id, day(2));
    await scanOn(day(1));
    await scanOn(day(3));
    expect(streakRow()).toMatchObject({ currentStreak: 2, lastRestDayUsedOn: null }); // B did not count on day 2

    memberRow.status = 'REMOVED';
    db.state.members.find((m) => m.gymId === gymB.id && m.userId === member.id)!.status = 'REMOVED';
    db.seed.holiday(gym.id, day(4));
    db.seed.holiday(gym.id, day(5));
    vi.setSystemTime(at(day(6)));
    expect((await streaks.myStreak(member.id)).status).toBe('BROKEN');
  });

  it('can turn rest days off through app_config, and falls back to the default for a bad value', async () => {
    const { db, scanOn, streakRow } = setup();
    db.state.config[0]!.value = { windowDays: 7, allowed: 0 };
    await scanOn(day(1));
    await scanOn(day(3));
    expect(streakRow()!.currentStreak).toBe(1);
    db.state.config[0]!.value = { windowDays: 7, allowed: 5 }; // not supported by the schema: default used
    await scanOn(day(5));
    expect(streakRow()!.currentStreak).toBe(2);
  });
});

describe('concurrency, rollback and retry', () => {
  it('takes the check-in time after the lock: a scan started before IST midnight lands on the new day', async () => {
    const { db, scan } = setup();
    vi.setSystemTime(at(day(1), '23:59:59'));
    const raw = db.models.$queryRaw;
    const lockThenWait = async (strings: TemplateStringsArray, ...values: unknown[]) => {
      vi.setSystemTime(at(day(2), '00:00:01')); // the lock was held by another request across midnight
      return raw(strings, ...values);
    };
    Object.assign(db.models, { $queryRaw: lockThenWait });

    const result = await scan(); // the token was issued and checked before midnight
    expect(result.checkIn.date).toBe(day(2));
    expect(result.checkIn.checkedInAt).toBe(at(day(2), '00:00:01').toISOString());
  });

  it('counts check-ins on both sides of IST midnight as two days', async () => {
    const { scan, streakRow } = setup();
    vi.setSystemTime(at(day(1), '23:59:59'));
    await scan();
    vi.setSystemTime(at(day(2), '00:00:00'));
    await scan();
    expect(streakRow()).toMatchObject({ currentStreak: 2, totalCheckIns: 2 });
  });

  it('runs the whole transaction again after a lost race, then gives up with CHECKIN_RETRY', async () => {
    const { db, scan } = setup();
    db.control.failTransactions.push('P2034');
    await expect(scan()).resolves.toBeDefined();
    expect(db.control.transactions).toBe(2);
    expect(db.state.checkIns).toHaveLength(1);

    vi.setSystemTime(at(day(2)));
    db.control.transactions = 0;
    db.control.failTransactions.push('P2034', 'P2028', 'P2034');
    expect(await failure(scan())).toEqual({ status: 409, code: 'CHECKIN_RETRY' });
    expect(db.control.transactions).toBe(3);
    expect(db.state.checkIns).toHaveLength(1);
  });

  it('does not retry other errors', async () => {
    const { db, scan } = setup();
    db.control.failTransactions.push('P2003');
    await expect(scan()).rejects.toThrow('P2003');
    expect(db.control.transactions).toBe(1);
  });

  it('rolls everything back, including a new streak row, when the unique index catches a second check-in', async () => {
    const { db, member, gym, scan } = setup();
    db.state.checkIns.push({
      id: 'existing', userId: member.id, gymId: gym.id, checkInDate: new Date(`${DAY1}T00:00:00.000Z`),
      checkedInAt: at(DAY1), source: 'MANUAL', distanceM: null, voidedAt: null,
    });
    const findFirst = db.models.checkIn.findFirst;
    Object.assign(db.models.checkIn, { findFirst: async () => null }); // as if the pre-check raced
    expect(await failure(scan())).toEqual({ status: 409, code: 'ALREADY_CHECKED_IN_TODAY' });
    Object.assign(db.models.checkIn, { findFirst });
    expect(db.state.streaks).toHaveLength(0);
    expect(db.state.checkIns).toHaveLength(1);
    expect(db.state.events).toHaveLength(0);
  });
});

describe('owner: mark present', () => {
  it('records a manual check-in for today with an audit entry', async () => {
    const { db, owner, gym, memberRow, service } = setup();
    const result = await service.markPresent(owner.id, gym.id, memberRow.id, '1.2.3.4');
    expect(result.checkIn).toMatchObject({ source: 'MANUAL', date: DAY1, distanceM: null });
    expect(db.state.checkIns[0]).toMatchObject({ markedById: owner.id, source: 'MANUAL' });
    expect(db.state.audits).toEqual([
      expect.objectContaining({
        action: 'check_in.manual', actorId: owner.id, gymId: gym.id, entityType: 'check_in', entityId: result.checkIn.checkInId,
        metadata: { checkInDate: DAY1 }, ip: '1.2.3.4',
      }),
    ]);
    expect(Object.keys(db.state.audits[0]!.metadata)).toEqual(['checkInDate']); // nothing beyond the agreed field
    expect(result.streak.currentStreak).toBe(1);
  });

  it('is refused for inactive or unknown members, twice in a day, and in read-only gyms', async () => {
    const { db, owner, gym, sub, memberRow, service } = setup();
    const invited = db.seed.member({ gymId: gym.id, invitedPhone: '+919000000001', status: 'INVITED' });
    expect(await failure(service.markPresent(owner.id, gym.id, invited.id, undefined))).toEqual({ status: 409, code: 'MEMBER_NOT_ACTIVE' });
    expect(await failure(service.markPresent(owner.id, gym.id, 'nope', undefined))).toEqual({ status: 404, code: 'MEMBER_NOT_FOUND' });
    await service.markPresent(owner.id, gym.id, memberRow.id, undefined);
    expect(await failure(service.markPresent(owner.id, gym.id, memberRow.id, undefined))).toEqual({ status: 409, code: 'ALREADY_CHECKED_IN_TODAY' });
    sub.status = 'READ_ONLY';
    expect(await failure(service.markPresent(owner.id, gym.id, memberRow.id, undefined))).toEqual({ status: 403, code: 'GYM_READ_ONLY' });
    expect(db.state.audits).toHaveLength(1);
  });
});

describe('owner: void', () => {
  it('voids a check-in, recalculates the streak from the stored events and logs it without the reason', async () => {
    const { db, owner, gym, service, scanOn, streakRow, eventsOf } = setup();
    await scanOn(day(1));
    const middle = await scanOn(day(2));
    await scanOn(day(3));
    vi.setSystemTime(at(day(4)));

    const result = await service.voidCheckIn(owner.id, gym.id, middle.checkIn.checkInId, 'Scanned from outside', '1.2.3.4');

    expect(result.checkIn).toMatchObject({ voided: true, date: day(2) });
    expect(db.state.checkIns.find((c) => c.id === middle.checkIn.checkInId)).toMatchObject({
      voidReason: 'Scanned from outside', voidedById: owner.id,
    });
    expect(streakRow()).toMatchObject({ currentStreak: 2, longestStreak: 2, totalCheckIns: 2 });
    expect(eventsOf()).toEqual([`INCREMENT@${day(3)}:2`, `RECALCULATED@${day(2)}:2`, `REST_DAY_USED@${day(2)}:2`, `RESET@${day(1)}:1`].sort());
    const audit = db.state.audits.find((a) => a.action === 'check_in.voided')!;
    expect(audit.metadata).toEqual({ checkInDate: day(2), source: 'QR' });
    expect(result.streak).toMatchObject({ status: 'ALIVE', currentStreak: 2 });
  });

  it('removes badges above the recalculated longest streak', async () => {
    const { db, owner, gym, service, scanOn, streakRow } = setup();
    const scans = [];
    for (let n = 1; n <= 7; n += 1) scans.push(await scanOn(day(n)));
    expect(db.state.userBadges).toHaveLength(1);
    await service.voidCheckIn(owner.id, gym.id, scans[6]!.checkIn.checkInId, 'Not really here', undefined);
    expect(streakRow()).toMatchObject({ currentStreak: 6, longestStreak: 6 });
    expect(db.state.userBadges).toHaveLength(0);
  });

  it('allows today and the previous 7 days only, once, for this gym\'s check-ins, when writable', async () => {
    const { db, owner, gym, sub, service, scanOn } = setup();
    const old = await scanOn(day(1));
    const recent = await scanOn(day(2));
    vi.setSystemTime(at(day(10))); // day 2 is 8 days ago, day 3 would be 7
    expect(await failure(service.voidCheckIn(owner.id, gym.id, recent.checkIn.checkInId, 'Too late now', undefined))).toEqual({
      status: 409, code: 'CHECKIN_VOID_WINDOW_PASSED',
    });
    vi.setSystemTime(at(day(9)));
    await service.voidCheckIn(owner.id, gym.id, recent.checkIn.checkInId, 'Mistake', undefined);
    expect(await failure(service.voidCheckIn(owner.id, gym.id, recent.checkIn.checkInId, 'Again', undefined))).toEqual({
      status: 409, code: 'CHECKIN_ALREADY_VOIDED',
    });
    const otherGym = db.seed.gym({ code: 'GYMCCC' });
    db.seed.sub({ gymId: otherGym.id });
    db.seed.member({ gymId: otherGym.id, userId: owner.id, role: 'OWNER', status: 'ACTIVE' });
    expect(await failure(service.voidCheckIn(owner.id, otherGym.id, old.checkIn.checkInId, 'Wrong gym', undefined))).toEqual({
      status: 404, code: 'CHECKIN_NOT_FOUND',
    });
    sub.status = 'READ_ONLY';
    expect(await failure(service.voidCheckIn(owner.id, gym.id, old.checkIn.checkInId, 'Read only', undefined))).toEqual({
      status: 403, code: 'GYM_READ_ONLY',
    });
  });
});

describe('reading', () => {
  it('my streak: NONE, CHECKED_IN_TODAY, ALIVE with a pending rest day, then BROKEN with longest kept', async () => {
    const { member, streaks, scanOn } = setup();
    expect(await streaks.myStreak(member.id)).toMatchObject({ status: 'NONE', currentStreak: 0, nextBadge: { code: 'STREAK_7', daysToGo: 7 } });
    await scanOn(day(1));
    await scanOn(day(2));
    vi.setSystemTime(at(day(3)));
    expect(await streaks.myStreak(member.id)).toMatchObject({ status: 'ALIVE', currentStreak: 2, restDay: { enabled: true, pending: false } });
    vi.setSystemTime(at(day(4)));
    expect(await streaks.myStreak(member.id)).toMatchObject({ status: 'ALIVE', currentStreak: 2, restDay: { pending: true } });
    vi.setSystemTime(at(day(5)));
    expect(await streaks.myStreak(member.id)).toMatchObject({
      status: 'BROKEN', currentStreak: 0, longestStreak: 2, totalCheckIns: 2, streakStartDate: null, lastCheckInDate: day(2),
    });
  });

  it('attendance: names for one day, no locations; validates the date', async () => {
    const { owner, member, memberRow, gym, service, scanOn } = setup();
    await scanOn(day(1));
    const list = await service.attendance(owner.id, gym.id, { date: day(1), limit: 50 } as never);
    expect(list.items).toEqual([
      expect.objectContaining({ memberId: memberRow.id, userId: member.id, name: 'Asha Rao', source: 'QR', distanceM: 0, voided: false }),
    ]);
    expect(Object.keys(list.items[0]!)).not.toContain('latitude');
    expect(await failure(service.attendance(owner.id, gym.id, { date: day(2), limit: 50 } as never))).toEqual({ status: 400, code: 'VALIDATION_FAILED' });
    expect(await failure(service.attendance(owner.id, gym.id, { date: addDays(day(1), -91), limit: 50 } as never))).toEqual({ status: 400, code: 'VALIDATION_FAILED' });
    expect(await failure(service.attendance(member.id, gym.id, { limit: 50 } as never))).toEqual({ status: 403, code: 'GYM_FORBIDDEN' });
  });

  it('my check-ins: every gym, newest first, paged', async () => {
    const { member, service, scanOn } = setup();
    await scanOn(day(1));
    await scanOn(day(2));
    const first = await service.myCheckIns(member.id, { limit: 1 } as never);
    expect(first.items.map((i) => i.date)).toEqual([day(2)]);
    const second = await service.myCheckIns(member.id, { limit: 1, cursor: first.nextCursor } as never);
    expect([second.items.map((i) => i.date), second.nextCursor]).toEqual([[day(1)], null]);
  });
});
