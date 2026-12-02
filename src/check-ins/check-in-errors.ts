import { BadRequestException, NotFoundException } from '@nestjs/common';
import { conflict } from '../gyms/gym-errors.js';
import { MAX_GPS_ACCURACY_M } from './check-ins.constants.js';

export const checkInTokenInvalid = (): BadRequestException =>
  new BadRequestException({ code: 'CHECKIN_TOKEN_INVALID', message: 'This QR code is not valid for this gym. Scan the code on the gym screen.' });

export const checkInTokenExpired = (): BadRequestException =>
  new BadRequestException({ code: 'CHECKIN_TOKEN_EXPIRED', message: 'This QR code has expired. Scan the current code on the gym screen.' });

export const checkInLocationInaccurate = (): BadRequestException =>
  new BadRequestException({
    code: 'CHECKIN_LOCATION_INACCURATE',
    message: `Your location is not accurate enough (it must be within ${MAX_GPS_ACCURACY_M} m). Turn on precise location and try again, or ask the owner to mark you present.`,
  });

export const checkInTooFar = (distanceM: number, radiusM: number): BadRequestException =>
  new BadRequestException({
    code: 'CHECKIN_TOO_FAR',
    message: `You are about ${distanceM} m from the gym. Check in within ${radiusM} m of it.`,
  });

export const alreadyCheckedInToday = () =>
  conflict('ALREADY_CHECKED_IN_TODAY', 'You have already checked in today.');

export const memberNotActive = () =>
  conflict('MEMBER_NOT_ACTIVE', 'Only active members can be marked present.');

export const checkInAlreadyVoided = () => conflict('CHECKIN_ALREADY_VOIDED', 'This check-in has already been voided.');

export const checkInVoidWindowPassed = () =>
  conflict('CHECKIN_VOID_WINDOW_PASSED', 'Check-ins can only be voided for today and the previous 7 days.');

export const checkInRetry = () =>
  conflict('CHECKIN_RETRY', 'Another change to this streak is in progress. Please try again.');

export const checkInNotFound = (): NotFoundException =>
  new NotFoundException({ code: 'CHECKIN_NOT_FOUND', message: 'Check-in not found.' });

// Same codes and messages as the members and fees modules.
export const memberNotFound = (): NotFoundException =>
  new NotFoundException({ code: 'MEMBER_NOT_FOUND', message: 'Member not found.' });

export const membershipNotFound = (): NotFoundException =>
  new NotFoundException({ code: 'MEMBERSHIP_NOT_FOUND', message: 'You are not a member of this gym.' });
