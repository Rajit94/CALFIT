import { z } from 'zod';

const oneOf = <T extends number>(values: readonly T[], label: string) =>
  z.coerce
    .number()
    .refine((v): v is T => (values as readonly number[]).includes(v), `${label} must be one of ${values.join(', ')}`)
    .transform((v) => v as T);

export const QUIET_DAYS = [7, 14, 30] as const;
export const TREND_MONTHS = [6, 12] as const;

export const quietMembersQuerySchema = z.object({
  days: oneOf(QUIET_DAYS, 'days').default(7),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(400).optional(),
});
export type QuietMembersQuery = z.infer<typeof quietMembersQuerySchema>;

export const trendsQuerySchema = z.object({
  months: oneOf(TREND_MONTHS, 'months').default(6),
});
export type TrendsQuery = z.infer<typeof trendsQuerySchema>;
