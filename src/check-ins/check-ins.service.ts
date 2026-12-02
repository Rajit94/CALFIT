import { Injectable } from '@nestjs/common';
import { addDays } from '../common/date-only.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { fromDateOnly, istDateString, toDateOnly } from '../common/profile/age.js';
import { isUuid } from '../common/uuid.js';
import { issuesToException } from '../common/validation/validation-pipe.js';
import { GymAccessService } from '../gyms/gym-access.service.js';
import { gymSuspended, profileNotCompleted } from '../gyms/gym-errors.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  alreadyCheckedInToday,
  checkInAlreadyVoided,
  checkInLocationInaccurate,
  checkInNotFound,
  checkInTokenExpired,
  checkInTokenInvalid,
  checkInTooFar,
  checkInVoidWindowPassed,
  memberNotActive,
  memberNotFound,
  membershipNotFound,
} from './check-in-errors.js';
import { ATTENDANCE_MAX_DAYS_BACK, MAX_GPS_ACCURACY_M, VOID_WINDOW_DAYS } from './check-ins.constants.js';
import type { AttendanceQuery, CheckInDto, MyCheckInsQuery } from './check-ins.schemas.js';
import { distanceMetres } from './geo.js';
import { issueQr, verifyQrToken } from './qr-token.js';
import type { IssuedQr } from './qr-token.js';
import { StreakService } from './streak.service.js';
import type { BadgeView, CheckInRecord, MyStreak, StreakDb } from './streak.service.js';

export interface CheckInView {
  checkInId: string;
  gymId: string;
  date: string;
  checkedInAt: string;
  source: string;
  distanceM: number | null;
  voided: boolean;
}

export interface CheckInResult {
  checkIn: CheckInView;
  streak: MyStreak;
  newBadges: BadgeView[];
}

export interface AttendanceItem {
  checkInId: string;
  memberId: string | null;
  userId: string;
  name: string | null;
  username: string | null;
  avatarUrl: string | null;
  checkedInAt: string;
  source: string;
  distanceM: number | null;
  voided: boolean;
  voidedAt: string | null;
  voidReason: string | null;
}

export interface MyCheckInItem {
  checkInId: string;
  gymId: string;
  gymName: string;
  date: string;
  checkedInAt: string;
  source: string;
  voided: boolean;
}

const toView = (c: CheckInRecord): CheckInView => ({
  checkInId: c.id,
  gymId: c.gymId,
  date: toDateOnly(c.checkInDate),
  checkedInAt: c.checkedInAt.toISOString(),
  source: c.source,
  distanceM: c.distanceM,
  voided: c.voidedAt !== null,
});

const invalidField = (field: string, message: string) => issuesToException([{ message, path: [field] }]);

@Injectable()
export class CheckInsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: GymAccessService,
    private readonly streaks: StreakService,
  ) {}

  // The token for the gym screen. Owner only; works in read-only gyms, not in suspended ones. Never the secret.
  async qr(ownerId: string, gymId: string): Promise<{ gymId: string } & IssuedQr> {
    const access = await this.access.requireOwner(ownerId, gymId);
    if (access.gymStatus === 'SUSPENDED') throw gymSuspended();
    const gym = await this.prisma.gym.findUniqueOrThrow({ where: { id: gymId }, select: { qrSecret: true } });
    return { gymId, ...issueQr(gym.qrSecret, gymId, Date.now()) };
  }

  // A member scans the gym QR. The token is judged by the time the request arrived; the check-in day by the
  // time the streak lock was taken.
  async checkIn(userId: string, gymId: string, dto: CheckInDto): Promise<CheckInResult> {
    const receivedAt = Date.now();
    const access = await this.access.requireMember(userId, gymId);
    if (!access.roles.includes('MEMBER')) throw membershipNotFound();
    if (access.gymStatus === 'SUSPENDED') throw gymSuspended(); // read-only gyms still accept member check-ins

    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { profileCompletedAt: true } });
    if (!user?.profileCompletedAt) throw profileNotCompleted();

    const gym = await this.prisma.gym.findUniqueOrThrow({
      where: { id: gymId },
      select: { qrSecret: true, latitude: true, longitude: true, checkInRadiusM: true },
    });
    const verdict = verifyQrToken(gym.qrSecret, gymId, dto.token, receivedAt);
    if (verdict === 'EXPIRED') throw checkInTokenExpired();
    if (verdict !== 'OK') throw checkInTokenInvalid();
    if (dto.accuracyM > MAX_GPS_ACCURACY_M) throw checkInLocationInaccurate();
    const distanceM = distanceMetres(gym, dto);
    if (distanceM > gym.checkInRadiusM) throw checkInTooFar(distanceM, gym.checkInRadiusM);

    const config = await this.streaks.restDayConfig();
    const result = await this.locked(userId, (tx, now) =>
      this.streaks.recordCheckIn(tx, { userId, gymId, source: 'QR', distanceM, markedById: null }, now, config),
    );
    return { checkIn: toView(result.checkIn), streak: await this.streaks.myStreak(userId), newBadges: result.newBadges };
  }

  // The owner marks a member present for today (IST). Not for invited, pending or removed people.
  async markPresent(
    ownerId: string,
    gymId: string,
    memberId: string,
    ip: string | undefined,
  ): Promise<CheckInResult> {
    const access = await this.access.requireOwner(ownerId, gymId);
    this.access.assertWritable(access);
    if (!isUuid(memberId)) throw memberNotFound();
    const row = await this.prisma.gymMember.findFirst({
      where: { id: memberId, gymId, role: 'MEMBER' },
      select: { status: true, userId: true },
    });
    if (!row) throw memberNotFound();
    const memberUserId = row.userId;
    if (row.status !== 'ACTIVE' || memberUserId === null) throw memberNotActive();

    const config = await this.streaks.restDayConfig();
    const result = await this.locked(memberUserId, async (tx, now) => {
      const recorded = await this.streaks.recordCheckIn(
        tx,
        { userId: memberUserId, gymId, source: 'MANUAL', distanceM: null, markedById: ownerId },
        now,
        config,
      );
      await tx.auditLog.create({
        data: {
          actorId: ownerId,
          gymId,
          action: 'check_in.manual',
          entityType: 'check_in',
          entityId: recorded.checkIn.id,
          metadata: { checkInDate: toDateOnly(recorded.checkIn.checkInDate) }, // exactly the agreed field
          ip: ip ?? null,
        },
      });
      return recorded;
    });
    return {
      checkIn: toView(result.checkIn),
      streak: await this.streaks.myStreak(memberUserId),
      newBadges: result.newBadges,
    };
  }

  // The owner voids a check-in of today or the previous 7 days, with a reason. The streak is recalculated.
  async voidCheckIn(
    ownerId: string,
    gymId: string,
    checkInId: string,
    reason: string,
    ip: string | undefined,
  ): Promise<{ checkIn: CheckInView; streak: MyStreak }> {
    const access = await this.access.requireOwner(ownerId, gymId);
    this.access.assertWritable(access);
    if (!isUuid(checkInId)) throw checkInNotFound();
    const row = await this.prisma.checkIn.findFirst({
      where: { id: checkInId, gymId },
      select: { id: true, userId: true, checkInDate: true, source: true, voidedAt: true },
    });
    if (!row) throw checkInNotFound();
    if (row.voidedAt) throw checkInAlreadyVoided();

    const config = await this.streaks.restDayConfig();
    const day = toDateOnly(row.checkInDate);
    await this.streaks.withUserLock(row.userId, async (tx, now) => {
      const today = istDateString(now);
      if (day < addDays(today, -VOID_WINDOW_DAYS)) throw checkInVoidWindowPassed();
      const updated = await tx.checkIn.updateMany({
        where: { id: row.id, voidedAt: null },
        data: { voidedAt: now, voidReason: reason, voidedById: ownerId },
      });
      if (updated.count !== 1) throw checkInAlreadyVoided();
      await this.streaks.recalculateAfterVoid(tx, row.userId, day, today, config);
      await tx.auditLog.create({
        data: {
          actorId: ownerId,
          gymId,
          action: 'check_in.voided',
          entityType: 'check_in',
          entityId: row.id,
          metadata: { checkInDate: day, source: row.source }, // the reason stays in check_ins.voidReason
          ip: ip ?? null,
        },
      });
    });

    const voided = await this.prisma.checkIn.findUniqueOrThrow({
      where: { id: row.id },
      select: { id: true, userId: true, gymId: true, checkInDate: true, checkedInAt: true, source: true, distanceM: true, voidedAt: true },
    });
    return { checkIn: toView(voided), streak: await this.streaks.myStreak(row.userId) };
  }

  // Who checked in on one IST day (default today, at most 90 days back). Names only: no phone numbers or locations.
  async attendance(
    ownerId: string,
    gymId: string,
    query: AttendanceQuery,
  ): Promise<{ date: string; items: AttendanceItem[]; nextCursor: string | null }> {
    await this.access.requireOwner(ownerId, gymId);
    const today = istDateString();
    const date = query.date ?? today;
    if (date > today) throw invalidField('date', 'The date cannot be in the future');
    if (date < addDays(today, -ATTENDANCE_MAX_DAYS_BACK)) {
      throw invalidField('date', `Attendance is available for the last ${ATTENDANCE_MAX_DAYS_BACK} days`);
    }
    const where = { gymId, checkInDate: fromDateOnly(date) };
    if (query.cursor) {
      const known = await this.prisma.checkIn.findFirst({ where: { ...where, id: query.cursor }, select: { id: true } });
      if (!known) throw invalidField('cursor', 'Invalid cursor');
    }
    const rows = await this.prisma.checkIn.findMany({
      where,
      orderBy: [{ checkedInAt: 'asc' }, { id: 'asc' }],
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      select: {
        id: true,
        userId: true,
        checkedInAt: true,
        source: true,
        distanceM: true,
        voidedAt: true,
        voidReason: true,
        user: { select: { name: true, username: true, avatarUrl: true } },
      },
    });
    const page = rows.slice(0, query.limit);
    const members = await this.prisma.gymMember.findMany({
      where: { gymId, role: 'MEMBER', userId: { in: page.map((r) => r.userId) } },
      select: { id: true, userId: true },
    });
    const memberIdOf = new Map(members.map((m) => [m.userId, m.id] as const));
    const last = page[page.length - 1];
    return {
      date,
      items: page.map((r) => ({
        checkInId: r.id,
        memberId: memberIdOf.get(r.userId) ?? null,
        userId: r.userId,
        name: r.user.name,
        username: r.user.username,
        avatarUrl: r.user.avatarUrl,
        checkedInAt: r.checkedInAt.toISOString(),
        source: r.source,
        distanceM: r.distanceM,
        voided: r.voidedAt !== null,
        voidedAt: r.voidedAt ? r.voidedAt.toISOString() : null,
        voidReason: r.voidReason,
      })),
      nextCursor: rows.length > query.limit && last ? last.id : null,
    };
  }

  myStreak(userId: string): Promise<MyStreak> {
    return this.streaks.myStreak(userId);
  }

  // The person's own check-ins at every gym, newest first.
  async myCheckIns(userId: string, query: MyCheckInsQuery): Promise<{ items: MyCheckInItem[]; nextCursor: string | null }> {
    if (query.cursor) {
      const known = await this.prisma.checkIn.findFirst({ where: { id: query.cursor, userId }, select: { id: true } });
      if (!known) throw invalidField('cursor', 'Invalid cursor');
    }
    const rows = await this.prisma.checkIn.findMany({
      where: { userId },
      orderBy: [{ checkedInAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      select: {
        id: true,
        gymId: true,
        checkInDate: true,
        checkedInAt: true,
        source: true,
        voidedAt: true,
        gym: { select: { name: true } },
      },
    });
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        checkInId: r.id,
        gymId: r.gymId,
        gymName: r.gym.name,
        date: toDateOnly(r.checkInDate),
        checkedInAt: r.checkedInAt.toISOString(),
        source: r.source,
        voided: r.voidedAt !== null,
      })),
      nextCursor: rows.length > query.limit && last ? last.id : null,
    };
  }

  // A unique violation on the check-in can only mean another valid check-in today: nothing was written.
  private async locked<T>(userId: string, work: (tx: StreakDb, now: Date) => Promise<T>): Promise<T> {
    try {
      return await this.streaks.withUserLock(userId, work);
    } catch (error) {
      if (isUniqueViolation(error)) throw alreadyCheckedInToday();
      throw error;
    }
  }
}
