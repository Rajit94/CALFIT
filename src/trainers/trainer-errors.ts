import { NotFoundException } from '@nestjs/common';
import { conflict } from '../gyms/gym-errors.js';

export const trainerExists = () =>
  conflict('TRAINER_EXISTS', 'This phone number is already a trainer in this gym or has a pending trainer invitation.');

export const trainerIsOwner = () =>
  conflict('TRAINER_IS_OWNER', 'You own this gym, so you can already create and send plans yourself.');

export const trainerNotFound = (): NotFoundException =>
  new NotFoundException({ code: 'TRAINER_NOT_FOUND', message: 'Trainer not found.' });

export const trainerNotRemovable = () =>
  conflict('TRAINER_NOT_REMOVABLE', 'Only active or invited trainers can be removed.');

export const trainerNotActive = () =>
  conflict('TRAINER_NOT_ACTIVE', 'Members can only be assigned to active trainers.');

// Same code and message as the member invitation.
export const invitationNotFound = (): NotFoundException =>
  new NotFoundException({ code: 'INVITATION_NOT_FOUND', message: 'No invitation found for you in this gym.' });

export const alreadyTrainer = () => conflict('ALREADY_TRAINER', 'You are already a trainer in this gym.');

// Same codes and messages as the members module.
export const memberNotFound = (): NotFoundException =>
  new NotFoundException({ code: 'MEMBER_NOT_FOUND', message: 'Member not found.' });

export const memberNotActive = () => conflict('MEMBER_NOT_ACTIVE', 'Only active members can be assigned to a trainer.');

export const trainerAssignmentNotFound = (): NotFoundException =>
  new NotFoundException({ code: 'TRAINER_ASSIGNMENT_NOT_FOUND', message: 'This member is not assigned to this trainer.' });
