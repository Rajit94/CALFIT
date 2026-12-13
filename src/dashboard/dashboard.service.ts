import { Injectable } from '@nestjs/common';
import { addDays } from '../common/date-only.js';
import { addMonths, daysBetween, istMonthWindow, monthOf } from '../common/ist-boundaries.js';
import { pageByKey } from '../common/key-page.js';
import { fromDateOnly, istDateString, toDateOnly } from '../common/profile/age.js';
import { fromPaise, toPaise } from '../fees/money.js';
import { GymAccessService } from '../gyms/gym-access.service.js';
import { effectiveSubscriptionStatus } from '../gyms/trial.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { QuietMembersQuery, TrendsQuery } from './dashboard.schemas.js';

// The owner's dashboard. Reads only, never audited. Days and months are IST calendar days and months.
// Money is in rupees; a fee's outstanding amount is max(0, amount - amountPaid).

export interface DashboardSnapshot {
  gymId: string;
  date: string;
  month: string;
  members: { active: number; invited: number; pendingRequests: number; joinedThisMonth: number; leftThisMonth: number };
  attendance: { today: number; last7Days: Array<{ date: string; count: number }>; dailyAverage30: number };
  quietMembers: { days: number; count: number };
  fees: {
    collectedThisMonth: number;
    overdue: { count: number; outstanding: number };
    dueNext7Days: { count: number; amount: number };
  };
  team: { activeTrainers: number; activePlans: number };
  subscription: { status: string; trialEndsAt: string; currentPeriodEnd: string | null; graceEndsAt: string | null } | null;
}

export interface QuietMember {
  memberId: string;
  userId: string | null;
  name: string | null;
  username: string | null;
  avatarUrl: string | null;
  phone: string | null; // owner-only list of ACTIVE members: the full number, as in the member list
  lastCheckInDate: string | null;
  joinedOn: string | null;
  daysSince: number | null;
}

export interface TrendMonth {
  month: string;
  joined: number;
  left: number;
  collected: number;
}

// Running totals for one month while trends are added up. Money stays in paise until the end.
interface TrendTally {
  joined: number;
  left: number;
  collectedPaise: number;
}

const UNPAID = ['PENDING', 'PARTIAL', 'OVERDUE'] as const; // not PAID, not WAIVED
const outstandingPaise = (fee: { amount: unknown; amountPaid: unknown }): number =>
  Math.max(0, toPaise(fee.amount) - toPaise(fee.amountPaid));
const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

@Injectable()
export class DashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: GymAccessService,
  ) {}

  // A1.
  async snapshot(ownerId: string, gymId: string): Promise<DashboardSnapshot> {
    await this.access.requireOwner(ownerId, gymId);
    const today = istDateString();
    const month = monthOf(today);
    const window = istMonthWindow(month);
    const inMonth = { gte: window.start, lt: window.end };

    const [active, invited, pendingRequests, joinedThisMonth, leftThisMonth] = await Promise.all([
      this.prisma.gymMember.count({ where: { gymId, role: 'MEMBER', status: 'ACTIVE' } }),
      this.prisma.gymMember.count({ where: { gymId, role: 'MEMBER', status: 'INVITED' } }),
      this.prisma.gymMember.count({ where: { gymId, role: 'MEMBER', status: 'PENDING' } }),
      this.prisma.gymMember.count({ where: { gymId, role: 'MEMBER', joinedAt: inMonth } }),
      this.prisma.gymMember.count({ where: { gymId, role: 'MEMBER', status: 'REMOVED', removedAt: inMonth } }),
    ]);

    // Valid check-ins at this gym over the last 30 days, per day.
    const first30 = addDays(today, -29);
    const perDay = await this.prisma.checkIn.groupBy({
      by: ['checkInDate'],
      where: { gymId, voidedAt: null, checkInDate: { gte: fromDateOnly(first30), lte: fromDateOnly(today) } },
      _count: { _all: true },
    });
    const countOn = new Map(perDay.map((r) => [toDateOnly(r.checkInDate), r._count._all] as const));
    const total30 = perDay.reduce((sum, r) => sum + r._count._all, 0);
    const last7Days = Array.from({ length: 7 }, (_, i) => {
      const date = addDays(today, i - 6);
      return { date, count: countOn.get(date) ?? 0 };
    });

    const quiet = await this.quietRows(gymId, today, 7);

    // Unpaid fees due up to the end of the next-7-days window; classified in memory.
    const lastDue = addDays(today, 6);
    const unpaid = await this.prisma.memberFee.findMany({
      where: { gymId, status: { in: [...UNPAID] }, dueDate: { lte: fromDateOnly(lastDue) } },
      select: { amount: true, amountPaid: true, dueDate: true },
    });
    let overdueCount = 0;
    let overduePaise = 0;
    let dueCount = 0;
    let duePaise = 0;
    for (const fee of unpaid) {
      const owed = outstandingPaise(fee);
      if (owed <= 0) continue;
      const due = toDateOnly(fee.dueDate);
      if (due < today) {
        overdueCount += 1;
        overduePaise += owed;
      } else {
        dueCount += 1;
        duePaise += owed;
      }
    }

    const payments = await this.prisma.feePayment.findMany({
      where: { gymId, paidAt: { gte: window.start, lt: window.end } },
      select: { amount: true },
    });
    const collectedPaise = payments.reduce((sum, p) => sum + toPaise(p.amount), 0); // reversals are negative

    const [activeTrainers, activePlans, subscription] = await Promise.all([
      this.prisma.gymMember.count({ where: { gymId, role: 'TRAINER', status: 'ACTIVE' } }),
      this.prisma.planAssignment.count({ where: { gymId, status: 'ACTIVE' } }),
      this.prisma.gymSubscription.findUnique({
        where: { gymId },
        select: { status: true, trialEndsAt: true, currentPeriodEnd: true, graceEndsAt: true },
      }),
    ]);

    return {
      gymId,
      date: today,
      month,
      members: { active, invited, pendingRequests, joinedThisMonth, leftThisMonth },
      attendance: { today: countOn.get(today) ?? 0, last7Days, dailyAverage30: Math.round((total30 / 30) * 10) / 10 },
      quietMembers: { days: 7, count: quiet.length },
      fees: {
        collectedThisMonth: fromPaise(collectedPaise),
        overdue: { count: overdueCount, outstanding: fromPaise(overduePaise) },
        dueNext7Days: { count: dueCount, amount: fromPaise(duePaise) },
      },
      team: { activeTrainers, activePlans },
      subscription: subscription
        ? {
            status: effectiveSubscriptionStatus(subscription) ?? subscription.status,
            trialEndsAt: subscription.trialEndsAt.toISOString(),
            currentPeriodEnd: iso(subscription.currentPeriodEnd),
            graceEndsAt: iso(subscription.graceEndsAt),
          }
        : null,
    };
  }

  // A2. Longest quiet first (never-dated rows first), then by name, then by id.
  async quietMembers(
    ownerId: string,
    gymId: string,
    query: QuietMembersQuery,
  ): Promise<{ days: number; items: QuietMember[]; nextCursor: string | null }> {
    await this.access.requireOwner(ownerId, gymId);
    const rows = await this.quietRows(gymId, istDateString(), query.days);
    const page = pageByKey(
      rows,
      (r) => [r.daysSince === null ? 0 : 1, -(r.daysSince ?? 0), (r.name ?? '').toLowerCase(), r.memberId],
      query.limit,
      query.cursor,
    );
    return { days: query.days, ...page };
  }

  // A3. Oldest month first, ending with the current IST month.
  async trends(ownerId: string, gymId: string, query: TrendsQuery): Promise<{ months: TrendMonth[] }> {
    await this.access.requireOwner(ownerId, gymId);
    const current = monthOf(istDateString());
    const months = Array.from({ length: query.months }, (_, i) => addMonths(current, i - query.months + 1));
    const start = istMonthWindow(months[0]!).start;
    const end = istMonthWindow(current).end;

    const [joined, left, payments] = await Promise.all([
      this.prisma.gymMember.findMany({
        where: { gymId, role: 'MEMBER', joinedAt: { gte: start, lt: end } },
        select: { joinedAt: true },
      }),
      this.prisma.gymMember.findMany({
        where: { gymId, role: 'MEMBER', status: 'REMOVED', removedAt: { gte: start, lt: end } },
        select: { removedAt: true },
      }),
      this.prisma.feePayment.findMany({ where: { gymId, paidAt: { gte: start, lt: end } }, select: { amount: true, paidAt: true } }),
    ]);

    const tallies = new Map(months.map((m): [string, TrendTally] => [m, { joined: 0, left: 0, collectedPaise: 0 }]));
    // The queries only return instants inside the window, so every instant has a month here.
    const tallyFor = (instant: Date | null): TrendTally | undefined =>
      instant ? tallies.get(monthOf(istDateString(instant))) : undefined;
    for (const r of joined) {
      const tally = tallyFor(r.joinedAt);
      if (tally) tally.joined += 1;
    }
    for (const r of left) {
      const tally = tallyFor(r.removedAt);
      if (tally) tally.left += 1;
    }
    for (const p of payments) {
      const tally = tallyFor(p.paidAt);
      if (tally) tally.collectedPaise += toPaise(p.amount);
    }
    return {
      months: months.map((m): TrendMonth => {
        const tally = tallies.get(m) ?? { joined: 0, left: 0, collectedPaise: 0 };
        return { month: m, joined: tally.joined, left: tally.left, collected: fromPaise(tally.collectedPaise) };
      }),
    };
  }

  // ---------------------------------------------------------------- internals

  // D2: ACTIVE members whose last valid check-in at this gym, or IST join date if they never checked in here, is
  // `days` or more days ago. Holidays are ignored. No join date and no check-in counts as quiet (daysSince null).
  private async quietRows(gymId: string, today: string, days: number): Promise<QuietMember[]> {
    const members = await this.prisma.gymMember.findMany({
      where: { gymId, role: 'MEMBER', status: 'ACTIVE' },
      select: {
        id: true,
        userId: true,
        joinedAt: true,
        invitedName: true,
        invitedPhone: true,
        user: { select: { name: true, username: true, avatarUrl: true, phone: true } },
      },
    });
    const userIds = members.map((m) => m.userId).filter((id): id is string => id !== null);
    const last =
      userIds.length === 0
        ? []
        : await this.prisma.checkIn.groupBy({
            by: ['userId'],
            where: { gymId, voidedAt: null, userId: { in: userIds } },
            _max: { checkInDate: true },
          });
    const lastOf = new Map(last.map((r) => [r.userId, r._max.checkInDate ? toDateOnly(r._max.checkInDate) : null] as const));

    const quiet: QuietMember[] = [];
    for (const m of members) {
      const lastCheckInDate = m.userId ? (lastOf.get(m.userId) ?? null) : null;
      const joinedOn = m.joinedAt ? istDateString(m.joinedAt) : null;
      const reference = lastCheckInDate ?? joinedOn;
      const daysSince = reference ? daysBetween(reference, today) : null;
      if (daysSince !== null && daysSince < days) continue;
      quiet.push({
        memberId: m.id,
        userId: m.userId,
        name: m.user?.name ?? m.invitedName,
        username: m.user?.username ?? null,
        avatarUrl: m.user?.avatarUrl ?? null,
        phone: m.user?.phone ?? m.invitedPhone,
        lastCheckInDate,
        joinedOn,
        daysSince,
      });
    }
    return quiet;
  }
}
