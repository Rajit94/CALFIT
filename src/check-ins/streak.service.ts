import { Injectable } from '@nestjs/common';
import { addDays } from '../common/date-only.js';
import { fromDateOnly, istDateString, toDateOnly } from '../common/profile/age.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { checkInRetry, alreadyCheckedInToday } from './check-in-errors.js';
import { STREAK_TX_ATTEMPTS, STREAK_TX_OPTIONS } from './check-ins.constants.js';
import { StreakConfigService } from './streak-config.js';
import {
  EMPTY_STREAK,
  applyCheckIn,
  badgesToAward,
  badgesToRemove,
  holidayRule,
  recalculate,
  viewStreak,
} from './streak-engine.js';
import type { EngineEvent, IsExcused, RestDayConfig, StoredEvent, StreakState, StreakStatus } from './streak-engine.js';

// The table delegates a streak change uses. Both the normal client and an interactive transaction client have them.
export type StreakDb = Pick<
  PrismaService,
  'checkIn' | 'streak' | 'streakEvent' | 'badge' | 'userBadge' | 'gymMember' | 'gymHoliday' | 'auditLog' | '$executeRaw' | '$queryRaw'
>;

export interface BadgeView {
  code: string;
  name: string;
  description: string | null;
  threshold: number;
}

export interface CheckInRecord {
  id: string;
  userId: string;
  gymId: string;
  checkInDate: Date;
  checkedInAt: Date;
  source: string;
  distanceM: number | null;
  voidedAt: Date | null;
}

export interface MyStreak {
  status: StreakStatus;
  currentStreak: number;
  longestStreak: number;
  totalCheckIns: number;
  lastCheckInDate: string | null;
  streakStartDate: string | null; // only while the streak is alive
  checkedInToday: boolean;
  restDay: { enabled: boolean; pending: boolean; availableFrom: string | null };
  badges: Array<BadgeView & { awardedAt: string }>;
  nextBadge: (BadgeView & { daysToGo: number }) | null;
}

const CHECK_IN_SELECT = {
  id: true,
  userId: true,
  gymId: true,
  checkInDate: true,
  checkedInAt: true,
  source: true,
  distanceM: true,
  voidedAt: true,
} as const;

const BADGE_SELECT = { id: true, code: true, name: true, description: true, streakThreshold: true } as const;

// P2034: write conflict or deadlock. P2028: the transaction could not start in time, timed out or was closed.
function isRetryable(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return (
    error instanceof Error &&
    error.name === 'PrismaClientKnownRequestError' &&
    (code === 'P2034' || code === 'P2028')
  );
}

const dateOrNull = (d: Date | null): string | null => (d ? toDateOnly(d) : null);
const toDate = (d: string | null): Date | null => (d ? fromDateOnly(d) : null);
const badgeView = (b: { code: string; name: string; description: string | null; streakThreshold: number }): BadgeView => ({
  code: b.code,
  name: b.name,
  description: b.description,
  threshold: b.streakThreshold,
});

@Injectable()
export class StreakService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: StreakConfigService,
  ) {}

  restDayConfig(): Promise<RestDayConfig> {
    return this.config.restDay();
  }

  // Runs `work` in one interactive transaction that holds the person's streak row lock:
  //   1. INSERT ... ON CONFLICT DO NOTHING creates the row the first time; a concurrent creator simply does nothing.
  //   2. SELECT ... FOR UPDATE locks it, so every change to this person's streak runs one at a time.
  // `now` is taken AFTER the lock, so the check-in day and time always come from one instant.
  // Anything thrown rolls the whole transaction back. Lost races (P2034, P2028) run the whole transaction again,
  // from fresh reads, up to 3 times, then CHECKIN_RETRY. Each transaction locks one row only: no deadlock cycle.
  async withUserLock<T>(userId: string, work: (tx: StreakDb, now: Date) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`INSERT INTO "streaks" ("userId", "updatedAt") VALUES (${userId}::uuid, now()) ON CONFLICT ("userId") DO NOTHING`;
          await tx.$queryRaw`SELECT "userId" FROM "streaks" WHERE "userId" = ${userId}::uuid FOR UPDATE`;
          return work(tx, new Date());
        }, STREAK_TX_OPTIONS);
      } catch (error) {
        if (!isRetryable(error)) throw error;
        if (attempt >= STREAK_TX_ATTEMPTS) throw checkInRetry();
      }
    }
  }

  // Records one check-in for today (IST, from `now`) and moves the streak on. Must run inside withUserLock.
  async recordCheckIn(
    tx: StreakDb,
    input: { userId: string; gymId: string; source: 'QR' | 'MANUAL'; distanceM: number | null; markedById: string | null },
    now: Date,
    config: RestDayConfig,
  ): Promise<{ checkIn: CheckInRecord; state: StreakState; newBadges: BadgeView[] }> {
    const today = istDateString(now);
    const existing = await tx.checkIn.findFirst({
      where: { userId: input.userId, checkInDate: fromDateOnly(today), voidedAt: null },
      select: { id: true },
    });
    if (existing) throw alreadyCheckedInToday();

    // The one-valid-check-in-per-day unique index stays the database's own backstop.
    const checkIn = await tx.checkIn.create({
      data: {
        userId: input.userId,
        gymId: input.gymId,
        checkInDate: fromDateOnly(today),
        checkedInAt: now,
        source: input.source,
        latitude: null, // coordinates are never stored; only the distance is kept
        longitude: null,
        distanceM: input.distanceM,
        markedById: input.markedById,
      },
      select: CHECK_IN_SELECT,
    });

    const state = await this.loadState(tx, input.userId);
    if (state.lastCheckIn !== null && state.lastCheckIn >= today) {
      throw new Error('Streak state is ahead of the check-in day');
    }
    const excused = state.lastCheckIn ? await this.excusedBetween(tx, input.userId, state.lastCheckIn, today) : () => false;
    const step = applyCheckIn(state, today, excused, config);

    await this.saveState(tx, input.userId, step.state);
    await this.writeEvents(tx, input.userId, step.events);
    const newBadges = await this.award(tx, input.userId, step.state.current);
    return { checkIn, state: step.state, newBadges };
  }

  // After a check-in on `voidedDay` was voided (inside the same locked transaction): rebuild the state before that
  // day from the stored events, replay the remaining check-ins, replace the derived events, log RECALCULATED and
  // remove badges above the new longest.
  async recalculateAfterVoid(
    tx: StreakDb,
    userId: string,
    voidedDay: string,
    today: string,
    config: RestDayConfig,
  ): Promise<StreakState> {
    const rows = await tx.checkIn.findMany({
      where: { userId, voidedAt: null },
      select: { checkInDate: true },
      orderBy: { checkInDate: 'asc' },
    });
    const days = rows.map((r) => toDateOnly(r.checkInDate));
    const stored = await tx.streakEvent.findMany({
      where: { userId },
      select: { type: true, eventDate: true, streakAfter: true },
    });
    const events: StoredEvent[] = stored.map((e) => ({ type: e.type, eventDate: toDateOnly(e.eventDate), streakAfter: e.streakAfter }));

    const first = days[0] !== undefined && days[0] < voidedDay ? days[0] : voidedDay;
    const excused = await this.excusedBetween(tx, userId, addDays(first, -1), addDays(today, 1));
    const result = recalculate(voidedDay, days, events, excused, config);

    await tx.streakEvent.deleteMany({
      where: { userId, type: { in: ['INCREMENT', 'RESET'] }, eventDate: { gte: fromDateOnly(result.runEventsFrom) } },
    });
    await tx.streakEvent.deleteMany({
      where: {
        userId,
        type: 'REST_DAY_USED',
        ...(result.restEventsAfter ? { eventDate: { gt: fromDateOnly(result.restEventsAfter) } } : {}),
      },
    });
    await this.writeEvents(tx, userId, result.events);
    await tx.streakEvent.upsert({
      where: { userId_eventDate_type: { userId, eventDate: fromDateOnly(voidedDay), type: 'RECALCULATED' } },
      create: {
        userId,
        type: 'RECALCULATED',
        eventDate: fromDateOnly(voidedDay),
        streakAfter: result.state.current,
        note: 'Check-in voided',
      },
      update: { streakAfter: result.state.current, note: 'Check-in voided' },
    });
    await this.saveState(tx, userId, result.state);

    const badges = await tx.badge.findMany({ select: { id: true, streakThreshold: true } });
    const owned = await tx.userBadge.findMany({ where: { userId }, select: { badgeId: true } });
    const remove = badgesToRemove(result.state.longest, badges, new Set(owned.map((o) => o.badgeId)));
    if (remove.length > 0) await tx.userBadge.deleteMany({ where: { userId, badgeId: { in: remove } } });
    return result.state;
  }

  // The person's streak as it stands today. Reads only.
  async myStreak(userId: string): Promise<MyStreak> {
    const today = istDateString();
    const config = await this.config.restDay();
    const state = await this.loadState(this.prisma, userId);
    const excused = state.lastCheckIn ? await this.excusedBetween(this.prisma, userId, state.lastCheckIn, today) : () => false;
    const view = viewStreak(state, today, excused, config);

    const [badges, owned] = await Promise.all([
      this.prisma.badge.findMany({ select: BADGE_SELECT, orderBy: { streakThreshold: 'asc' } }),
      this.prisma.userBadge.findMany({ where: { userId }, select: { badgeId: true, awardedAt: true } }),
    ]);
    const awardedAt = new Map(owned.map((o) => [o.badgeId, o.awardedAt] as const));
    const next = badges.find((b) => b.streakThreshold > view.current && !awardedAt.has(b.id));
    const restAgain = state.lastRest ? addDays(state.lastRest, config.windowDays) : null;
    const alive = view.status === 'ALIVE' || view.status === 'CHECKED_IN_TODAY';

    return {
      status: view.status,
      currentStreak: view.current,
      longestStreak: state.longest,
      totalCheckIns: state.total,
      lastCheckInDate: state.lastCheckIn,
      streakStartDate: alive ? state.start : null,
      checkedInToday: view.status === 'CHECKED_IN_TODAY',
      restDay: {
        enabled: config.allowed > 0,
        pending: view.restDayPending,
        availableFrom: config.allowed > 0 && restAgain !== null && restAgain > today ? restAgain : null,
      },
      badges: badges
        .filter((b) => awardedAt.has(b.id))
        .map((b) => ({ ...badgeView(b), awardedAt: awardedAt.get(b.id)!.toISOString() })),
      nextBadge: next ? { ...badgeView(next), daysToGo: next.streakThreshold - view.current } : null,
    };
  }

  // ---------------------------------------------------------------- internals

  private async loadState(db: StreakDb, userId: string): Promise<StreakState> {
    const row = await db.streak.findUnique({ where: { userId } });
    if (!row) return { ...EMPTY_STREAK };
    return {
      current: row.currentStreak,
      longest: row.longestStreak,
      start: dateOrNull(row.streakStartDate),
      lastCheckIn: dateOrNull(row.lastCheckInDate),
      lastRest: dateOrNull(row.lastRestDayUsedOn),
      total: row.totalCheckIns,
    };
  }

  private async saveState(tx: StreakDb, userId: string, state: StreakState): Promise<void> {
    await tx.streak.update({
      where: { userId },
      data: {
        currentStreak: state.current,
        longestStreak: state.longest,
        streakStartDate: toDate(state.start),
        lastCheckInDate: toDate(state.lastCheckIn),
        lastRestDayUsedOn: toDate(state.lastRest),
        totalCheckIns: state.total,
      },
    });
  }

  private async writeEvents(tx: StreakDb, userId: string, events: readonly EngineEvent[]): Promise<void> {
    if (events.length === 0) return;
    await tx.streakEvent.createMany({
      data: events.map((e) => ({
        userId,
        type: e.type,
        eventDate: fromDateOnly(e.eventDate),
        streakAfter: e.streakAfter,
        note: e.note,
      })),
      skipDuplicates: true,
    });
  }

  private async award(tx: StreakDb, userId: string, current: number): Promise<BadgeView[]> {
    const badges = await tx.badge.findMany({ select: BADGE_SELECT, orderBy: { streakThreshold: 'asc' } });
    const owned = await tx.userBadge.findMany({ where: { userId }, select: { badgeId: true } });
    const ids = badgesToAward(current, badges, new Set(owned.map((o) => o.badgeId)));
    if (ids.length === 0) return [];
    await tx.userBadge.createMany({ data: ids.map((badgeId) => ({ userId, badgeId })), skipDuplicates: true });
    return badges.filter((b) => ids.includes(b.id)).map(badgeView);
  }

  // The holiday rule for the days strictly between `after` and `before`: the gyms where the person is an ACTIVE
  // MEMBER now, each counting from its join date (there is no membership history), and their holidays.
  private async excusedBetween(db: StreakDb, userId: string, after: string, before: string): Promise<IsExcused> {
    const rows = await db.gymMember.findMany({
      where: { userId, role: 'MEMBER', status: 'ACTIVE' },
      select: { gymId: true, joinedAt: true },
    });
    const memberships = rows.map((r) => ({ gymId: r.gymId, joinedOn: r.joinedAt ? istDateString(r.joinedAt) : null }));
    if (memberships.length === 0 || addDays(after, 1) >= before) return holidayRule(memberships, []);
    const holidays = await db.gymHoliday.findMany({
      where: {
        gymId: { in: memberships.map((m) => m.gymId) },
        date: { gt: fromDateOnly(after), lt: fromDateOnly(before) },
      },
      select: { gymId: true, date: true },
    });
    return holidayRule(memberships, holidays.map((h) => ({ gymId: h.gymId, date: toDateOnly(h.date) })));
  }
}
