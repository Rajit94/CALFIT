import { Injectable } from '@nestjs/common';
import { maskPhone } from '../auth/validation.js';
import { isUuid } from '../common/uuid.js';
import type { Prisma } from '../generated/prisma/client.js';
import { normalizeGymCode } from '../gyms/gym-code.js';
import { gymNotFound } from '../gyms/gym-errors.js';
import { effectiveSubscriptionStatus, trialDaysLeft } from '../gyms/trial.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AuditLogQuery, GymStatusDto, ListGymsQuery } from './admin.schemas.js';

// Gyms as the CALFIT team sees them, behind the shared admin key. Owner phones are masked and the gym's QR secret is
// never selected. Subscription statuses are the effective ones: an ended trial is READ_ONLY here too.

const GYM_SELECT = {
  id: true,
  name: true,
  code: true,
  city: true,
  status: true,
  createdAt: true,
  subscription: { select: { status: true, trialEndsAt: true, currentPeriodEnd: true } },
  members: {
    where: { role: 'OWNER', status: 'ACTIVE' },
    select: { user: { select: { id: true, name: true, phone: true } } },
    orderBy: { id: 'asc' },
  },
} satisfies Prisma.GymSelect;

type GymRow = Prisma.GymGetPayload<{ select: typeof GYM_SELECT }>;

function toGymView(gym: GymRow, now: Date) {
  const sub = gym.subscription;
  const status = effectiveSubscriptionStatus(sub, now);
  return {
    gymId: gym.id,
    name: gym.name,
    code: gym.code,
    city: gym.city,
    status: gym.status,
    createdAt: gym.createdAt,
    owners: gym.members.flatMap(({ user }) =>
      user ? [{ userId: user.id, name: user.name, phoneMasked: maskPhone(user.phone) }] : [],
    ),
    subscription: sub
      ? {
          status,
          trialEndsAt: sub.trialEndsAt,
          trialDaysLeft: status === 'TRIAL' ? trialDaysLeft(sub.trialEndsAt, now) : null,
          currentPeriodEnd: sub.currentPeriodEnd,
        }
      : null,
  };
}

// The same rule as effectiveSubscriptionStatus, as a filter.
function subscriptionFilter(status: NonNullable<ListGymsQuery['subscriptionStatus']>, now: Date): Prisma.GymSubscriptionWhereInput {
  if (status === 'TRIAL') return { status, trialEndsAt: { gt: now } };
  if (status === 'READ_ONLY') return { OR: [{ status }, { status: 'TRIAL', trialEndsAt: { lte: now } }] };
  return { status };
}

function page<T extends { id: string }>(rows: T[], limit: number): { rows: T[]; nextCursor: string | null } {
  const shown = rows.slice(0, limit);
  return { rows: shown, nextCursor: rows.length > limit ? (shown.at(-1)?.id ?? null) : null };
}

@Injectable()
export class AdminGymsService {
  constructor(private readonly prisma: PrismaService) {}

  // Newest first.
  async list({ q, status, subscriptionStatus, limit, cursor }: ListGymsQuery) {
    const now = new Date();
    const found = await this.prisma.gym.findMany({
      where: {
        ...(status ? { status } : {}),
        ...(subscriptionStatus ? { subscription: { is: subscriptionFilter(subscriptionStatus, now) } } : {}),
        ...(q
          ? {
              OR: [
                { name: { contains: q, mode: 'insensitive' } },
                { city: { contains: q, mode: 'insensitive' } },
                { code: normalizeGymCode(q) },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1, // one more, to know whether there is a next page
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: GYM_SELECT,
    });
    const { rows, nextCursor } = page(found, limit);
    return { items: rows.map((gym) => toGymView(gym, now)), nextCursor };
  }

  async get(gymId: string) {
    if (!isUuid(gymId)) throw gymNotFound();
    const gym = await this.prisma.gym.findUnique({
      where: { id: gymId },
      select: { ...GYM_SELECT, address: true, state: true, pincode: true, checkInRadiusM: true },
    });
    if (!gym) throw gymNotFound();
    const count = (role: 'MEMBER' | 'TRAINER', status: 'ACTIVE' | 'INVITED' | 'PENDING') =>
      this.prisma.gymMember.count({ where: { gymId, role, status } });
    const [active, invited, pending, trainers, lastCheckIn] = await Promise.all([
      count('MEMBER', 'ACTIVE'),
      count('MEMBER', 'INVITED'),
      count('MEMBER', 'PENDING'),
      count('TRAINER', 'ACTIVE'),
      this.prisma.checkIn.findFirst({
        where: { gymId, voidedAt: null },
        orderBy: { checkedInAt: 'desc' },
        select: { checkedInAt: true },
      }),
    ]);
    return {
      ...toGymView(gym, new Date()),
      address: gym.address,
      state: gym.state,
      pincode: gym.pincode,
      checkInRadiusM: gym.checkInRadiusM,
      members: { active, invited, pending },
      activeTrainers: trainers,
      lastCheckInAt: lastCheckIn?.checkedInAt ?? null,
    };
  }

  // Suspending hides the gym from preview and joining, and stops writes, check-ins and reminders. Nothing is deleted.
  // Asking for the status the gym already has changes and records nothing.
  async setStatus(gymId: string, { status, reason }: GymStatusDto, ip?: string) {
    if (!isUuid(gymId)) throw gymNotFound();
    await this.prisma.$transaction(async (tx) => {
      const changed = await tx.gym.updateMany({ where: { id: gymId, status: { not: status } }, data: { status } });
      if (changed.count === 0) return; // already so, or no such gym: get() below tells them apart
      await tx.auditLog.create({
        data: {
          actorId: null, // the shared admin key, not a person
          gymId,
          action: status === 'SUSPENDED' ? 'gym.admin_suspended' : 'gym.admin_reactivated',
          entityType: 'gym',
          entityId: gymId,
          metadata: { reason },
          ip: ip ?? null,
        },
      });
    });
    return this.get(gymId);
  }

  // Newest first. Entries made with the admin key have no actorId.
  async auditLog(gymId: string, { limit, cursor }: AuditLogQuery) {
    if (!isUuid(gymId)) throw gymNotFound();
    if ((await this.prisma.gym.count({ where: { id: gymId } })) === 0) throw gymNotFound();
    const found = await this.prisma.auditLog.findMany({
      where: { gymId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, actorId: true, action: true, entityType: true, entityId: true, metadata: true, createdAt: true },
    });
    const { rows, nextCursor } = page(found, limit);
    return { items: rows, nextCursor };
  }
}
