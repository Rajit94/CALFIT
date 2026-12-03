// Limits for trainer plans (D10).
export const MAX_EXERCISES_PER_PLAN = 100;
export const MAX_MEALS_PER_PLAN = 50;
export const MAX_TEMPLATES_PER_KIND = 200; // per gym, templates only (sent copies are not counted)

export const PAGE_DEFAULT_LIMIT = 50;
export const PAGE_MAX_LIMIT = 100;

export type PlanKind = 'WORKOUT' | 'DIET';
export const PLAN_KINDS: readonly PlanKind[] = ['WORKOUT', 'DIET'];
