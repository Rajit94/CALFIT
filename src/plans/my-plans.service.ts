import { Injectable } from '@nestjs/common';
import { isUuid } from '../common/uuid.js';
import { issuesToException } from '../common/validation/validation-pipe.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ASSIGNMENT_SELECT, kindOf, kindWhere, toAssignmentView } from './assignment-view.js';
import type { AssignmentView } from './assignment-view.js';
import { planNotFound } from './plan-errors.js';
import { repoFor } from './plan-repos.js';
import type { ExerciseView, MealView } from './plan-repos.js';
import type { MyPlansQuery } from './plans.schemas.js';

export type MyPlanItem = AssignmentView & { gym: { gymId: string; gymName: string } };

export interface MyPlanDetail extends MyPlanItem {
  plan: {
    title: string;
    description: string | null;
    targetCalories?: number | null;
    exercises?: ExerciseView[];
    meals?: MealView[];
  };
}

// B5 and B6. A member sees plans only from gyms where their MEMBER row is ACTIVE (D7); read-only and suspended
// gyms are included, because reading always works (D9).
@Injectable()
export class MyPlansService {
  constructor(private readonly prisma: PrismaService) {}

  async list(userId: string, query: MyPlansQuery): Promise<{ items: MyPlanItem[]; nextCursor: string | null }> {
    const memberships = await this.activeMemberships(userId);
    const where = {
      memberId: { in: [...memberships.keys()] },
      status: query.status,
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
    return {
      items: page.map((r) => ({ ...toAssignmentView(r), gym: memberships.get(r.memberId)!.gym })),
      nextCursor: rows.length > query.limit && last ? last.id : null,
    };
  }

  // The first time a plan is opened, viewedAt is set (once: a conditional update).
  async get(userId: string, assignmentId: string): Promise<MyPlanDetail> {
    if (!isUuid(assignmentId)) throw planNotFound();
    const memberships = await this.activeMemberships(userId);
    let row = await this.prisma.planAssignment.findUnique({ where: { id: assignmentId }, select: ASSIGNMENT_SELECT });
    const membership = row ? memberships.get(row.memberId) : undefined;
    if (!row || !membership) throw planNotFound();

    if (row.viewedAt === null) {
      await this.prisma.planAssignment.updateMany({ where: { id: row.id, viewedAt: null }, data: { viewedAt: new Date() } });
      row = (await this.prisma.planAssignment.findUnique({ where: { id: row.id }, select: ASSIGNMENT_SELECT }))!;
    }

    const kind = kindOf(row);
    const plan = await repoFor(kind).findPlan(this.prisma, (kind === 'WORKOUT' ? row.workoutPlanId : row.dietPlanId)!);
    if (!plan) throw planNotFound();
    return {
      ...toAssignmentView(row),
      gym: membership.gym,
      plan:
        kind === 'WORKOUT'
          ? { title: plan.title, description: plan.description, exercises: plan.exercises }
          : { title: plan.title, description: plan.description, targetCalories: plan.targetCalories, meals: plan.meals },
    };
  }

  // MEMBER rows that are ACTIVE, keyed by the row id.
  private async activeMemberships(userId: string): Promise<Map<string, { gym: { gymId: string; gymName: string } }>> {
    const rows = await this.prisma.gymMember.findMany({
      where: { userId, role: 'MEMBER', status: 'ACTIVE' },
      select: { id: true, gymId: true, gym: { select: { name: true } } },
    });
    return new Map(rows.map((r) => [r.id, { gym: { gymId: r.gymId, gymName: r.gym.name } }] as const));
  }
}
