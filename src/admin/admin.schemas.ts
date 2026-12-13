import { z } from 'zod';

const limit = z.coerce.number().int().min(1).max(100).default(50);
const cursor = z.uuid().optional(); // the id of the last item already shown

export const listGymsSchema = z.object({
  q: z.string().trim().min(2).max(80).optional(), // part of the name or city, or the exact join code
  status: z.enum(['ACTIVE', 'SUSPENDED']).optional(),
  subscriptionStatus: z.enum(['TRIAL', 'ACTIVE', 'GRACE', 'READ_ONLY']).optional(),
  limit,
  cursor,
});
export type ListGymsQuery = z.infer<typeof listGymsSchema>;

export const auditLogSchema = z.object({ limit, cursor });
export type AuditLogQuery = z.infer<typeof auditLogSchema>;

export const gymStatusSchema = z.strictObject({
  status: z.enum(['ACTIVE', 'SUSPENDED']),
  reason: z.string().trim().min(3).max(200), // kept in the audit log
});
export type GymStatusDto = z.infer<typeof gymStatusSchema>;

export const subscriptionSchema = z
  .strictObject({
    status: z.enum(['TRIAL', 'ACTIVE', 'READ_ONLY']).optional(),
    trialEndsAt: z.string().datetime({ offset: true }).optional(),
  })
  .refine((value) => value.status !== undefined || value.trialEndsAt !== undefined, 'Provide status or trialEndsAt');
