import { toDateOnly } from '../common/profile/age.js';
import type { PlanKind } from './plans.constants.js';

export interface AssignmentView {
  assignmentId: string;
  kind: PlanKind;
  planId: string;
  title: string;
  status: string;
  note: string | null;
  startDate: string | null;
  endDate: string | null;
  sentAt: string;
  viewedAt: string | null;
  assignedBy: { userId: string; name: string | null };
}

// One row per kind (D6): exactly one of workoutPlanId and dietPlanId is set on rows this module writes.
export const ASSIGNMENT_SELECT = {
  id: true,
  gymId: true,
  memberId: true,
  assignedById: true,
  workoutPlanId: true,
  dietPlanId: true,
  note: true,
  startDate: true,
  endDate: true,
  status: true,
  sentAt: true,
  viewedAt: true,
  workoutPlan: { select: { title: true } },
  dietPlan: { select: { title: true } },
  assignedBy: { select: { id: true, name: true } },
} as const;

export interface AssignmentRow {
  id: string;
  gymId: string;
  memberId: string;
  assignedById: string;
  workoutPlanId: string | null;
  dietPlanId: string | null;
  note: string | null;
  startDate: Date | null;
  endDate: Date | null;
  status: string;
  sentAt: Date;
  viewedAt: Date | null;
  workoutPlan: { title: string } | null;
  dietPlan: { title: string } | null;
  assignedBy: { id: string; name: string | null };
}

export const kindOf = (row: { workoutPlanId: string | null }): PlanKind => (row.workoutPlanId ? 'WORKOUT' : 'DIET');

export function toAssignmentView(row: AssignmentRow): AssignmentView {
  const kind = kindOf(row);
  return {
    assignmentId: row.id,
    kind,
    planId: (kind === 'WORKOUT' ? row.workoutPlanId : row.dietPlanId)!,
    title: (kind === 'WORKOUT' ? row.workoutPlan?.title : row.dietPlan?.title) ?? '',
    status: row.status,
    note: row.note,
    startDate: row.startDate ? toDateOnly(row.startDate) : null,
    endDate: row.endDate ? toDateOnly(row.endDate) : null,
    sentAt: row.sentAt.toISOString(),
    viewedAt: row.viewedAt ? row.viewedAt.toISOString() : null,
    assignedBy: { userId: row.assignedBy.id, name: row.assignedBy.name },
  };
}

// Filters for a kind, on rows that carry one plan each.
export const kindWhere = (kind: PlanKind | undefined) =>
  kind === 'WORKOUT' ? { workoutPlanId: { not: null } } : kind === 'DIET' ? { dietPlanId: { not: null } } : {};
