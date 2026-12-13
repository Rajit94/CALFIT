import { Injectable, Optional } from '@nestjs/common';
import { addDays } from '../common/date-only.js';
import { istDayStart } from '../common/ist-boundaries.js';
import { istDateString } from '../common/profile/age.js';
import { isUuid } from '../common/uuid.js';
import { issuesToException } from '../common/validation/validation-pipe.js';
import { GymAccessService } from '../gyms/gym-access.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { broadcastNotFound, dailyLimitReached, notPinned, pinLimitReached } from './broadcast-errors.js';
import {
  BROADCAST_CREATED_ACTION,
  DEFAULT_PIN_DAYS,
  MAX_BROADCASTS_PER_DAY,
  MAX_PINNED_BROADCASTS,
} from './broadcasts.constants.js';
import type { CreateBroadcastDto, ListBroadcastsQuery } from './broadcasts.schemas.js';
import { NotificationsService } from '../notifications/notifications.service.js';

// Gym noticeboard. Push uses the notification dispatch hook; WhatsApp stays off because broadcasts are marketing.
// A broadcast is pinned while isPinned is true and pinnedUntil is in the future; an expired pin needs no clean-up.
// There is no edit: the owner deletes and sends again.

export interface BroadcastView {
  broadcastId: string;
  title: string;
  body: string;
  isPinned: boolean;
  pinnedUntil: string | null;
  recipientsCount: number;
  sentAt: string;
  createdBy: { userId: string; name: string | null };
}

const BROADCAST_SELECT = {
  id: true,
  title: true,
  body: true,
  isPinned: true,
  pinnedUntil: true,
  recipientsCount: true,
  sentAt: true,
  createdAt: true,
  createdById: true,
  createdBy: { select: { name: true } },
} as const;

interface BroadcastRow {
  id: string;
  title: string;
  body: string;
  isPinned: boolean;
  pinnedUntil: Date | null;
  recipientsCount: number;
  sentAt: Date | null;
  createdAt: Date;
  createdById: string;
  createdBy: { name: string | null } | null;
}

export function toBroadcastView(row: BroadcastRow, now: Date): BroadcastView {
  const pinned = row.isPinned && row.pinnedUntil !== null && row.pinnedUntil.getTime() > now.getTime();
  return {
    broadcastId: row.id,
    title: row.title,
    body: row.body,
    isPinned: pinned,
    pinnedUntil: pinned ? row.pinnedUntil!.toISOString() : null,
    recipientsCount: row.recipientsCount,
    sentAt: (row.sentAt ?? row.createdAt).toISOString(),
    createdBy: { userId: row.createdById, name: row.createdBy?.name ?? null },
  };
}

// E1: each linked person once, whatever roles they hold; each unlinked (userId null) membership row separately.
export function countRecipients(rows: ReadonlyArray<{ userId: string | null }>): number {
  const people = new Set<string>();
  let unlinked = 0;
  for (const row of rows) {
    if (row.userId === null) unlinked += 1;
    else people.add(row.userId);
  }
  return people.size + unlinked;
}

// The IST day `pinDays` calendar days after today ends the pin: today is day 1, so the pin expires at the IST
// midnight that follows the last day. pinDays 1 expires tonight at midnight.
export function pinnedUntilFor(today: string, pinDays: number): Date {
  return istDayStart(addDays(today, pinDays));
}

const currentlyPinned = (now: Date) => ({ isPinned: true, pinnedUntil: { gt: now } });
const notCurrentlyPinned = (now: Date) => ({
  OR: [{ isPinned: false }, { pinnedUntil: null }, { pinnedUntil: { lte: now } }],
});

@Injectable()
export class BroadcastsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: GymAccessService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  // B1.
  async create(ownerId: string, gymId: string, dto: CreateBroadcastDto, ip?: string | null): Promise<BroadcastView> {
    const access = await this.access.requireOwner(ownerId, gymId);
    this.access.assertWritable(access);

    let recipientUserIds: string[] = [];
    const broadcast = await this.prisma.$transaction(async (tx) => {
      // One creation at a time per gym, so the daily and pin limits cannot be passed by parallel requests.
      await tx.$queryRaw`SELECT "id" FROM "gyms" WHERE "id" = ${gymId}::uuid FOR UPDATE`;
      const now = new Date(); // read after the lock: the day and the pins are judged at this moment
      const today = istDateString(now);

      // D10: the daily limit counts broadcast.created audit rows, which are never deleted, so deleting a broadcast
      // does not give its slot back. AUDIT RETENTION: any future audit clean-up must keep at least the current IST
      // day's broadcast.created rows, or this limit stops being reliable.
      const sentToday = await tx.auditLog.count({
        where: {
          gymId,
          action: BROADCAST_CREATED_ACTION,
          createdAt: { gte: istDayStart(today), lt: istDayStart(addDays(today, 1)) },
        },
      });
      if (sentToday >= MAX_BROADCASTS_PER_DAY) throw dailyLimitReached();

      let pinnedUntil: Date | null = null;
      if (dto.pin) {
        const pinned = await tx.broadcast.count({ where: { gymId, ...currentlyPinned(now) } });
        if (pinned >= MAX_PINNED_BROADCASTS) throw pinLimitReached();
        pinnedUntil = pinnedUntilFor(today, dto.pinDays ?? DEFAULT_PIN_DAYS);
      }

      const recipients = await tx.gymMember.findMany({ where: { gymId, status: 'ACTIVE' }, select: { userId: true } });
      // The owner who wrote it needs no alert about it.
      recipientUserIds = [...new Set(recipients.flatMap((row) => (row.userId && row.userId !== ownerId ? [row.userId] : [])))];
      const recipientsCount = countRecipients(recipients);

      const created = await tx.broadcast.create({
        data: {
          gymId,
          createdById: ownerId,
          title: dto.title,
          body: dto.body,
          sendPush: true,
          sendWhatsApp: false,
          isPinned: dto.pin,
          pinnedUntil,
          recipientsCount,
          sentAt: now,
          createdAt: now,
        },
        select: BROADCAST_SELECT,
      });
      await tx.auditLog.create({
        data: {
          actorId: ownerId,
          gymId,
          action: BROADCAST_CREATED_ACTION,
          entityType: 'broadcast',
          entityId: created.id,
          metadata: { recipientsCount, isPinned: dto.pin },
          ip: ip ?? null,
          createdAt: now,
        },
      });
      return toBroadcastView(created, now);
    });
    await this.notifications?.dispatch(recipientUserIds.map((userId) => ({
      userId,
      type: 'BROADCAST' as const,
      title: dto.title,
      body: dto.body,
      gymId,
      data: { gymId, broadcastId: broadcast.broadcastId },
    })));
    return broadcast;
  }

  // B2. Any ACTIVE person in the gym. pinned=true: the current pins only (at most 3, no paging);
  // pinned=false: everything else, paged; no filter: everything, paged. Newest first.
  async list(
    userId: string,
    gymId: string,
    query: ListBroadcastsQuery,
  ): Promise<{ items: BroadcastView[]; nextCursor: string | null }> {
    await this.access.requireMember(userId, gymId);
    const now = new Date();
    const orderBy = [{ sentAt: 'desc' as const }, { id: 'desc' as const }];

    if (query.pinned === 'true') {
      const rows = await this.prisma.broadcast.findMany({
        where: { gymId, ...currentlyPinned(now) },
        orderBy,
        take: MAX_PINNED_BROADCASTS,
        select: BROADCAST_SELECT,
      });
      return { items: rows.map((r) => toBroadcastView(r, now)), nextCursor: null };
    }

    const where = { gymId, ...(query.pinned === 'false' ? notCurrentlyPinned(now) : {}) };
    if (query.cursor) {
      const known = await this.prisma.broadcast.findFirst({ where: { id: query.cursor, gymId }, select: { id: true } });
      if (!known) throw issuesToException([{ message: 'Invalid cursor', path: ['cursor'] }]);
    }
    const rows = await this.prisma.broadcast.findMany({
      where,
      orderBy,
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      select: BROADCAST_SELECT,
    });
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => toBroadcastView(r, now)),
      nextCursor: rows.length > query.limit && last ? last.id : null,
    };
  }

  // B3.
  async unpin(ownerId: string, gymId: string, broadcastId: string, ip?: string | null): Promise<BroadcastView> {
    const access = await this.access.requireOwner(ownerId, gymId);
    this.access.assertWritable(access);
    if (!isUuid(broadcastId)) throw broadcastNotFound();

    const now = new Date();
    const row = await this.prisma.$transaction(async (tx) => {
      const changed = await tx.broadcast.updateMany({
        where: { id: broadcastId, gymId, ...currentlyPinned(now) },
        data: { isPinned: false, pinnedUntil: null },
      });
      if (changed.count === 0) {
        const exists = await tx.broadcast.findFirst({ where: { id: broadcastId, gymId }, select: { id: true } });
        throw exists ? notPinned() : broadcastNotFound();
      }
      await tx.auditLog.create({
        data: {
          actorId: ownerId,
          gymId,
          action: 'broadcast.unpinned',
          entityType: 'broadcast',
          entityId: broadcastId,
          metadata: {},
          ip: ip ?? null,
        },
      });
      return tx.broadcast.findUniqueOrThrow({ where: { id: broadcastId }, select: BROADCAST_SELECT });
    });
    return toBroadcastView(row, now);
  }

  // B4. The broadcast.created audit row stays, so the daily limit is unchanged.
  async remove(ownerId: string, gymId: string, broadcastId: string, ip?: string | null): Promise<void> {
    const access = await this.access.requireOwner(ownerId, gymId);
    this.access.assertWritable(access);
    if (!isUuid(broadcastId)) throw broadcastNotFound();

    await this.prisma.$transaction(async (tx) => {
      const deleted = await tx.broadcast.deleteMany({ where: { id: broadcastId, gymId } });
      if (deleted.count === 0) throw broadcastNotFound();
      await tx.auditLog.create({
        data: {
          actorId: ownerId,
          gymId,
          action: 'broadcast.deleted',
          entityType: 'broadcast',
          entityId: broadcastId,
          metadata: {},
          ip: ip ?? null,
        },
      });
    });
  }
}
