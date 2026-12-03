import { Injectable } from '@nestjs/common';
import { isUuid } from '../common/uuid.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { templateLimitReached, templateNotEditable, templateNotFound } from './plan-errors.js';
import { repoFor } from './plan-repos.js';
import type { ExerciseView, MealView, PlanContent, PlanRecord, PlanSummaryRecord } from './plan-repos.js';
import { MAX_TEMPLATES_PER_KIND } from './plans.constants.js';
import type { PlanKind } from './plans.constants.js';
import type { DietTemplateDto, TemplateListQuery, WorkoutTemplateDto } from './plans.schemas.js';
import { StaffAccessService } from './staff-access.js';
import type { Staff } from './staff-access.js';

export interface TemplateSummary {
  templateId: string;
  kind: PlanKind;
  title: string;
  description: string | null;
  itemCount: number;
  createdBy: { userId: string; name: string | null };
  createdAt: string;
  updatedAt: string;
}

export interface TemplateDetail extends TemplateSummary {
  targetCalories?: number | null; // diet only
  exercises?: ExerciseView[]; // workout only
  meals?: MealView[]; // diet only
}

export type TemplateBody = WorkoutTemplateDto | DietTemplateDto;

const summary = (r: PlanSummaryRecord): TemplateSummary => ({
  templateId: r.id,
  kind: r.kind,
  title: r.title,
  description: r.description,
  itemCount: r.itemCount,
  createdBy: r.createdBy,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});

export function toTemplateDetail(r: PlanRecord): TemplateDetail {
  const base = {
    templateId: r.id,
    kind: r.kind,
    title: r.title,
    description: r.description,
    itemCount: r.kind === 'WORKOUT' ? r.exercises.length : r.meals.length,
    createdBy: r.createdBy,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  };
  return r.kind === 'WORKOUT' ? { ...base, exercises: r.exercises } : { ...base, targetCalories: r.targetCalories, meals: r.meals };
}

function toContent(kind: PlanKind, body: TemplateBody): PlanContent {
  if (kind === 'WORKOUT') {
    const b = body as WorkoutTemplateDto;
    return {
      title: b.title,
      description: b.description ?? null,
      targetCalories: null,
      exercises: b.exercises.map((e) => ({
        dayLabel: e.dayLabel,
        exerciseName: e.exerciseName,
        sets: e.sets,
        reps: e.reps,
        restSeconds: e.restSeconds ?? null,
        notes: e.notes ?? null,
      })),
      meals: [],
    };
  }
  const b = body as DietTemplateDto;
  return {
    title: b.title,
    description: b.description ?? null,
    targetCalories: b.targetCalories ?? null,
    exercises: [],
    meals: b.meals.map((m) => ({
      dayLabel: m.dayLabel ?? null,
      mealName: m.mealName,
      timeOfDay: m.timeOfDay ?? null,
      description: m.description,
      calories: m.calories ?? null,
      proteinG: m.proteinG ?? null,
      carbsG: m.carbsG ?? null,
      fatG: m.fatG ?? null,
    })),
  };
}

// The gym's template library (D3): every staff member reads and sends all templates; only the creator or the
// owner changes or deletes one. Templates are not audited (D11).
@Injectable()
export class TemplatesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly staffAccess: StaffAccessService,
  ) {}

  async list(
    userId: string,
    gymId: string,
    kind: PlanKind,
    query: TemplateListQuery,
  ): Promise<{ items: TemplateSummary[]; nextCursor: string | null }> {
    await this.staffAccess.requireStaff(userId, gymId);
    const rows = await repoFor(kind).pageTemplates(this.prisma, gymId, query.limit + 1, query.cursor);
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return { items: page.map(summary), nextCursor: rows.length > query.limit && last ? last.id : null };
  }

  async get(userId: string, gymId: string, kind: PlanKind, templateId: string): Promise<TemplateDetail> {
    await this.staffAccess.requireStaff(userId, gymId);
    return toTemplateDetail(await this.findTemplate(gymId, kind, templateId));
  }

  // At most 200 templates of each kind per gym. The gym row is locked while counting, so two creates at the
  // same moment cannot both pass the limit.
  async create(userId: string, gymId: string, kind: PlanKind, body: TemplateBody): Promise<TemplateDetail> {
    const staff = await this.staffAccess.requireStaff(userId, gymId);
    this.staffAccess.assertWritable(staff);
    const repo = repoFor(kind);
    const id = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "gyms" WHERE "id" = ${gymId}::uuid FOR UPDATE`;
      if ((await repo.countTemplates(tx, gymId)) >= MAX_TEMPLATES_PER_KIND) throw templateLimitReached();
      return repo.create(tx, { gymId, createdById: userId, content: toContent(kind, body), isTemplate: true, sourceTemplateId: null });
    });
    return toTemplateDetail((await repo.findPlan(this.prisma, id))!);
  }

  // Full replace: title, description and every item.
  async replace(userId: string, gymId: string, kind: PlanKind, templateId: string, body: TemplateBody): Promise<TemplateDetail> {
    const staff = await this.staffAccess.requireStaff(userId, gymId);
    this.staffAccess.assertWritable(staff);
    const template = await this.findTemplate(gymId, kind, templateId);
    this.assertEditable(staff, template);
    const repo = repoFor(kind);
    await this.prisma.$transaction((tx) => repo.replace(tx, template.id, toContent(kind, body)));
    return toTemplateDetail((await repo.findPlan(this.prisma, template.id))!);
  }

  // A real delete: the items go with it. Copies already sent are separate rows and are not affected.
  async remove(userId: string, gymId: string, kind: PlanKind, templateId: string): Promise<void> {
    const staff = await this.staffAccess.requireStaff(userId, gymId);
    this.staffAccess.assertWritable(staff);
    const template = await this.findTemplate(gymId, kind, templateId);
    this.assertEditable(staff, template);
    await repoFor(kind).delete(this.prisma, template.id);
  }

  private async findTemplate(gymId: string, kind: PlanKind, templateId: string): Promise<PlanRecord> {
    if (!isUuid(templateId)) throw templateNotFound();
    const template = await repoFor(kind).findTemplate(this.prisma, gymId, templateId);
    if (!template) throw templateNotFound();
    return template;
  }

  private assertEditable(staff: Staff, template: PlanRecord): void {
    if (!staff.isOwner && template.createdBy.userId !== staff.userId) throw templateNotEditable();
  }
}
