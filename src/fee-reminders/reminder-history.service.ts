import { Injectable } from '@nestjs/common';
import { fromDateOnly, toDateOnly } from '../common/profile/age.js';
import { issuesToException } from '../common/validation/validation-pipe.js';
import { GymAccessService } from '../gyms/gym-access.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { ReminderHistoryQuery } from './reminder-activity.schemas.js';
import { FEE_REMINDER_TYPES } from './reminder-constants.js';

// The owner's list of the gym's fee reminder messages, newest first. Read-only, and allowed in read-only and
// suspended gyms like every other owner read. Never returns the phone number, the provider's message id, amounts or
// template values: the member's name and the fee are enough for the owner to recognise a reminder.

export interface ReminderHistoryItem {
  id: string;
  type: string;
  status: string;
  reminderDate: string | null; // IST date the reminder was for
  queuedAt: string;
  sentAt: string | null; // only for SENT
  failedAt: string | null;
  outcome: string | null; // CANCELLED_<reason>, EXPIRED, UNKNOWN_OUTCOME or the provider's error code
  member: { id: string; name: string | null } | null;
  fee: { id: string; dueDate: string } | null;
}

const HISTORY_SELECT = {
  id: true,
  type: true,
  status: true,
  reminderDate: true,
  queuedAt: true,
  sentAt: true,
  failedAt: true,
  errorCode: true,
  gymMember: { select: { id: true, invitedName: true, user: { select: { name: true } } } },
  memberFee: { select: { id: true, dueDate: true } },
} as const;

@Injectable()
export class ReminderHistoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: GymAccessService,
  ) {}

  async list(ownerId: string, gymId: string, query: ReminderHistoryQuery): Promise<{ items: ReminderHistoryItem[]; nextCursor: string | null }> {
    await this.access.requireOwner(ownerId, gymId);
    const types = { in: [...FEE_REMINDER_TYPES] };

    if (query.cursor) {
      const known = await this.prisma.whatsAppMessageLog.findFirst({
        where: { id: query.cursor, gymId, type: types },
        select: { id: true },
      });
      if (!known) throw issuesToException([{ message: 'Invalid cursor', path: ['cursor'] }]);
    }

    const rows = await this.prisma.whatsAppMessageLog.findMany({
      where: {
        gymId,
        type: types,
        ...(query.status ? { status: query.status } : {}),
        ...(query.memberId ? { gymMemberId: query.memberId } : {}),
        ...(query.from !== undefined || query.to !== undefined
          ? {
              reminderDate: {
                ...(query.from !== undefined ? { gte: fromDateOnly(query.from) } : {}),
                ...(query.to !== undefined ? { lte: fromDateOnly(query.to) } : {}),
              },
            }
          : {}),
      },
      orderBy: [{ queuedAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      select: HISTORY_SELECT,
    });

    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: page.map((row) => ({
        id: row.id,
        type: row.type,
        status: row.status,
        reminderDate: row.reminderDate ? toDateOnly(row.reminderDate) : null,
        queuedAt: row.queuedAt.toISOString(),
        // While SENDING, sentAt holds the claim time: shown only once the provider has accepted the message.
        sentAt: row.status === 'SENT' && row.sentAt ? row.sentAt.toISOString() : null,
        failedAt: row.failedAt ? row.failedAt.toISOString() : null,
        outcome: row.errorCode,
        member: row.gymMember ? { id: row.gymMember.id, name: row.gymMember.user?.name ?? row.gymMember.invitedName } : null,
        fee: row.memberFee ? { id: row.memberFee.id, dueDate: toDateOnly(row.memberFee.dueDate) } : null,
      })),
      nextCursor: rows.length > query.limit && last ? last.id : null,
    };
  }
}
