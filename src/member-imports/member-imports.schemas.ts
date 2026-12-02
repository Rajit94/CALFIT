import { z } from 'zod';
import { isUuid } from '../common/uuid.js';
import { HISTORY_DEFAULT_LIMIT, HISTORY_MAX_LIMIT } from './member-imports.constants.js';

export const importHistoryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(HISTORY_MAX_LIMIT).default(HISTORY_DEFAULT_LIMIT),
  cursor: z.string().refine(isUuid, 'Invalid cursor').optional(),
});
export type ImportHistoryQuery = z.infer<typeof importHistoryQuerySchema>;
