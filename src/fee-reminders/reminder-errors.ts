import type { ConflictException } from '@nestjs/common';
import { conflict } from '../gyms/gym-errors.js';
import type { RemindersUnavailableReason } from './reminder-constants.js';

const UNAVAILABLE: Record<RemindersUnavailableReason, { code: string; message: string }> = {
  PROVIDER_UNAVAILABLE: {
    code: 'WHATSAPP_PROVIDER_UNAVAILABLE',
    message: 'WhatsApp messages are not available on this server yet.',
  },
  TEMPLATES_NOT_APPROVED: {
    code: 'WHATSAPP_TEMPLATES_NOT_APPROVED',
    message: 'The WhatsApp reminder messages have not been approved yet.',
  },
  TEMPLATES_AMBIGUOUS: {
    code: 'WHATSAPP_TEMPLATES_AMBIGUOUS',
    message: 'The WhatsApp reminder messages are set up more than once. Contact support.',
  },
};

export const remindersUnavailable = (reason: RemindersUnavailableReason): ConflictException =>
  conflict(UNAVAILABLE[reason].code, UNAVAILABLE[reason].message);
