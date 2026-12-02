import { HttpException, InternalServerErrorException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { FakeUniqueError } from '../../test/support/fake-gym-db.js';
import { addDays } from '../common/date-only.js';
import { conflict } from '../gyms/gym-errors.js';
import type { ExistingMembership } from '../members/members.service.js';
import type { CsvDataRow } from './import-file.js';
import {
  INTERNAL_ERROR_MESSAGE,
  NOT_PROCESSED_MESSAGE,
  checkRow,
  classifyRows,
  planKey,
  rowError,
  toRowError,
  worstCaseResultsBytes,
  worstFinalEntryBytes,
} from './import-rows.js';
import type { ImportPlan, RowLookups, RowResult } from './import-rows.js';
import {
  IMPORT_COLUMNS,
  MAX_DATA_ROWS,
  MAX_ERROR_CODE_LENGTH,
  MAX_ERROR_MESSAGE_LENGTH,
  MAX_ERRORS_PER_ROW,
  MAX_RESULTS_JSON_BYTES,
} from './member-imports.constants.js';
import type { ImportColumn } from './member-imports.constants.js';

const TODAY = '2026-11-04';
const MONTHLY: ImportPlan = { id: 'plan-monthly', name: 'Monthly Plan', durationDays: 30, isActive: true };
const YEARLY: ImportPlan = { id: 'plan-yearly', name: 'Yearly', durationDays: 365, isActive: true };
const OLD: ImportPlan = { id: 'plan-old', name: 'Old', durationDays: 30, isActive: false };

function lookups(existing: Record<string, ExistingMembership> = {}, overlapping: string[] = []) {
  const findExistingMembership = vi.fn(async (phone: string) => existing[phone] ?? null);
  const assertNoOverlap = vi.fn(async (gymMemberId: string) => {
    if (overlapping.includes(gymMemberId)) {
      throw conflict('FEE_PERIOD_OVERLAP', 'This member already has a fee that covers some of these days.');
    }
  });
  const value: RowLookups = {
    today: TODAY,
    plans: new Map([MONTHLY, YEARLY, OLD].map((p) => [planKey(p.name), p] as const)),
    findExistingMembership,
    assertCanAdd: (row) => {
      if (row && row.status !== 'REMOVED' && row.status !== 'REJECTED') {
        throw conflict('MEMBER_EXISTS', 'This phone number is already in your member list or has a pending request.');
      }
    },
    assertNoOverlap,
  };
  return { value, findExistingMembership, assertNoOverlap };
}

let nextRow = 2;
function data(values: Partial<Record<ImportColumn, string>>, extraValues = false): CsvDataRow {
  return { row: nextRow++, values, extraValues };
}

const codes = (errors: Array<{ field: string | null; code: string }>) => errors.map((e) => [e.field, e.code]);

describe('checkRow: name and phone', () => {
  it('passes a row with only a name and a phone, normalizing the number and the spaces in the name', async () => {
    const { errors, checked } = await checkRow(data({ name: '  Asha   Rao ', phone: '098765 43210' }), lookups().value);
    expect(errors).toEqual([]);
    expect(checked).toMatchObject({ name: 'Asha Rao', phone: '+919876543210', planId: null, startDate: null, dueDate: null });
  });

  it('reports missing and invalid names and phones with the shared schema rules', async () => {
    const l = lookups();
    expect(codes((await checkRow(data({ name: '', phone: '' }), l.value)).errors)).toEqual([
      ['name', 'NAME_REQUIRED'],
      ['phone', 'PHONE_REQUIRED'],
    ]);
    expect(codes((await checkRow(data({ name: 'A', phone: '12345' }), l.value)).errors)).toEqual([
      ['name', 'INVALID_NAME'],
      ['phone', 'INVALID_PHONE'],
    ]);
    const notMobile = await checkRow(data({ name: 'Asha', phone: '5876543210' }), l.value);
    expect(notMobile.errors).toEqual([
      { field: 'phone', code: 'INVALID_PHONE', message: 'Enter a valid 10-digit Indian mobile number after +91' },
    ]);
    expect(l.findExistingMembership).not.toHaveBeenCalled(); // no lookup without a valid number
  });

  it('never repeats the values of the row in an error message', async () => {
    const row = data({ name: 'Q', phone: '98765X3210', plan: 'Platinum Secret', startDate: '31/31/2026', dueDate: 'soon' });
    const { errors } = await checkRow(row, lookups().value);
    const text = JSON.stringify(errors);
    for (const value of ['98765X3210', 'Platinum Secret', '31/31/2026', 'soon']) expect(text).not.toContain(value);
  });
});

describe('checkRow: plan and dates', () => {
  it('matches an active plan ignoring case and extra spaces, and checks the dates with the fee rules', async () => {
    const { errors, checked } = await checkRow(
      data({ name: 'Asha', phone: '9876543210', plan: ' monthly   PLAN ', startDate: '04/11/2026', dueDate: '2026-11-10' }),
      lookups().value,
    );
    expect(errors).toEqual([]);
    expect(checked).toMatchObject({ planId: MONTHLY.id, startDate: TODAY, dueDate: '2026-11-10' });
  });

  it('refuses unknown and inactive plans; plans are never created', async () => {
    const l = lookups().value;
    expect(codes((await checkRow(data({ name: 'Asha', phone: '9876543210', plan: 'Gold', startDate: TODAY }), l)).errors)).toEqual([
      ['plan', 'PLAN_NOT_FOUND'],
    ]);
    expect(codes((await checkRow(data({ name: 'Asha', phone: '9876543210', plan: 'old', startDate: TODAY }), l)).errors)).toEqual([
      ['plan', 'PLAN_INACTIVE'],
    ]);
  });

  it('needs a start date with a plan, and a plan with any date', async () => {
    const l = lookups().value;
    expect(codes((await checkRow(data({ name: 'Asha', phone: '9876543210', plan: 'Yearly' }), l)).errors)).toEqual([
      ['startDate', 'START_DATE_REQUIRED'],
    ]);
    expect(
      codes((await checkRow(data({ name: 'Asha', phone: '9876543210', startDate: TODAY, dueDate: TODAY }), l)).errors),
    ).toEqual([
      ['startDate', 'PLAN_REQUIRED'],
      ['dueDate', 'PLAN_REQUIRED'],
    ]);
  });

  it('refuses dates in other formats', async () => {
    const l = lookups().value;
    const row = data({ name: 'Asha', phone: '9876543210', plan: 'Yearly', startDate: '11/31/2026', dueDate: '2026/11/04' });
    expect(codes((await checkRow(row, l)).errors)).toEqual([
      ['startDate', 'INVALID_DATE'],
      ['dueDate', 'INVALID_DATE'],
    ]);
  });

  it('applies the 90-day, 365-day and due-date windows of manual fee assignment', async () => {
    const l = lookups().value;
    const check = async (plan: string, startDate: string, dueDate = '') =>
      codes((await checkRow(data({ name: 'Asha', phone: '9876543210', plan, startDate, dueDate }), l)).errors);
    expect(await check('Monthly Plan', addDays(TODAY, -90))).toEqual([]);
    expect(await check('Monthly Plan', addDays(TODAY, -91))).toEqual([['startDate', 'START_DATE_OUT_OF_RANGE']]);
    expect(await check('Monthly Plan', addDays(TODAY, 365))).toEqual([]);
    expect(await check('Monthly Plan', addDays(TODAY, 366))).toEqual([['startDate', 'START_DATE_OUT_OF_RANGE']]);
    expect(await check('Yearly', addDays(TODAY, -182))).toEqual([['startDate', 'START_DATE_OUT_OF_RANGE']]);
    expect(await check('Monthly Plan', TODAY, addDays(TODAY, -30))).toEqual([]);
    expect(await check('Monthly Plan', TODAY, addDays(TODAY, -31))).toEqual([['dueDate', 'DUE_DATE_OUT_OF_RANGE']]);
    expect(await check('Monthly Plan', TODAY, addDays(TODAY, 29))).toEqual([]);
    expect(await check('Monthly Plan', TODAY, addDays(TODAY, 30))).toEqual([['dueDate', 'DUE_DATE_OUT_OF_RANGE']]);
  });
});

describe('checkRow: existing memberships', () => {
  const phone = '+919876543210';

  it('refuses ACTIVE, INVITED and PENDING people with MEMBER_EXISTS, the same answer for any path', async () => {
    for (const status of ['ACTIVE', 'INVITED', 'PENDING']) {
      const l = lookups({ [phone]: { id: 'm1', status, userId: status === 'INVITED' ? null : 'u1' } }).value;
      const { errors, checked } = await checkRow(data({ name: 'Asha', phone: '9876543210' }), l);
      expect([status, checked, codes(errors)]).toEqual([status, null, [[null, 'MEMBER_EXISTS']]]);
    }
  });

  it('accepts REMOVED and REJECTED people, whose row is reused, unless their old cycles overlap the new one', async () => {
    for (const status of ['REMOVED', 'REJECTED']) {
      const l = lookups({ [phone]: { id: 'm1', status, userId: null } });
      expect((await checkRow(data({ name: 'Asha', phone: '9876543210', plan: 'Yearly', startDate: TODAY }), l.value)).checked).not.toBeNull();
      expect(l.assertNoOverlap).toHaveBeenCalledWith('m1', { periodStart: TODAY, periodEnd: addDays(TODAY, 364), dueDate: TODAY });
    }
    const overlap = lookups({ [phone]: { id: 'm1', status: 'REMOVED', userId: null } }, ['m1']).value;
    const result = await checkRow(data({ name: 'Asha', phone: '9876543210', plan: 'Yearly', startDate: TODAY }), overlap);
    expect(codes(result.errors)).toEqual([[null, 'FEE_PERIOD_OVERLAP']]);
  });

  it('reports at most one error per column plus one for the row, in column order', async () => {
    const l = lookups({ [phone]: { id: 'm1', status: 'ACTIVE', userId: 'u1' } }).value;
    const row = data({ name: 'A', phone: '9876543210', plan: 'Gold', startDate: 'x', dueDate: 'y' });
    const { errors } = await checkRow(row, l);
    expect(codes(errors)).toEqual([
      ['name', 'INVALID_NAME'],
      ['plan', 'PLAN_NOT_FOUND'],
      ['startDate', 'INVALID_DATE'],
      ['dueDate', 'INVALID_DATE'],
      [null, 'MEMBER_EXISTS'],
    ]);
    expect(errors.length).toBeLessThanOrEqual(MAX_ERRORS_PER_ROW);
  });

  it('reports a row with too many values on its own', async () => {
    const { errors } = await checkRow(data({ name: 'Asha', phone: '9876543210' }, true), lookups().value);
    expect(codes(errors)).toEqual([[null, 'COLUMN_COUNT']]);
  });

  it('lets an unexpected lookup error through', async () => {
    const l = lookups().value;
    l.findExistingMembership = async () => {
      throw new Error('connection lost');
    };
    await expect(checkRow(data({ name: 'Asha', phone: '9876543210' }), l)).rejects.toThrow('connection lost');
  });
});

describe('classifyRows: duplicates', () => {
  it('lets the first valid row with a number claim it; later valid rows with it are DUPLICATE', async () => {
    const rows: CsvDataRow[] = [
      { row: 2, values: { name: 'Asha', phone: '9876543210' }, extraValues: false },
      { row: 3, values: { name: 'Ravi', phone: '9876543211' }, extraValues: false },
      { row: 4, values: { name: 'Asha Again', phone: '+91 98765 43210' }, extraValues: false },
    ];
    const { results, eligible } = await classifyRows(rows, lookups().value);
    expect(results).toEqual([
      { row: 2, outcome: 'VALID' },
      { row: 3, outcome: 'VALID' },
      {
        row: 4,
        outcome: 'DUPLICATE',
        duplicateOf: 2,
        errors: [{ field: null, code: 'DUPLICATE_IN_FILE', message: 'Same phone number as row 2.' }],
      },
    ]);
    expect(eligible.map((r) => r.row)).toEqual([2, 3]);
  });

  it('never lets an invalid row claim a number, and keeps an invalid row with a claimed number INVALID', async () => {
    const rows: CsvDataRow[] = [
      { row: 2, values: { name: 'Asha', phone: '9876543210', plan: 'Gold', startDate: TODAY }, extraValues: false },
      { row: 3, values: { name: 'Asha', phone: '9876543210' }, extraValues: false },
      { row: 4, values: { name: 'A', phone: '9876543210' }, extraValues: false },
    ];
    const { results, eligible } = await classifyRows(rows, lookups().value);
    expect(results.map((r) => [r.row, r.outcome])).toEqual([
      [2, 'INVALID'],
      [3, 'VALID'],
      [4, 'INVALID'],
    ]);
    expect(eligible.map((r) => r.row)).toEqual([3]);
  });
});

describe('toRowError', () => {
  it('maps the shared business errors, and a unique-constraint race, to row errors', () => {
    expect(toRowError(new FakeUniqueError())).toEqual({
      field: null,
      code: 'MEMBER_EXISTS',
      message: 'This phone number is already in your member list.',
    });
    expect(toRowError(conflict('PLAN_INACTIVE', 'This plan is no longer active.'))).toMatchObject({ field: 'plan', code: 'PLAN_INACTIVE' });
    expect(toRowError(conflict('FEE_PERIOD_OVERLAP', 'x'))).toMatchObject({ field: null, code: 'FEE_PERIOD_OVERLAP' });
    expect(toRowError(conflict('SOMETHING_NEW', 'Internal detail'))).toEqual({
      field: null,
      code: 'ROW_REJECTED',
      message: 'This row could not be imported.',
    });
  });

  it('returns null for errors that are not business rules', () => {
    expect(toRowError(new Error('boom'))).toBeNull();
    expect(toRowError(new InternalServerErrorException())).toBeNull();
    expect(toRowError(new HttpException('gateway', 502))).toBeNull();
    expect(toRowError('a string')).toBeNull();
  });

  it('clips codes and messages to their limits', () => {
    const e = rowError(null, 'C'.repeat(100), 'M'.repeat(500));
    expect([e.code.length, e.message.length]).toEqual([MAX_ERROR_CODE_LENGTH, MAX_ERROR_MESSAGE_LENGTH]);
    expect(INTERNAL_ERROR_MESSAGE.length).toBeLessThanOrEqual(MAX_ERROR_MESSAGE_LENGTH);
    expect(NOT_PROCESSED_MESSAGE.length).toBeLessThanOrEqual(MAX_ERROR_MESSAGE_LENGTH);
  });
});

describe('stored result size', () => {
  const maxError = (field: ImportColumn | null) =>
    rowError(field, 'C'.repeat(MAX_ERROR_CODE_LENGTH), 'M'.repeat(MAX_ERROR_MESSAGE_LENGTH));

  it('keeps the true worst case, 1,000 rows each with 6 maximal errors, under 2 MB', () => {
    const results: RowResult[] = Array.from({ length: MAX_DATA_ROWS }, (_, i) => ({
      row: i + 1002, // the largest possible row numbers (blank lines in between)
      outcome: 'INVALID',
      errors: [...IMPORT_COLUMNS.map(maxError), maxError(null)],
    }));
    const actual = Buffer.byteLength(JSON.stringify(results));
    expect(worstCaseResultsBytes(results)).toBe(actual);
    expect(actual).toBeLessThan(MAX_RESULTS_JSON_BYTES);
  });

  it('counts each VALID row at the size of the largest entry it can become', () => {
    const valid: RowResult[] = [{ row: 2, outcome: 'VALID' }];
    const imported: RowResult[] = [
      { row: 2, outcome: 'IMPORTED', memberId: '11111111-1111-4111-8111-111111111111', feeId: '22222222-2222-4222-8222-222222222222' },
    ];
    const failed: RowResult[] = [{ row: 2, outcome: 'FAILED', errors: [maxError('startDate')] }];
    const notProcessed: RowResult[] = [
      { row: 2, outcome: 'FAILED', errors: [rowError(null, 'NOT_PROCESSED', NOT_PROCESSED_MESSAGE)] },
    ];
    const bound = worstCaseResultsBytes(valid);
    for (const final of [imported, failed, notProcessed]) {
      expect(Buffer.byteLength(JSON.stringify(final))).toBeLessThanOrEqual(bound);
    }
    expect(bound).toBe(2 + worstFinalEntryBytes(2));
  });
});
