import { Injectable } from '@nestjs/common';
import { fromDateOnly, istDateString } from '../common/profile/age.js';
import { isUuid } from '../common/uuid.js';
import { GymAccessService } from '../gyms/gym-access.service.js';
import { conflict } from '../gyms/gym-errors.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { checkCycleDates } from './fee-cycle-dates.js';
import type { CycleDates } from './fee-cycle-dates.js';
import {
  fieldError,
  memberNotFound,
  membershipNotFound,
  planNotFound,
} from './fee-errors.js';
import { loadFeeDetail } from './fee-reader.js';
import { FEE_DETAIL_SELECT, FEE_SELECT } from './fee-select.js';
import { feeStatusWhere } from './fee-status.js';
import { toFeeItem, toMyFeeItem } from './fee-view.js';
import type { FeeDetail, FeeItem, MyFeeItem } from './fee-view.js';
import type { AssignFeeDto, ListFeesQuery } from './fees.schemas.js';
import { fromPaise, toPaise } from './money.js';

// Either the normal client or the client of an interactive transaction. Both expose the same table delegates.
export type FeeDb = Pick<PrismaService, 'gymMember' | 'membershipPlan' | 'memberFee' | 'auditLog'>;

export interface AssignablePlan {
  id: string;
  name: string;
  durationDays: number;
  price: unknown; // Prisma Decimal; read with toPaise
  isActive: boolean;
}

export interface FeeCycleWrite {
  ownerId: string;
  gymId: string;
  gymMemberId: string;
  plan: AssignablePlan;
  dates: CycleDates;
  amountPaise: number;
  planPaise: number;
  amountReason: string | undefined;
  ip: string | undefined;
}

// What the member import needs to create a first cycle inside its own transaction. The amount is always the plan price.
export interface AssignWithinInput {
  ownerId: string;
  gymId: string;
  gymMemberId: string;
  planId: string;
  startDate: string;
  dueDate: string | undefined;
  today: string;
  ip: string | undefined;
}

@Injectable()
export class FeesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: GymAccessService,
  ) {}

  // Creates ONE fee cycle. A renewal is the same action with the next start date.
  async assign(
    ownerId: string,
    gymId: string,
    memberId: string,
    dto: AssignFeeDto,
    ip: string | undefined,
  ): Promise<FeeDetail> {
    const access = await this.access.requireOwner(ownerId, gymId);
    this.access.assertWritable(access);
    if (!isUuid(memberId)) throw memberNotFound();

    const member = await this.loadBillableMember(this.prisma, gymId, memberId);
    const plan = await this.loadAssignablePlan(this.prisma, gymId, dto.planId);

    const today = istDateString();
    const dates = checkCycleDates(today, dto.startDate, dto.dueDate, plan.durationDays);

    const planPaise = toPaise(plan.price);
    const amountPaise = dto.amount ?? planPaise;
    if (amountPaise !== planPaise && !dto.amountReason) {
      throw fieldError('amountReason', 'Give a reason when the amount differs from the plan price.');
    }

    await this.assertNoOverlap(this.prisma, member.id, dates);

    const feeId = await this.prisma.$transaction((tx) =>
      this.writeFeeCycle(tx, {
        ownerId,
        gymId,
        gymMemberId: member.id,
        plan,
        dates,
        amountPaise,
        planPaise,
        amountReason: dto.amountReason,
        ip,
      }),
    );
    return loadFeeDetail(this.prisma, gymId, feeId, today);
  }

  // The same checks and write as assign(), all through ONE client, at the plan price. Used by the member import
  // inside the transaction that also creates the membership. Does not check access and never opens a transaction.
  async assignWithin(tx: FeeDb, input: AssignWithinInput): Promise<string> {
    const member = await this.loadBillableMember(tx, input.gymId, input.gymMemberId);
    const plan = await this.loadAssignablePlan(tx, input.gymId, input.planId);
    const dates = checkCycleDates(input.today, input.startDate, input.dueDate, plan.durationDays);
    const planPaise = toPaise(plan.price);
    await this.assertNoOverlap(tx, member.id, dates);
    return this.writeFeeCycle(tx, {
      ownerId: input.ownerId,
      gymId: input.gymId,
      gymMemberId: member.id,
      plan,
      dates,
      amountPaise: planPaise,
      planPaise,
      amountReason: undefined,
      ip: input.ip,
    });
  }

  async loadBillableMember(db: FeeDb, gymId: string, memberId: string): Promise<{ id: string; status: string }> {
    const member = await db.gymMember.findFirst({
      where: { id: memberId, gymId, role: 'MEMBER' },
      select: { id: true, status: true },
    });
    if (!member) throw memberNotFound();
    if (member.status !== 'ACTIVE' && member.status !== 'INVITED') {
      throw conflict(
        'MEMBER_NOT_BILLABLE',
        'Fees can only be assigned to active or invited members. Pending requests must be approved first, and removed members get no new cycles.',
      );
    }
    return member;
  }

  async loadAssignablePlan(db: FeeDb, gymId: string, planId: string): Promise<AssignablePlan> {
    const plan = await db.membershipPlan.findFirst({
      where: { id: planId, gymId },
      select: { id: true, name: true, durationDays: true, price: true, isActive: true },
    });
    if (!plan) throw planNotFound();
    if (!plan.isActive) throw conflict('PLAN_INACTIVE', 'This plan is no longer active.');
    return plan;
  }

  // No overlapping cycles for the same member. Waived cycles do not count, so a mistaken cycle can be waived and re-assigned.
  async assertNoOverlap(
    db: FeeDb,
    gymMemberId: string,
    dates: Pick<CycleDates, 'periodStart' | 'periodEnd'>,
  ): Promise<void> {
    const overlap = await db.memberFee.findFirst({
      where: {
        gymMemberId,
        status: { in: ['PENDING', 'PARTIAL', 'PAID', 'OVERDUE'] },
        periodStart: { lte: fromDateOnly(dates.periodEnd) },
        periodEnd: { gte: fromDateOnly(dates.periodStart) },
      },
      select: { id: true },
    });
    if (overlap) {
      throw conflict('FEE_PERIOD_OVERLAP', 'This member already has a fee that covers some of these days.');
    }
  }

  // The fee row and its audit entry. Must be given a transaction client; never opens one itself.
  async writeFeeCycle(tx: FeeDb, input: FeeCycleWrite): Promise<string> {
    const { ownerId, gymId, plan, dates, amountPaise, planPaise } = input;
    const fee = await tx.memberFee.create({
      data: {
        gymId,
        gymMemberId: input.gymMemberId,
        planId: plan.id,
        periodStart: fromDateOnly(dates.periodStart),
        periodEnd: fromDateOnly(dates.periodEnd),
        dueDate: fromDateOnly(dates.dueDate),
        amount: fromPaise(amountPaise),
        amountPaid: 0,
        status: 'PENDING',
      },
      select: { id: true },
    });
    await tx.auditLog.create({
      data: {
        actorId: ownerId,
        gymId,
        action: 'fee.assigned',
        entityType: 'member_fee',
        entityId: fee.id,
        metadata: {
          planId: plan.id,
          planName: plan.name,
          amount: fromPaise(amountPaise),
          planPrice: fromPaise(planPaise),
          reason: amountPaise !== planPaise ? (input.amountReason ?? null) : null, // discount reasons live here: there is no column
          periodStart: dates.periodStart,
          periodEnd: dates.periodEnd,
          dueDate: dates.dueDate,
        },
        ip: input.ip ?? null,
      },
    });
    return fee.id;
  }

  async list(
    ownerId: string,
    gymId: string,
    query: ListFeesQuery,
  ): Promise<{ items: FeeItem[]; nextCursor: string | null }> {
    await this.access.requireOwner(ownerId, gymId);
    const today = istDateString();
    const todayDate = fromDateOnly(today);

    if (query.cursor) {
      const known = await this.prisma.memberFee.findFirst({
        where: { id: query.cursor, gymId },
        select: { id: true },
      });
      if (!known) throw fieldError('cursor', 'Invalid cursor');
    }

    const and: Array<Record<string, unknown>> = [];
    if (query.status) and.push(feeStatusWhere(query.status, todayDate));
    if (query.dueFrom !== undefined || query.dueTo !== undefined) {
      and.push({
        dueDate: {
          ...(query.dueFrom !== undefined ? { gte: fromDateOnly(query.dueFrom) } : {}),
          ...(query.dueTo !== undefined ? { lte: fromDateOnly(query.dueTo) } : {}),
        },
      });
    }
    const where: Record<string, unknown> = {
      gymId,
      ...(query.memberId ? { gymMemberId: query.memberId } : {}),
      ...(and.length > 0 ? { AND: and } : {}),
    };

    const rows = await this.prisma.memberFee.findMany({
      where: where as never,
      orderBy: [{ dueDate: 'asc' }, { id: 'asc' }],
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      select: FEE_SELECT,
    });

    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: page.map((row) => toFeeItem(row, today)),
      nextCursor: rows.length > query.limit && last ? last.id : null,
    };
  }

  async get(ownerId: string, gymId: string, feeId: string): Promise<FeeDetail> {
    await this.access.requireOwner(ownerId, gymId);
    return loadFeeDetail(this.prisma, gymId, feeId, istDateString());
  }

  // A member's own fees and receipts. Removed and merely invited people do not have access to the gym.
  async myFees(userId: string, gymId: string): Promise<{ items: MyFeeItem[] }> {
    const access = await this.access.requireMember(userId, gymId);
    if (!access.roles.includes('MEMBER')) throw membershipNotFound();

    const row = await this.prisma.gymMember.findFirst({
      where: { gymId, userId, role: 'MEMBER', status: 'ACTIVE' },
      select: { id: true },
    });
    if (!row) throw membershipNotFound();

    const today = istDateString();
    const fees = await this.prisma.memberFee.findMany({
      where: { gymMemberId: row.id },
      orderBy: [{ periodStart: 'desc' }, { id: 'asc' }],
      take: 100,
      select: FEE_DETAIL_SELECT,
    });
    return { items: fees.map((fee) => toMyFeeItem(fee, today)) };
  }
}