import { NotFoundException } from '@nestjs/common';
import { conflict } from '../gyms/gym-errors.js';
import { MAX_BROADCASTS_PER_DAY, MAX_PINNED_BROADCASTS } from './broadcasts.constants.js';

export const broadcastNotFound = (): NotFoundException =>
  new NotFoundException({ code: 'BROADCAST_NOT_FOUND', message: 'Broadcast not found.' });

export const dailyLimitReached = () =>
  conflict(
    'BROADCAST_DAILY_LIMIT_REACHED',
    `This gym has already sent ${MAX_BROADCASTS_PER_DAY} broadcasts today. Try again tomorrow.`,
  );

export const pinLimitReached = () =>
  conflict(
    'BROADCAST_PIN_LIMIT_REACHED',
    `This gym already has ${MAX_PINNED_BROADCASTS} pinned broadcasts. Unpin one first, or send this one without pinning.`,
  );

export const notPinned = () => conflict('BROADCAST_NOT_PINNED', 'This broadcast is not pinned.');
