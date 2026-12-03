import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { conflict } from '../gyms/gym-errors.js';
import { MAX_TEMPLATES_PER_KIND } from './plans.constants.js';

export const templateNotFound = (): NotFoundException =>
  new NotFoundException({ code: 'TEMPLATE_NOT_FOUND', message: 'Template not found.' });

export const templateNotEditable = (): ForbiddenException =>
  new ForbiddenException({
    code: 'TEMPLATE_NOT_EDITABLE',
    message: 'Only the trainer who created this template, or the gym owner, can change or delete it.',
  });

export const templateLimitReached = () =>
  conflict('TEMPLATE_LIMIT_REACHED', `This gym already has ${MAX_TEMPLATES_PER_KIND} templates of this kind. Delete one first.`);

export const memberNotAssigned = (): ForbiddenException =>
  new ForbiddenException({ code: 'MEMBER_NOT_ASSIGNED', message: 'This member is not assigned to you.' });

// Same codes and messages as the members module.
export const memberNotFound = (): NotFoundException =>
  new NotFoundException({ code: 'MEMBER_NOT_FOUND', message: 'Member not found.' });

export const memberNotActive = () => conflict('MEMBER_NOT_ACTIVE', 'Plans can only be sent to active members.');

export const assignmentNotFound = (): NotFoundException =>
  new NotFoundException({ code: 'ASSIGNMENT_NOT_FOUND', message: 'Plan assignment not found.' });

export const assignmentAlreadyArchived = () =>
  conflict('ASSIGNMENT_ALREADY_ARCHIVED', 'This plan has already been archived.');

export const planNotFound = (): NotFoundException =>
  new NotFoundException({ code: 'PLAN_NOT_FOUND', message: 'Plan not found.' });
