import { Injectable, Optional } from '@nestjs/common';
import { fromDateOnly } from '../common/profile/age.js';
import { isUuid } from '../common/uuid.js';
import { issuesToException } from '../common/validation/validation-pipe.js';
import { gymForbidden } from '../gyms/gym-errors.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ASSIGNMENT_SELECT, kindOf, kindWhere, toAssignmentView } from './assignment-view.js';
import type { AssignmentView } from './assignment-view.js';
import {
  assignmentAlreadyArchived,
  assignmentNotFound,
  memberNotActive,
  memberNotAssigned,
  memberNotFound,
  templateNotFound,
} from './plan-errors.js';
import { repoFor } from './plan-repos.js';
import type { PlanKind } from './plans.constants.js';
import type { HistoryQuery, SendPlanDto } from './plans.schemas.js';
import { StaffAccessService } from './staff-access.js';
import type { Staff } from './staff-access.js';
import { NotificationsService } from '../notifications/notifications.service.js';

@Injectable()
export class PlanSendingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly staffAccess: StaffAccessService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  // B2. Clones each chosen template into a fixed copy and assigns it, one row per kind (D6), archiving the
  // member's previous ACTIVE plan of that kind (D5). The owner may send to any ACTIVE member; a trainer only to
  // members assigned to them (D4). Everything runs in one transaction holding the member row lock, so two sends
  // at the same moment cannot leave two ACTIVE plans of one kind; any failure writes nothing.
  async send(
    userId: string,
    gymId: string,
    memberId: string,
    dto: SendPlanDto,
    ip: string | undefined,
  ): Promise<{ assignments: AssignmentView[] }> {
    const staff = await this.staffAccess.requireStaff(userId, gymId);
    this.staffAccess.assertWritable(staff);
    const member = await this.findMember(gymId, memberId);
    if (member.status !== 'ACTIVE') throw memberNotActive();
    if (!staff.isOwner) await this.assertAssigned(this.prisma, staff, member.id);

    const chosen: Array<{ kind: PlanKind; templateId: string }> = [];
    if (dto.workoutTemplateId) chosen.push({ kind: 'WORKOUT', templateId: dto.workoutTemplateId });
    if (dto.dietTemplateId) chosen.push({ kind: 'DIET', templateId: dto.dietTemplateId });

    const ids = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "gym_members" WHERE "id" = ${member.id}::uuid FOR UPDATE`;
      // Checked again under the lock.
      const current = await tx.gymMember.findUnique({ where: { id: member.id }, select: { status: true } });
      if (current?.status !== 'ACTIVE') throw memberNotActive();
      if (!staff.isOwner) await this.assertAssigned(tx, staff, member.id);

      const created: string[] = [];
      for (const { kind, templateId } of chosen) {
        const repo = repoFor(kind);
        const template = await repo.findTemplate(tx, gymId, templateId);
        if (!template) throw templateNotFound();
        // The copy is credited to the template's author (D8); assignedById records who sent it.
        const planId = await repo.create(tx, {
          gymId,
          createdById: template.createdBy.userId,
          content: template,
          isTemplate: false,
          sourceTemplateId: template.id,
        });
        const previous = await tx.planAssignment.findFirst({
          where: { gymId, memberId: member.id, status: 'ACTIVE', ...kindWhere(kind) },
          select: { id: true },
        });
        if (previous) {
          await tx.planAssignment.update({ where: { id: previous.id }, data: { status: 'ARCHIVED' } });
        }
        const assignment = await tx.planAssignment.create({
          data: {
            gymId,
            memberId: member.id,
            assignedById: userId,
            ...(kind === 'WORKOUT' ? { workoutPlanId: planId } : { dietPlanId: planId }),
            note: dto.note ?? null,
            startDate: dto.startDate ? fromDateOnly(dto.startDate) : null,
            endDate: dto.endDate ? fromDateOnly(dto.endDate) : null,
            status: 'ACTIVE',
          },
          select: { id: true },
        });
        await tx.auditLog.create({
          data: {
            actorId: userId,
            gymId,
            action: 'plan.sent',
            entityType: 'plan_assignment',
            entityId: assignment.id,
            metadata: { kind, templateId, planId, memberId: member.id, replacedAssignmentId: previous?.id ?? null },
            ip: ip ?? null,
          },
        });
        created.push(assignment.id);
      }
      return created;
    });

    const rows = await this.prisma.planAssignment.findMany({ where: { id: { in: ids } }, select: ASSIGNMENT_SELECT });
    const order = new Map(ids.map((id, i) => [id, i] as const));
    rows.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
    if (member.userId) {
      const kinds = chosen.map(({ kind }) => kind.toLowerCase());
      await this.notifications?.dispatch([{
        userId: member.userId,
        type: 'NEW_PLAN',
        title: 'New plan assigned',
        body: `Your ${kinds.join(' and ')} plan${kinds.length > 1 ? 's are' : ' is'} ready.`,
        gymId,
        data: { gymId, memberId: member.id },
      }]);
    }
    return { assignments: rows.map(toAssignmentView) };
  }

  // B3. Summaries only (C4), newest first.
  async history(
    userId: string,
    gymId: string,
    memberId: string,
    query: HistoryQuery,
  ): Promise<{ items: AssignmentView[]; nextCursor: string | null }> {
    const staff = await this.staffAccess.requireStaff(userId, gymId);
    const member = await this.findMember(gymId, memberId);
    if (!staff.isOwner) await this.assertAssigned(this.prisma, staff, member.id);

    const where = {
      gymId,
      memberId: member.id,
      ...(query.status ? { status: query.status } : {}),
      ...kindWhere(query.kind),
    };
    if (query.cursor) {
      const known = await this.prisma.planAssignment.findFirst({ where: { ...where, id: query.cursor }, select: { id: true } });
      if (!known) throw issuesToException([{ message: 'Invalid cursor', path: ['cursor'] }]);
    }
    const rows = await this.prisma.planAssignment.findMany({
      where,
      orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      select: ASSIGNMENT_SELECT,
    });
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return { items: page.map(toAssignmentView), nextCursor: rows.length > query.limit && last ? last.id : null };
  }

  // B4. The owner, or the trainer who sent it. ACTIVE -> ARCHIVED under the same member row lock as sending.
  async archive(userId: string, gymId: string, assignmentId: string, ip: string | undefined): Promise<AssignmentView> {
    const staff = await this.staffAccess.requireStaff(userId, gymId);
    this.staffAccess.assertWritable(staff);
    if (!isUuid(assignmentId)) throw assignmentNotFound();
    const row = await this.prisma.planAssignment.findFirst({
      where: { id: assignmentId, gymId },
      select: { id: true, memberId: true, assignedById: true, status: true, workoutPlanId: true },
    });
    if (!row) throw assignmentNotFound();
    if (!staff.isOwner && row.assignedById !== userId) throw gymForbidden();
    if (row.status === 'ARCHIVED') throw assignmentAlreadyArchived();

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "gym_members" WHERE "id" = ${row.memberId}::uuid FOR UPDATE`;
      const result = await tx.planAssignment.updateMany({
        where: { id: row.id, status: 'ACTIVE' },
        data: { status: 'ARCHIVED' },
      });
      if (result.count !== 1) throw assignmentAlreadyArchived();
      await tx.auditLog.create({
        data: {
          actorId: userId,
          gymId,
          action: 'plan.archived',
          entityType: 'plan_assignment',
          entityId: row.id,
          metadata: { kind: kindOf(row), memberId: row.memberId },
          ip: ip ?? null,
        },
      });
    });
    const updated = await this.prisma.planAssignment.findUniqueOrThrow({ where: { id: row.id }, select: ASSIGNMENT_SELECT });
    return toAssignmentView(updated);
  }

  // ---------------------------------------------------------------- internals

  private async findMember(gymId: string, memberId: string): Promise<{ id: string; status: string; userId: string | null }> {
    if (!isUuid(memberId)) throw memberNotFound();
    const member = await this.prisma.gymMember.findFirst({
      where: { id: memberId, gymId, role: 'MEMBER' },
      select: { id: true, status: true, userId: true },
    });
    if (!member) throw memberNotFound();
    return member;
  }

  // A trainer must be ACTIVE (requireStaff) and assigned to the member.
  private async assertAssigned(
    db: Pick<PrismaService, 'trainerAssignment'>,
    staff: Staff,
    memberRowId: string,
  ): Promise<void> {
    if (staff.trainerRowId === null) throw memberNotAssigned();
    const link = await db.trainerAssignment.findUnique({
      where: { trainerId_memberId: { trainerId: staff.trainerRowId, memberId: memberRowId } },
      select: { id: true },
    });
    if (!link) throw memberNotAssigned();
  }
}
