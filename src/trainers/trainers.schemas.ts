import { z } from 'zod';
import { phoneSchema } from '../auth/validation.js';
import { nameSchema } from '../users/users.schemas.js';

// The same name and phone rules as adding a member.
export const inviteTrainerSchema = z.object({
  name: nameSchema,
  phone: phoneSchema,
});
export type InviteTrainerDto = z.infer<typeof inviteTrainerSchema>;

export const TRAINER_LIST_STATUSES = ['ACTIVE', 'INVITED', 'REMOVED'] as const;

const page = {
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().max(400).optional(),
};

export const listTrainersQuerySchema = z.object({
  status: z.string().trim().toUpperCase().pipe(z.enum(TRAINER_LIST_STATUSES)).optional(),
  ...page,
});
export type ListTrainersQuery = z.infer<typeof listTrainersQuerySchema>;

export const assignedMembersQuerySchema = z.object(page);
export type AssignedMembersQuery = z.infer<typeof assignedMembersQuerySchema>;
