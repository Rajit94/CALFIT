import { z } from 'zod';
import { isUuid } from '../common/uuid.js';
import {
  BODY_MAX,
  DEFAULT_PIN_DAYS,
  MAX_PIN_DAYS,
  PAGE_DEFAULT_LIMIT,
  PAGE_MAX_LIMIT,
  TITLE_MAX,
  TITLE_MIN,
} from './broadcasts.constants.js';

// The existing text rules: one-line fields refuse every control character; long text may contain line breaks.
const NO_CONTROL = /[\u0000-\u001F\u007F]/;
const NO_CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0009\u000B-\u001F\u007F]/;

// No push or WhatsApp fields: broadcasts are in-app only for now. Unknown fields are ignored.
export const createBroadcastSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(TITLE_MIN, `Title must be at least ${TITLE_MIN} characters`)
      .max(TITLE_MAX, `Title can be at most ${TITLE_MAX} characters`)
      .refine((v) => !NO_CONTROL.test(v), 'Title contains invalid characters'),
    body: z
      .string()
      .trim()
      .min(1, 'Message is required')
      .max(BODY_MAX, `Message can be at most ${BODY_MAX} characters`)
      .refine((v) => !NO_CONTROL_EXCEPT_NEWLINE.test(v), 'Message contains invalid characters'),
    pin: z.boolean().default(false),
    pinDays: z
      .number()
      .int('pinDays must be a whole number')
      .min(1, 'pinDays must be at least 1')
      .max(MAX_PIN_DAYS, `pinDays can be at most ${MAX_PIN_DAYS}`)
      .optional(),
  })
  .refine((v) => v.pin || v.pinDays === undefined, { message: 'pinDays is only allowed when pin is true', path: ['pinDays'] })
  .transform((v) => ({
    title: v.title,
    body: v.body,
    pin: v.pin,
    pinDays: v.pin ? (v.pinDays ?? DEFAULT_PIN_DAYS) : null,
  }));
export type CreateBroadcastDto = z.output<typeof createBroadcastSchema>;

export const listBroadcastsQuerySchema = z.object({
  pinned: z.enum(['true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(PAGE_MAX_LIMIT).default(PAGE_DEFAULT_LIMIT),
  cursor: z.string().refine(isUuid, 'Invalid cursor').optional(),
});
export type ListBroadcastsQuery = z.infer<typeof listBroadcastsQuerySchema>;
