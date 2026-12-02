import { addDays } from '../common/date-only.js';
import { fieldError } from './fee-errors.js';
import { DUE_BEFORE_START_DAYS, START_AHEAD_DAYS, START_BACKDATE_DAYS } from './fees.constants.js';

export interface CycleDates {
  periodStart: string;
  periodEnd: string;
  dueDate: string;
}

// The date rules for one fee cycle, shared by manual fee assignment and the member import.
// All dates are YYYY-MM-DD. Throws the same VALIDATION_FAILED errors that fee assignment has always used.
export function checkCycleDates(
  today: string,
  startDate: string,
  dueDate: string | undefined,
  durationDays: number,
): CycleDates {
  if (startDate < addDays(today, -START_BACKDATE_DAYS) || startDate > addDays(today, START_AHEAD_DAYS)) {
    throw fieldError(
      'startDate',
      `The start date must be between ${START_BACKDATE_DAYS} days ago and ${START_AHEAD_DAYS} days from now.`,
    );
  }
  const periodStart = startDate;
  const periodEnd = addDays(periodStart, durationDays - 1);

  const due = dueDate ?? periodStart;
  if (due < addDays(periodStart, -DUE_BEFORE_START_DAYS) || due > periodEnd) {
    throw fieldError(
      'dueDate',
      `The due date must be between ${DUE_BEFORE_START_DAYS} days before the start and the last day of the cycle.`,
    );
  }
  return { periodStart, periodEnd, dueDate: due };
}
