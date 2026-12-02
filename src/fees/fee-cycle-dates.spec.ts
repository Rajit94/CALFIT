import { HttpException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { addDays } from '../common/date-only.js';
import { checkCycleDates } from './fee-cycle-dates.js';

const TODAY = '2026-11-04';

function fieldOf(run: () => unknown): { code?: string; field?: string } {
  try {
    run();
  } catch (error) {
    const body = (error as HttpException).getResponse() as { code?: string; details?: Array<{ field?: string }> };
    return { code: body.code, field: body.details?.[0]?.field };
  }
  throw new Error('Expected an error');
}

describe('checkCycleDates', () => {
  it('works out the period and defaults the due date to the start', () => {
    expect(checkCycleDates(TODAY, TODAY, undefined, 30)).toEqual({
      periodStart: TODAY,
      periodEnd: '2026-12-03',
      dueDate: TODAY,
    });
  });

  it('accepts a start date from 90 days ago to 365 days ahead, and nothing outside', () => {
    expect(checkCycleDates(TODAY, addDays(TODAY, -90), undefined, 30).periodStart).toBe(addDays(TODAY, -90));
    expect(checkCycleDates(TODAY, addDays(TODAY, 365), undefined, 30).periodStart).toBe(addDays(TODAY, 365));
    expect(fieldOf(() => checkCycleDates(TODAY, addDays(TODAY, -91), undefined, 30))).toEqual({
      code: 'VALIDATION_FAILED',
      field: 'startDate',
    });
    expect(fieldOf(() => checkCycleDates(TODAY, addDays(TODAY, 366), undefined, 30)).field).toBe('startDate');
  });

  it('refuses a yearly plan that began six months ago', () => {
    expect(fieldOf(() => checkCycleDates(TODAY, addDays(TODAY, -182), undefined, 365)).field).toBe('startDate');
  });

  it('accepts a due date from 30 days before the start to the last day of the cycle', () => {
    expect(checkCycleDates(TODAY, TODAY, addDays(TODAY, -30), 30).dueDate).toBe(addDays(TODAY, -30));
    expect(checkCycleDates(TODAY, TODAY, '2026-12-03', 30).dueDate).toBe('2026-12-03');
    expect(fieldOf(() => checkCycleDates(TODAY, TODAY, addDays(TODAY, -31), 30)).field).toBe('dueDate');
    expect(fieldOf(() => checkCycleDates(TODAY, TODAY, '2026-12-04', 30)).field).toBe('dueDate');
  });
});
