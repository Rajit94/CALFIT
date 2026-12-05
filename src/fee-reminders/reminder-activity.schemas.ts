import { z } from 'zod';
import { parseIsoDate } from '../common/profile/age.js';
import { isUuid } from '../common/uuid.js';
import { isoDateSchema } from '../gyms/gyms.schemas.js';
import { calendarDaysBetween } from './reminder-schedule.js';

// Query strings of the owner's reminder history. Dates are IST calendar dates of the reminder (reminderDate).

export const REMINDER_MESSAGE_STATUSES = ['QUEUED', 'SENDING', 'SENT', 'FAILED'] as const;
export const REMINDER_HISTORY_MAX_DAYS = 92; // the longest from..to range, inclusive

export const reminderHistoryQuerySchema = z
  .object({
    from: isoDateSchema.optional(),
    to: isoDateSchema.optional(),
    status: z.string().trim().toUpperCase().pipe(z.enum(REMINDER_MESSAGE_STATUSES)).optional(),
    memberId: z.string().refine((v) => isUuid(v), 'Invalid member id').optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().refine((v) => isUuid(v), 'Invalid cursor').optional(),
  })
  .refine((v) => v.from === undefined || v.to === undefined || v.from <= v.to, {
    message: '"to" must not be before "from"',
    path: ['to'],
  })
  .refine((v) => !isRange(v) || calendarDaysBetween(v.from, v.to) < REMINDER_HISTORY_MAX_DAYS, {
    message: `"from" and "to" can be at most ${REMINDER_HISTORY_MAX_DAYS} days apart`,
    path: ['to'],
  });

// Both ends given and both real dates (the range check runs only then).
function isRange(v: { from?: string | undefined; to?: string | undefined }): v is { from: string; to: string } {
  return v.from !== undefined && v.to !== undefined && parseIsoDate(v.from) !== null && parseIsoDate(v.to) !== null;
}

export type ReminderHistoryQuery = z.infer<typeof reminderHistoryQuerySchema>;
