import { z } from 'zod';
import { isUuid } from '../common/uuid.js';
import { isoDateSchema } from '../gyms/gyms.schemas.js';
import { PAGE_DEFAULT_LIMIT, PAGE_MAX_LIMIT, QR_MAX_TOKEN_LENGTH } from './check-ins.constants.js';

// GPS is required: a missing latitude, longitude or accuracy is VALIDATION_FAILED.
export const checkInSchema = z.object({
  token: z.string().min(1, 'Scan the QR code').max(QR_MAX_TOKEN_LENGTH, 'This QR code is not valid'),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracyM: z.number().positive('Location accuracy is required').max(1_000_000),
});
export type CheckInDto = z.infer<typeof checkInSchema>;

const page = {
  limit: z.coerce.number().int().min(1).max(PAGE_MAX_LIMIT).default(PAGE_DEFAULT_LIMIT),
  cursor: z.string().refine(isUuid, 'Invalid cursor').optional(),
};

export const attendanceQuerySchema = z.object({ date: isoDateSchema.optional(), ...page });
export type AttendanceQuery = z.infer<typeof attendanceQuerySchema>;

export const myCheckInsQuerySchema = z.object(page);
export type MyCheckInsQuery = z.infer<typeof myCheckInsQuerySchema>;
