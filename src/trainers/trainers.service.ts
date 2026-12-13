import { Injectable } from '@nestjs/common';
import { maskPhone } from '../auth/validation.js';
import { pageByName } from '../common/name-page.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { isUuid } from '../common/uuid.js';
import { GymAccessService } from '../gyms/gym-access.service.js';
import { gymForbidden } from '../gyms/gym-errors.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  alreadyTrainer,
  invitationNotFound,
  memberNotActive,
  memberNotFound,
  trainerAssignmentNotFound,
  trainerExists,
  trainerIsOwner,
  trainerNotActive,
  trainerNotFound,
  trainerNotRemovable,
} from './trainer-errors.js';
import type { AssignedMembersQuery, InviteTrainerDto, ListTrainersQuery } from './trainers.schemas.js';

export interface TrainerItem {
  trainerId: string;
  userId: string | null;
  status: string;
  registered: boolean;
  name: string | null;
  username: string | null;
  avatarUrl: string | null;
  phone: string | null; // full number only for ACTIVE and INVITED trainers, as in the member list
  phoneMasked: string | null;
  joinedAt: string | null;
  addedAt: string;
  removedAt: string | null;
  assignedMembers: number; // ACTIVE members currently assigned
}

export interface AssignedMember {
  memberId: string;
  userId: string | null;
  name: string | null;
  username: string | null;
  avatarUrl: string | null;
  assignedAt: string;
}

export interface AssignResult {
  trainerId: string;
  memberId: string;
  assignedAt: string;
  created: boolean;
}

const TRAINER_SELECT = {
  id: true,
  status: true,
  userId: true,
  invitedName: true,
  invitedPhone: true,
  joinedAt: true,
  removedAt: true,
  createdAt: true,
  user: { select: { name: true, username: true, avatarUrl: true, phone: true } },
} as const;

interface TrainerRow {
  id: string;
  status: string;
  userId: string | null;
  invitedName: string | null;
  invitedPhone: string | null;
  joinedAt: Date | null;
  removedAt: Date | null;
  createdAt: Date;
  user: { name: string | null; username: string | null; avatarUrl: string | null; phone: string } | null;
}

const FULL_PHONE_STATUSES = new Set(['ACTIVE', 'INVITED']);
const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

function toTrainerItem(row: TrainerRow, assignedMembers: number): TrainerItem {
  const rawPhone = row.user?.phone ?? row.invitedPhone;
  return {
    trainerId: row.id,
    userId: row.userId,
    status: row.status,
    registered: row.userId !== null,
    name: row.user?.name ?? row.invitedName,
    username: row.user?.username ?? null,
    avatarUrl: row.user?.avatarUrl ?? null,
    phone: rawPhone && FULL_PHONE_STATUSES.has(row.status) ? rawPhone : null,
    phoneMasked: rawPhone ? maskPhone(rawPhone) : null,
    joinedAt: iso(row.joinedAt),
    addedAt: row.createdAt.toISOString(),
    removedAt: iso(row.removedAt),
    assignedMembers,
  };
}

@Injectable()
export class TrainersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: GymAccessService,
  ) {}

  // A1. The same rules as adding a member, for the TRAINER role. A removed trainer row is reused.
  async invite(ownerId: string, gymId: string, dto: InviteTrainerDto, ip: string | undefined): Promise<TrainerItem> {
    const access = await this.access.requireOwner(ownerId, gymId);
    this.access.assertWritable(access);

    const owner = await this.prisma.user.findUnique({ where: { id: ownerId }, select: { phone: true } });
    if (owner?.phone === dto.phone) throw trainerIsOwner();

    // First by the invited number, then through a registered person with this number.
    let existing = await this.prisma.gymMember.findFirst({
      where: { gymId, role: 'TRAINER', invitedPhone: dto.phone },
      select: { id: true, status: true },
    });
    if (!existing) {
      const person = await this.prisma.user.findUnique({ where: { phone: dto.phone }, select: { id: true } });
      if (person) {
        existing = await this.prisma.gymMember.findFirst({
          where: { gymId, role: 'TRAINER', userId: person.id },
          select: { id: true, status: true },
        });
      }
    }
    if (existing && existing.status !== 'REMOVED') throw trainerExists();

    let trainerId: string;
    try {
      trainerId = await this.prisma.$transaction(async (tx) => {
        let id: string;
        if (existing) {
          const result = await tx.gymMember.updateMany({
            where: { id: existing.id, status: 'REMOVED' },
            data: {
              status: 'INVITED',
              invitedName: dto.name,
              invitedPhone: dto.phone,
              removedAt: null,
              approvedAt: null,
            },
          });
          if (result.count !== 1) throw trainerExists();
          id = existing.id;
        } else {
          const created = await tx.gymMember.create({
            data: { gymId, role: 'TRAINER', status: 'INVITED', invitedName: dto.name, invitedPhone: dto.phone },
            select: { id: true },
          });
          id = created.id;
        }
        await tx.auditLog.create({
          data: {
            actorId: ownerId,
            gymId,
            action: 'trainer.invited',
            entityType: 'gym_member',
            entityId: id,
            metadata: { reInvited: existing !== null },
            ip: ip ?? null,
          },
        });
        return id;
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw trainerExists();
      throw error;
    }
    const row = await this.prisma.gymMember.findUniqueOrThrow({ where: { id: trainerId }, select: TRAINER_SELECT });
    return toTrainerItem(row, 0);
  }

  // A2. Default: ACTIVE and INVITED. Sorted by name.
  async list(
    ownerId: string,
    gymId: string,
    query: ListTrainersQuery,
  ): Promise<{ items: TrainerItem[]; nextCursor: string | null }> {
    await this.access.requireOwner(ownerId, gymId);
    const statuses = query.status ? [query.status] : ['ACTIVE' as const, 'INVITED' as const];
    const rows = await this.prisma.gymMember.findMany({
      where: { gymId, role: 'TRAINER', status: { in: statuses } },
      select: TRAINER_SELECT,
    });
    const counts = await this.activeAssignmentCounts(rows.map((r) => r.id));
    const items = rows.map((r) => toTrainerItem(r, counts.get(r.id) ?? 0));
    return pageByName(items, (i) => i.name, (i) => i.trainerId, query.limit, query.cursor);
  }

  // A3. ACTIVE or INVITED -> REMOVED; all of the trainer's member assignments are deleted (D8).
  async remove(ownerId: string, gymId: string, trainerId: string, ip: string | undefined): Promise<void> {
    const access = await this.access.requireOwner(ownerId, gymId);
    this.access.assertWritable(access);
    const row = await this.findTrainerRow(gymId, trainerId);
    if (row.status !== 'ACTIVE' && row.status !== 'INVITED') throw trainerNotRemovable();

    await this.prisma.$transaction(async (tx) => {
      const result = await tx.gymMember.updateMany({
        where: { id: row.id, gymId, role: 'TRAINER', status: { in: ['ACTIVE', 'INVITED'] } },
        data: { status: 'REMOVED', removedAt: new Date() },
      });
      if (result.count !== 1) throw trainerNotRemovable();
      const unassigned = await tx.trainerAssignment.deleteMany({ where: { trainerId: row.id } });
      await tx.auditLog.create({
        data: {
          actorId: ownerId,
          gymId,
          action: 'trainer.removed',
          entityType: 'gym_member',
          entityId: row.id,
          metadata: { previousStatus: row.status, unassignedMembers: unassigned.count },
          ip: ip ?? null,
        },
      });
    });
  }

  // A4. The invited trainer accepts. Changing the membership is a write, so the gym must be writable (D9):
  // GYM_READ_ONLY or GYM_SUSPENDED, from the same assertWritable() every other write uses.
  async accept(
    userId: string,
    gymId: string,
    ip: string | undefined,
  ): Promise<{ gymId: string; gymName: string; status: 'ACTIVE' }> {
    if (!isUuid(gymId)) throw invitationNotFound();
    const row = await this.prisma.gymMember.findFirst({
      where: { gymId, userId, role: 'TRAINER' },
      select: {
        id: true,
        status: true,
        joinedAt: true,
        gym: { select: { name: true, status: true, subscription: { select: { status: true, trialEndsAt: true } } } },
      },
    });
    if (!row) throw invitationNotFound();
    if (row.status === 'ACTIVE') throw alreadyTrainer();
    if (row.status !== 'INVITED') throw invitationNotFound();
    this.access.assertWritable({
      gymId,
      roles: [],
      gymStatus: row.gym.status,
      subscriptionStatus: row.gym.subscription?.status ?? null,
      trialEndsAt: row.gym.subscription?.trialEndsAt ?? null,
    });

    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      // Only succeeds while the row is still INVITED, so two taps cannot both win.
      const result = await tx.gymMember.updateMany({
        where: { id: row.id, status: 'INVITED' },
        data: { status: 'ACTIVE', joinedAt: row.joinedAt ?? now, approvedAt: now, removedAt: null },
      });
      if (result.count !== 1) throw alreadyTrainer();
      await tx.auditLog.create({
        data: {
          actorId: userId,
          gymId,
          action: 'trainer.accepted',
          entityType: 'gym_member',
          entityId: row.id,
          metadata: {},
          ip: ip ?? null,
        },
      });
    });
    return { gymId, gymName: row.gym.name, status: 'ACTIVE' };
  }

  // A5. Idempotent: an existing assignment answers created: false and writes nothing.
  async assign(
    ownerId: string,
    gymId: string,
    trainerId: string,
    memberId: string,
    ip: string | undefined,
  ): Promise<AssignResult> {
    const access = await this.access.requireOwner(ownerId, gymId);
    this.access.assertWritable(access);
    const trainer = await this.findTrainerRow(gymId, trainerId);
    if (trainer.status !== 'ACTIVE') throw trainerNotActive();
    if (!isUuid(memberId)) throw memberNotFound();
    const member = await this.prisma.gymMember.findFirst({
      where: { id: memberId, gymId, role: 'MEMBER' },
      select: { id: true, status: true },
    });
    if (!member) throw memberNotFound();
    if (member.status !== 'ACTIVE') throw memberNotActive();

    const existing = () =>
      this.prisma.trainerAssignment.findUnique({
        where: { trainerId_memberId: { trainerId: trainer.id, memberId: member.id } },
        select: { createdAt: true },
      });
    const found = await existing();
    if (found) return { trainerId: trainer.id, memberId: member.id, assignedAt: found.createdAt.toISOString(), created: false };

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const row = await tx.trainerAssignment.create({
          data: { gymId, trainerId: trainer.id, memberId: member.id },
          select: { id: true, createdAt: true },
        });
        await tx.auditLog.create({
          data: {
            actorId: ownerId,
            gymId,
            action: 'trainer.member_assigned',
            entityType: 'trainer_assignment',
            entityId: row.id,
            metadata: { trainerId: trainer.id, memberId: member.id },
            ip: ip ?? null,
          },
        });
        return row;
      });
      return { trainerId: trainer.id, memberId: member.id, assignedAt: created.createdAt.toISOString(), created: true };
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const raced = await existing(); // assigned by a simultaneous request: same answer as an existing one
      if (!raced) throw error;
      return { trainerId: trainer.id, memberId: member.id, assignedAt: raced.createdAt.toISOString(), created: false };
    }
  }

  // A6.
  async unassign(
    ownerId: string,
    gymId: string,
    trainerId: string,
    memberId: string,
    ip: string | undefined,
  ): Promise<void> {
    const access = await this.access.requireOwner(ownerId, gymId);
    this.access.assertWritable(access);
    const trainer = await this.findTrainerRow(gymId, trainerId);
    if (!isUuid(memberId)) throw trainerAssignmentNotFound();
    const row = await this.prisma.trainerAssignment.findFirst({
      where: { gymId, trainerId: trainer.id, memberId },
      select: { id: true },
    });
    if (!row) throw trainerAssignmentNotFound();

    await this.prisma.$transaction(async (tx) => {
      const result = await tx.trainerAssignment.deleteMany({ where: { id: row.id } });
      if (result.count !== 1) throw trainerAssignmentNotFound();
      await tx.auditLog.create({
        data: {
          actorId: ownerId,
          gymId,
          action: 'trainer.member_unassigned',
          entityType: 'trainer_assignment',
          entityId: row.id,
          metadata: { trainerId: trainer.id, memberId },
          ip: ip ?? null,
        },
      });
    });
  }

  // A7. The owner, for any trainer; a trainer, for themselves only. "me" is the caller's own trainer row (C3).
  // Only ACTIVE members are listed, by name. No phone numbers.
  async assignedMembers(
    userId: string,
    gymId: string,
    trainerIdParam: string,
    query: AssignedMembersQuery,
  ): Promise<{ items: AssignedMember[]; nextCursor: string | null }> {
    const access = await this.access.requireMember(userId, gymId);
    const isOwner = access.roles.includes('OWNER');
    if (!isOwner && !access.roles.includes('TRAINER')) throw gymForbidden();

    let trainerId: string;
    if (trainerIdParam === 'me') {
      const own = await this.prisma.gymMember.findFirst({
        where: { gymId, userId, role: 'TRAINER', status: 'ACTIVE' },
        select: { id: true },
      });
      if (!own) throw trainerNotFound();
      trainerId = own.id;
    } else {
      const row = await this.findTrainerRow(gymId, trainerIdParam);
      if (!isOwner && row.userId !== userId) throw gymForbidden();
      trainerId = row.id;
    }

    const links = await this.prisma.trainerAssignment.findMany({
      where: { gymId, trainerId },
      select: { memberId: true, createdAt: true },
    });
    const members = await this.prisma.gymMember.findMany({
      where: { id: { in: links.map((l) => l.memberId) }, gymId, role: 'MEMBER', status: 'ACTIVE' },
      select: { id: true, userId: true, invitedName: true, user: { select: { name: true, username: true, avatarUrl: true } } },
    });
    const assignedAt = new Map(links.map((l) => [l.memberId, l.createdAt] as const));
    const items: AssignedMember[] = members.map((m) => ({
      memberId: m.id,
      userId: m.userId,
      name: m.user?.name ?? m.invitedName,
      username: m.user?.username ?? null,
      avatarUrl: m.user?.avatarUrl ?? null,
      assignedAt: assignedAt.get(m.id)!.toISOString(),
    }));
    return pageByName(items, (i) => i.name, (i) => i.memberId, query.limit, query.cursor);
  }

  // ---------------------------------------------------------------- internals

  private async findTrainerRow(gymId: string, trainerId: string): Promise<{ id: string; status: string; userId: string | null }> {
    if (!isUuid(trainerId)) throw trainerNotFound();
    const row = await this.prisma.gymMember.findFirst({
      where: { id: trainerId, gymId, role: 'TRAINER' },
      select: { id: true, status: true, userId: true },
    });
    if (!row) throw trainerNotFound();
    return row;
  }

  private async activeAssignmentCounts(trainerIds: string[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (trainerIds.length === 0) return counts;
    const links = await this.prisma.trainerAssignment.findMany({
      where: { trainerId: { in: trainerIds } },
      select: { trainerId: true, memberId: true },
    });
    const active = await this.prisma.gymMember.findMany({
      where: { id: { in: links.map((l) => l.memberId) }, status: 'ACTIVE' },
      select: { id: true },
    });
    const activeIds = new Set(active.map((a) => a.id));
    for (const l of links) if (activeIds.has(l.memberId)) counts.set(l.trainerId, (counts.get(l.trainerId) ?? 0) + 1);
    return counts;
  }
}
