import { z } from 'zod';
import { isUuid } from '../common/uuid.js';
import { isoDateSchema } from '../gyms/gyms.schemas.js';
import { MAX_EXERCISES_PER_PLAN, MAX_MEALS_PER_PLAN, PAGE_DEFAULT_LIMIT, PAGE_MAX_LIMIT } from './plans.constants.js';

// The existing text rules: one-line fields refuse every control character; long text may contain line breaks.
const NO_CONTROL = /[\u0000-\u001F\u007F]/;
const NO_CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0009\u000B-\u001F\u007F]/;

const line = (label: string, min: number, max: number) =>
  z
    .string()
    .trim()
    .min(min, min === 1 ? `${label} is required` : `${label} must be at least ${min} characters`)
    .max(max, `${label} can be at most ${max} characters`)
    .refine((v) => !NO_CONTROL.test(v), `${label} contains invalid characters`);

// Optional: an empty string counts as not given.
const optionalLine = (label: string, max: number) =>
  z
    .string()
    .trim()
    .max(max, `${label} can be at most ${max} characters`)
    .refine((v) => !NO_CONTROL.test(v), `${label} contains invalid characters`)
    .transform((v) => (v === '' ? undefined : v))
    .optional();

const text = (label: string, min: number, max: number) =>
  z
    .string()
    .trim()
    .min(min, `${label} is required`)
    .max(max, `${label} can be at most ${max} characters`)
    .refine((v) => !NO_CONTROL_EXCEPT_NEWLINE.test(v), `${label} contains invalid characters`);

const optionalText = (label: string, max: number) =>
  z
    .string()
    .trim()
    .max(max, `${label} can be at most ${max} characters`)
    .refine((v) => !NO_CONTROL_EXCEPT_NEWLINE.test(v), `${label} contains invalid characters`)
    .transform((v) => (v === '' ? undefined : v))
    .optional();

const int = (label: string, min: number, max: number) =>
  z.number().int(`${label} must be a whole number`).min(min, `${label} must be at least ${min}`).max(max, `${label} can be at most ${max}`);

// "10" or "8-12"; in a range the first number may not be larger than the second.
const repsSchema = z
  .string()
  .trim()
  .regex(/^\d{1,3}(-\d{1,3})?$/, 'Reps must be a number like 10, or a range like 8-12')
  .refine((v) => {
    const [low, high] = v.split('-').map(Number);
    return high === undefined || low! <= high;
  }, 'In a range like 8-12, the first number cannot be larger than the second');

// At most one decimal place, 0-1000.
const macroSchema = (label: string) =>
  z
    .number()
    .min(0, `${label} cannot be negative`)
    .max(1000, `${label} can be at most 1000`)
    .refine((v) => Math.abs(Math.round(v * 10) - v * 10) < 1e-9, `${label} can have at most one decimal place`);

export const exerciseSchema = z.object({
  dayLabel: line('Day label', 1, 30).optional().default('Day 1'),
  exerciseName: line('Exercise name', 1, 80),
  sets: int('Sets', 1, 20),
  reps: repsSchema,
  restSeconds: int('Rest', 0, 600).optional(),
  notes: optionalText('Notes', 300),
});

export const workoutTemplateSchema = z.object({
  title: line('Title', 3, 80),
  description: optionalText('Description', 1000),
  exercises: z
    .array(exerciseSchema)
    .min(1, 'Add at least one exercise')
    .max(MAX_EXERCISES_PER_PLAN, `A workout plan can have at most ${MAX_EXERCISES_PER_PLAN} exercises`),
});
export type WorkoutTemplateDto = z.infer<typeof workoutTemplateSchema>;

export const mealSchema = z.object({
  dayLabel: optionalLine('Day label', 30),
  mealName: line('Meal name', 1, 40),
  timeOfDay: optionalLine('Time of day', 20),
  description: text('Meal description', 1, 500),
  calories: int('Calories', 0, 10000).optional(),
  proteinG: macroSchema('Protein').optional(),
  carbsG: macroSchema('Carbs').optional(),
  fatG: macroSchema('Fat').optional(),
});

export const dietTemplateSchema = z.object({
  title: line('Title', 3, 80),
  description: optionalText('Description', 1000),
  targetCalories: int('Target calories', 0, 10000).optional(),
  meals: z
    .array(mealSchema)
    .min(1, 'Add at least one meal')
    .max(MAX_MEALS_PER_PLAN, `A diet plan can have at most ${MAX_MEALS_PER_PLAN} meals`),
});
export type DietTemplateDto = z.infer<typeof dietTemplateSchema>;

const uuid = (label: string) => z.string().refine(isUuid, `${label} is not valid`);

export const sendPlanSchema = z
  .object({
    workoutTemplateId: uuid('workoutTemplateId').optional(),
    dietTemplateId: uuid('dietTemplateId').optional(),
    note: optionalText('Note', 1000),
    startDate: isoDateSchema.optional(),
    endDate: isoDateSchema.optional(),
  })
  .refine((v) => v.workoutTemplateId !== undefined || v.dietTemplateId !== undefined, {
    message: 'Choose a workout template, a diet template, or both',
    path: ['workoutTemplateId'],
  })
  .refine((v) => !v.startDate || !v.endDate || v.endDate >= v.startDate, {
    message: 'The end date cannot be before the start date',
    path: ['endDate'],
  });
export type SendPlanDto = z.infer<typeof sendPlanSchema>;

const page = {
  limit: z.coerce.number().int().min(1).max(PAGE_MAX_LIMIT).default(PAGE_DEFAULT_LIMIT),
  cursor: z.string().refine(isUuid, 'Invalid cursor').optional(),
};
const status = z.string().trim().toUpperCase().pipe(z.enum(['ACTIVE', 'ARCHIVED']));
const kind = z.string().trim().toUpperCase().pipe(z.enum(['WORKOUT', 'DIET']));

export const templateListQuerySchema = z.object(page);
export type TemplateListQuery = z.infer<typeof templateListQuerySchema>;

export const historyQuerySchema = z.object({ status: status.optional(), kind: kind.optional(), ...page });
export type HistoryQuery = z.infer<typeof historyQuerySchema>;

export const myPlansQuerySchema = z.object({ status: status.optional().default('ACTIVE'), kind: kind.optional(), ...page });
export type MyPlansQuery = z.infer<typeof myPlansQuerySchema>;
