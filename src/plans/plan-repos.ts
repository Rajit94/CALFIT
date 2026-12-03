import { issuesToException } from '../common/validation/validation-pipe.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { PlanKind } from './plans.constants.js';

// Storage for the two plan kinds behind one interface. Templates (isTemplate = true) live in the gym's library;
// sent copies (isTemplate = false, sourceTemplateId set) are fixed snapshots attached to assignments.

export type PlanDb = Pick<PrismaService, 'workoutPlan' | 'dietPlan'>;

export interface ExerciseView {
  dayLabel: string;
  exerciseName: string;
  sets: number;
  reps: string;
  restSeconds: number | null;
  notes: string | null;
}

export interface MealView {
  dayLabel: string | null;
  mealName: string;
  timeOfDay: string | null;
  description: string;
  calories: number | null;
  proteinG: number | null;
  carbsG: number | null;
  fatG: number | null;
}

// The content of a plan, in the order the items are shown. Used to create, replace and clone.
export interface PlanContent {
  title: string;
  description: string | null;
  targetCalories: number | null; // diet only
  exercises: ExerciseView[]; // workout only
  meals: MealView[]; // diet only
}

export interface PlanRecord extends PlanContent {
  id: string;
  kind: PlanKind;
  createdBy: { userId: string; name: string | null };
  createdAt: Date;
  updatedAt: Date;
}

export interface PlanSummaryRecord {
  id: string;
  kind: PlanKind;
  title: string;
  description: string | null;
  itemCount: number;
  createdBy: { userId: string; name: string | null };
  createdAt: Date;
  updatedAt: Date;
}

export interface PlanRepo {
  kind: PlanKind;
  countTemplates(db: PlanDb, gymId: string): Promise<number>;
  pageTemplates(db: PlanDb, gymId: string, limit: number, cursor: string | undefined): Promise<PlanSummaryRecord[]>;
  findTemplate(db: PlanDb, gymId: string, id: string): Promise<PlanRecord | null>;
  findPlan(db: PlanDb, id: string): Promise<PlanRecord | null>;
  create(
    db: PlanDb,
    input: { gymId: string; createdById: string; content: PlanContent; isTemplate: boolean; sourceTemplateId: string | null },
  ): Promise<string>;
  replace(db: PlanDb, id: string, content: PlanContent): Promise<void>;
  delete(db: PlanDb, id: string): Promise<void>;
}

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const invalidCursor = () => issuesToException([{ message: 'Invalid cursor', path: ['cursor'] }]);
const CREATED_BY = { select: { id: true, name: true } } as const;

// ---------------------------------------------------------------- workout

const EXERCISE_FIELDS = {
  dayLabel: true,
  sortOrder: true,
  exerciseName: true,
  sets: true,
  reps: true,
  restSeconds: true,
  notes: true,
} as const;

type WorkoutRow = {
  id: string;
  title: string;
  description: string | null;
  createdAt: Date;
  updatedAt: Date;
  createdBy: { id: string; name: string | null };
  exercises: Array<{ dayLabel: string; exerciseName: string; sets: number; reps: string; restSeconds: number | null; notes: string | null }>;
};

const toWorkout = (r: WorkoutRow): PlanRecord => ({
  id: r.id,
  kind: 'WORKOUT',
  title: r.title,
  description: r.description,
  targetCalories: null,
  exercises: r.exercises.map((e) => ({
    dayLabel: e.dayLabel,
    exerciseName: e.exerciseName,
    sets: e.sets,
    reps: e.reps,
    restSeconds: e.restSeconds,
    notes: e.notes,
  })),
  meals: [],
  createdBy: { userId: r.createdBy.id, name: r.createdBy.name },
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

const WORKOUT_SELECT = {
  id: true,
  title: true,
  description: true,
  createdAt: true,
  updatedAt: true,
  createdBy: CREATED_BY,
  exercises: { select: EXERCISE_FIELDS, orderBy: { sortOrder: 'asc' } },
} as const;

const exerciseRows = (items: ExerciseView[]) =>
  items.map((e, i) => ({
    dayLabel: e.dayLabel,
    sortOrder: i,
    exerciseName: e.exerciseName,
    sets: e.sets,
    reps: e.reps,
    restSeconds: e.restSeconds,
    notes: e.notes,
  }));

export const workoutRepo: PlanRepo = {
  kind: 'WORKOUT',
  countTemplates: (db, gymId) => db.workoutPlan.count({ where: { gymId, isTemplate: true } }),
  async pageTemplates(db, gymId, limit, cursor) {
    const where = { gymId, isTemplate: true };
    if (cursor && !(await db.workoutPlan.findFirst({ where: { ...where, id: cursor }, select: { id: true } }))) {
      throw invalidCursor();
    }
    const rows = await db.workoutPlan.findMany({
      where,
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: limit,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, title: true, description: true, createdAt: true, updatedAt: true, createdBy: CREATED_BY, _count: { select: { exercises: true } } },
    });
    return rows.map((r) => ({
      id: r.id,
      kind: 'WORKOUT' as const,
      title: r.title,
      description: r.description,
      itemCount: r._count.exercises,
      createdBy: { userId: r.createdBy.id, name: r.createdBy.name },
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));
  },
  async findTemplate(db, gymId, id) {
    const row = await db.workoutPlan.findFirst({ where: { id, gymId, isTemplate: true }, select: WORKOUT_SELECT });
    return row ? toWorkout(row) : null;
  },
  async findPlan(db, id) {
    const row = await db.workoutPlan.findUnique({ where: { id }, select: WORKOUT_SELECT });
    return row ? toWorkout(row) : null;
  },
  async create(db, input) {
    const row = await db.workoutPlan.create({
      data: {
        gymId: input.gymId,
        createdById: input.createdById,
        title: input.content.title,
        description: input.content.description,
        isTemplate: input.isTemplate,
        sourceTemplateId: input.sourceTemplateId,
        exercises: { create: exerciseRows(input.content.exercises) },
      },
      select: { id: true },
    });
    return row.id;
  },
  async replace(db, id, content) {
    await db.workoutPlan.update({
      where: { id },
      data: {
        title: content.title,
        description: content.description,
        exercises: { deleteMany: {}, create: exerciseRows(content.exercises) },
      },
    });
  },
  async delete(db, id) {
    await db.workoutPlan.delete({ where: { id } });
  },
};

// ---------------------------------------------------------------- diet

type DietRow = {
  id: string;
  title: string;
  description: string | null;
  targetCalories: number | null;
  createdAt: Date;
  updatedAt: Date;
  createdBy: { id: string; name: string | null };
  meals: Array<{
    dayLabel: string | null;
    mealName: string;
    timeOfDay: string | null;
    description: string;
    calories: number | null;
    proteinG: unknown;
    carbsG: unknown;
    fatG: unknown;
  }>;
};

const toDiet = (r: DietRow): PlanRecord => ({
  id: r.id,
  kind: 'DIET',
  title: r.title,
  description: r.description,
  targetCalories: r.targetCalories,
  exercises: [],
  meals: r.meals.map((m) => ({
    dayLabel: m.dayLabel,
    mealName: m.mealName,
    timeOfDay: m.timeOfDay,
    description: m.description,
    calories: m.calories,
    proteinG: num(m.proteinG),
    carbsG: num(m.carbsG),
    fatG: num(m.fatG),
  })),
  createdBy: { userId: r.createdBy.id, name: r.createdBy.name },
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

const MEAL_FIELDS = {
  dayLabel: true,
  sortOrder: true,
  mealName: true,
  timeOfDay: true,
  description: true,
  calories: true,
  proteinG: true,
  carbsG: true,
  fatG: true,
} as const;

const DIET_SELECT = {
  id: true,
  title: true,
  description: true,
  targetCalories: true,
  createdAt: true,
  updatedAt: true,
  createdBy: CREATED_BY,
  meals: { select: MEAL_FIELDS, orderBy: { sortOrder: 'asc' } },
} as const;

const mealRows = (items: MealView[]) =>
  items.map((m, i) => ({
    dayLabel: m.dayLabel,
    sortOrder: i,
    mealName: m.mealName,
    timeOfDay: m.timeOfDay,
    description: m.description,
    calories: m.calories,
    proteinG: m.proteinG,
    carbsG: m.carbsG,
    fatG: m.fatG,
  }));

export const dietRepo: PlanRepo = {
  kind: 'DIET',
  countTemplates: (db, gymId) => db.dietPlan.count({ where: { gymId, isTemplate: true } }),
  async pageTemplates(db, gymId, limit, cursor) {
    const where = { gymId, isTemplate: true };
    if (cursor && !(await db.dietPlan.findFirst({ where: { ...where, id: cursor }, select: { id: true } }))) {
      throw invalidCursor();
    }
    const rows = await db.dietPlan.findMany({
      where,
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: limit,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, title: true, description: true, createdAt: true, updatedAt: true, createdBy: CREATED_BY, _count: { select: { meals: true } } },
    });
    return rows.map((r) => ({
      id: r.id,
      kind: 'DIET' as const,
      title: r.title,
      description: r.description,
      itemCount: r._count.meals,
      createdBy: { userId: r.createdBy.id, name: r.createdBy.name },
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));
  },
  async findTemplate(db, gymId, id) {
    const row = await db.dietPlan.findFirst({ where: { id, gymId, isTemplate: true }, select: DIET_SELECT });
    return row ? toDiet(row) : null;
  },
  async findPlan(db, id) {
    const row = await db.dietPlan.findUnique({ where: { id }, select: DIET_SELECT });
    return row ? toDiet(row) : null;
  },
  async create(db, input) {
    const row = await db.dietPlan.create({
      data: {
        gymId: input.gymId,
        createdById: input.createdById,
        title: input.content.title,
        description: input.content.description,
        targetCalories: input.content.targetCalories,
        isTemplate: input.isTemplate,
        sourceTemplateId: input.sourceTemplateId,
        meals: { create: mealRows(input.content.meals) },
      },
      select: { id: true },
    });
    return row.id;
  },
  async replace(db, id, content) {
    await db.dietPlan.update({
      where: { id },
      data: {
        title: content.title,
        description: content.description,
        targetCalories: content.targetCalories,
        meals: { deleteMany: {}, create: mealRows(content.meals) },
      },
    });
  },
  async delete(db, id) {
    await db.dietPlan.delete({ where: { id } });
  },
};

export const repoFor = (kind: PlanKind): PlanRepo => (kind === 'WORKOUT' ? workoutRepo : dietRepo);
