import { describe, expect, it } from 'vitest';
import { dietTemplateSchema, myPlansQuerySchema, sendPlanSchema, workoutTemplateSchema } from './plans.schemas.js';

const exercise = (over: Record<string, unknown> = {}) => ({ exerciseName: 'Squat', sets: 3, reps: '10', ...over });
const meal = (over: Record<string, unknown> = {}) => ({ mealName: 'Breakfast', description: 'Oats and milk', ...over });
const workout = (over: Record<string, unknown> = {}) => ({ title: 'Leg day', exercises: [exercise()], ...over });
const diet = (over: Record<string, unknown> = {}) => ({ title: 'Cut plan', meals: [meal()], ...over });
const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) => schema.safeParse(v).success;

describe('workout template', () => {
  it('accepts 1-100 exercises and fills defaults', () => {
    const parsed = workoutTemplateSchema.parse(workout({ description: '' }));
    expect(parsed.exercises[0]).toEqual({ dayLabel: 'Day 1', exerciseName: 'Squat', sets: 3, reps: '10' });
    expect(parsed.description).toBeUndefined();
    expect(ok(workoutTemplateSchema, workout({ exercises: Array.from({ length: 100 }, () => exercise()) }))).toBe(true);
    expect(ok(workoutTemplateSchema, workout({ exercises: Array.from({ length: 101 }, () => exercise()) }))).toBe(false);
    expect(ok(workoutTemplateSchema, workout({ exercises: [] }))).toBe(false);
  });

  it('checks title length, sets, reps, rest and control characters', () => {
    for (const [over, valid] of [
      [{ title: 'ab' }, false], [{ title: 'abc' }, true], [{ title: 'x'.repeat(80) }, true], [{ title: 'x'.repeat(81) }, false],
      [{ title: 'Leg\nday' }, false], [{ description: 'Line one\nLine two' }, true], [{ description: 'bad\u0007' }, false],
      [{ description: 'x'.repeat(1001) }, false],
    ] as const) {
      expect([over, ok(workoutTemplateSchema, workout(over))]).toEqual([over, valid]);
    }
    for (const [over, valid] of [
      [{ sets: 0 }, false], [{ sets: 1 }, true], [{ sets: 20 }, true], [{ sets: 21 }, false], [{ sets: 2.5 }, false],
      [{ reps: '8-12' }, true], [{ reps: '12-8' }, false], [{ reps: '10 ' }, true], [{ reps: 'ten' }, false], [{ reps: '1000' }, false],
      [{ restSeconds: 600 }, true], [{ restSeconds: 601 }, false], [{ notes: 'x'.repeat(301) }, false],
      [{ dayLabel: 'x'.repeat(31) }, false], [{ exerciseName: '' }, false],
    ] as const) {
      expect([over, ok(workoutTemplateSchema, workout({ exercises: [exercise(over)] }))]).toEqual([over, valid]);
    }
  });
});

describe('diet template', () => {
  it('accepts 1-50 meals, macros with at most one decimal, and calorie limits', () => {
    expect(ok(dietTemplateSchema, diet({ meals: Array.from({ length: 50 }, () => meal()) }))).toBe(true);
    expect(ok(dietTemplateSchema, diet({ meals: Array.from({ length: 51 }, () => meal()) }))).toBe(false);
    for (const [over, valid] of [
      [{ proteinG: 25.5 }, true], [{ proteinG: 25.55 }, false], [{ fatG: 1000 }, true], [{ fatG: 1000.1 }, false],
      [{ carbsG: -1 }, false], [{ calories: 10000 }, true], [{ calories: 10001 }, false], [{ timeOfDay: '07:30' }, true],
      [{ timeOfDay: 'x'.repeat(21) }, false], [{ description: 'x'.repeat(501) }, false], [{ mealName: 'x'.repeat(41) }, false],
    ] as const) {
      expect([over, ok(dietTemplateSchema, diet({ meals: [meal(over)] }))]).toEqual([over, valid]);
    }
    expect(ok(dietTemplateSchema, diet({ targetCalories: 10000 }))).toBe(true);
    expect(ok(dietTemplateSchema, diet({ targetCalories: 10001 }))).toBe(false);
  });
});

describe('send plan', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  it('needs at least one template and an end date not before the start', () => {
    expect(ok(sendPlanSchema, {})).toBe(false);
    expect(ok(sendPlanSchema, { workoutTemplateId: id })).toBe(true);
    expect(ok(sendPlanSchema, { dietTemplateId: id, workoutTemplateId: id })).toBe(true);
    expect(ok(sendPlanSchema, { workoutTemplateId: 'nope' })).toBe(false);
    expect(ok(sendPlanSchema, { workoutTemplateId: id, startDate: '2026-12-10', endDate: '2026-12-09' })).toBe(false);
    expect(ok(sendPlanSchema, { workoutTemplateId: id, startDate: '2026-12-10', endDate: '2026-12-10' })).toBe(true);
    expect(ok(sendPlanSchema, { workoutTemplateId: id, note: 'x'.repeat(1001) })).toBe(false);
  });

  it('my plans default to ACTIVE', () => {
    expect(myPlansQuerySchema.parse({})).toMatchObject({ status: 'ACTIVE', limit: 50 });
    expect(myPlansQuerySchema.parse({ status: 'archived', kind: 'diet' })).toMatchObject({ status: 'ARCHIVED', kind: 'DIET' });
  });
});
