import { HttpException } from '@nestjs/common';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { checkCycleDates } from '../fees/fee-cycle-dates.js';
import type { CycleDates } from '../fees/fee-cycle-dates.js';
import type { ExistingMembership } from '../members/members.service.js';
import { addMemberSchema } from '../members/members.schemas.js';
import { parseImportDate } from './import-date.js';
import type { CsvDataRow } from './import-file.js';
import { normalizeIndianPhone } from './import-phone.js';
import {
  IMPORT_COLUMNS,
  MAX_ERROR_CODE_LENGTH,
  MAX_ERROR_MESSAGE_LENGTH,
} from './member-imports.constants.js';
import type { ImportColumn } from './member-imports.constants.js';

// ------------------------------------------------------------------ types

// Row results never contain a name or a phone number: only the row number, outcome, errors and record ids.
export interface RowError {
  field: ImportColumn | null; // null = the row as a whole
  code: string;
  message: string;
}

// VALID only appears in a preview. A stored import has IMPORTED, INVALID, DUPLICATE or FAILED.
export type RowOutcome = 'VALID' | 'IMPORTED' | 'INVALID' | 'DUPLICATE' | 'FAILED';

export interface RowResult {
  row: number;
  outcome: RowOutcome;
  errors?: RowError[];
  duplicateOf?: number; // the row that claimed the same phone number
  memberId?: string;
  feeId?: string | null;
}

// A row that passed every check. Held in memory only, never stored or returned.
export interface CheckedRow {
  row: number;
  name: string;
  phone: string; // +91XXXXXXXXXX
  planId: string | null;
  startDate: string | null;
  dueDate: string | null;
}

export interface ImportPlan {
  id: string;
  name: string;
  durationDays: number;
  isActive: boolean;
}

// What row checking needs from the database. Preview and import both give the normal (non-transaction) client here.
export interface RowLookups {
  today: string; // YYYY-MM-DD in IST, fixed for the whole request
  plans: ReadonlyMap<string, ImportPlan>; // keyed by planKey(name)
  findExistingMembership(phone: string): Promise<ExistingMembership | null>;
  assertCanAdd(existing: ExistingMembership | null): void; // throws MEMBER_EXISTS
  assertNoOverlap(gymMemberId: string, dates: CycleDates): Promise<void>; // throws FEE_PERIOD_OVERLAP
}

export interface Classification {
  results: RowResult[]; // one per data row, in file order
  eligible: CheckedRow[]; // VALID rows: the first valid occurrence of each phone number
}

// ------------------------------------------------------------------ messages

const PHONE_FORMAT_MESSAGE =
  'Enter a 10-digit Indian mobile number. It may start with 0, 91 or +91; spaces, hyphens and brackets are ignored.';
const DATE_FORMAT_MESSAGE = 'Use YYYY-MM-DD, DD/MM/YYYY or DD-MM-YYYY with a real calendar date.';
const ROW_REJECTED_MESSAGE = 'This row could not be imported.';
export const INTERNAL_ERROR_MESSAGE = 'This row was not imported because of a server error.';
export const NOT_PROCESSED_MESSAGE = 'This row was not imported because the import stopped at an earlier row.';

const clip = (text: string, max: number): string => (text.length > max ? text.slice(0, max) : text);

export function rowError(field: ImportColumn | null, code: string, message: string): RowError {
  return { field, code: clip(code, MAX_ERROR_CODE_LENGTH), message: clip(message, MAX_ERROR_MESSAGE_LENGTH) };
}

// Plan names are unique per gym ignoring case (PLAN_NAME_TAKEN), and stored with single spaces.
export const planKey = (name: string): string => name.trim().replace(/\s+/g, ' ').toLowerCase();

// Business errors from the shared member and fee rules, with the column they belong to.
const FIELD_BY_CODE: Record<string, ImportColumn | null> = {
  MEMBER_EXISTS: null,
  FEE_PERIOD_OVERLAP: null,
  MEMBER_NOT_BILLABLE: null,
  MEMBER_NOT_FOUND: null,
  PLAN_NOT_FOUND: 'plan',
  PLAN_INACTIVE: 'plan',
};
const RANGE_CODE_BY_FIELD: Record<string, { field: ImportColumn; code: string }> = {
  startDate: { field: 'startDate', code: 'START_DATE_OUT_OF_RANGE' },
  dueDate: { field: 'dueDate', code: 'DUE_DATE_OUT_OF_RANGE' },
};

// Turns an error thrown by a shared business rule into a row error. Returns null for anything that is not a
// business rule (a 5xx, a database or programming error): the caller treats those as unexpected.
// Messages come from our own code only; they never contain values from the file.
export function toRowError(error: unknown): RowError | null {
  if (isUniqueViolation(error)) {
    return rowError(null, 'MEMBER_EXISTS', 'This phone number is already in your member list.');
  }
  if (!(error instanceof HttpException) || error.getStatus() >= 500) return null;

  const body = error.getResponse() as { code?: unknown; message?: unknown; details?: unknown };
  const code = typeof body.code === 'string' ? body.code : '';
  const message = typeof body.message === 'string' ? body.message : ROW_REJECTED_MESSAGE;

  if (code === 'VALIDATION_FAILED' && Array.isArray(body.details)) {
    const detail = body.details[0] as { field?: unknown; message?: unknown } | undefined;
    const range = typeof detail?.field === 'string' ? RANGE_CODE_BY_FIELD[detail.field] : undefined;
    if (range && typeof detail?.message === 'string') return rowError(range.field, range.code, detail.message);
    return rowError(null, 'ROW_REJECTED', ROW_REJECTED_MESSAGE);
  }
  if (code in FIELD_BY_CODE) return rowError(FIELD_BY_CODE[code] ?? null, code, message);
  return rowError(null, 'ROW_REJECTED', ROW_REJECTED_MESSAGE);
}

// ------------------------------------------------------------------ one row

// Checks one row against every rule. At most one error per column (the first failing check) plus at most one
// for the row as a whole, so a row never has more than 6 errors. Throws only for unexpected errors.
export async function checkRow(
  data: CsvDataRow,
  lookups: RowLookups,
): Promise<{ errors: RowError[]; checked: CheckedRow | null }> {
  if (data.extraValues) {
    return {
      errors: [rowError(null, 'COLUMN_COUNT', 'This row has more values than the header row has columns.')],
      checked: null,
    };
  }

  const found = new Map<ImportColumn | 'row', RowError>();
  const add = (error: RowError) => {
    const key = error.field ?? 'row';
    if (!found.has(key)) found.set(key, error);
  };
  const addFrom = (error: unknown) => {
    const mapped = toRowError(error);
    if (!mapped) throw error;
    add(mapped);
  };
  const cell = (column: ImportColumn): string => (data.values[column] ?? '').trim();

  // Name and phone: the same schemas as adding a member by hand.
  const nameRaw = cell('name');
  let name: string | null = null;
  if (nameRaw === '') {
    add(rowError('name', 'NAME_REQUIRED', 'Name is required.'));
  } else {
    const parsed = addMemberSchema.shape.name.safeParse(nameRaw);
    if (parsed.success) name = parsed.data;
    else add(rowError('name', 'INVALID_NAME', parsed.error.issues[0]?.message ?? 'Enter a valid name.'));
  }

  const phoneRaw = cell('phone');
  let phone: string | null = null;
  if (phoneRaw === '') {
    add(rowError('phone', 'PHONE_REQUIRED', 'Phone is required.'));
  } else {
    const normalized = normalizeIndianPhone(phoneRaw);
    if (normalized === null) {
      add(rowError('phone', 'INVALID_PHONE', PHONE_FORMAT_MESSAGE));
    } else {
      const parsed = addMemberSchema.shape.phone.safeParse(normalized);
      if (parsed.success) phone = parsed.data;
      else add(rowError('phone', 'INVALID_PHONE', parsed.error.issues[0]?.message ?? PHONE_FORMAT_MESSAGE));
    }
  }

  // Plan: an existing active plan of this gym. Plans are never created here.
  const planRaw = cell('plan');
  let plan: ImportPlan | null = null;
  if (planRaw !== '') {
    const match = lookups.plans.get(planKey(planRaw));
    if (!match) add(rowError('plan', 'PLAN_NOT_FOUND', 'Plan not found.'));
    else if (!match.isActive) add(rowError('plan', 'PLAN_INACTIVE', 'This plan is no longer active.'));
    else plan = match;
  }

  // Dates: only with a plan. startDate is required when a plan is given; dueDate is optional.
  const startRaw = cell('startDate');
  const dueRaw = cell('dueDate');
  if (planRaw === '') {
    if (startRaw !== '') {
      add(rowError('startDate', 'PLAN_REQUIRED', 'A start date needs a plan. Give a plan or leave startDate empty.'));
    }
    if (dueRaw !== '') {
      add(rowError('dueDate', 'PLAN_REQUIRED', 'A due date needs a plan. Give a plan or leave dueDate empty.'));
    }
  } else if (startRaw === '') {
    add(rowError('startDate', 'START_DATE_REQUIRED', 'Give a start date for the plan.'));
  }
  const startDate = startRaw === '' ? null : parseImportDate(startRaw);
  if (startRaw !== '' && startDate === null) add(rowError('startDate', 'INVALID_DATE', DATE_FORMAT_MESSAGE));
  const dueDate = dueRaw === '' ? null : parseImportDate(dueRaw);
  if (dueRaw !== '' && dueDate === null) add(rowError('dueDate', 'INVALID_DATE', DATE_FORMAT_MESSAGE));

  // The fee date windows, with the same function as assigning a fee by hand.
  let dates: CycleDates | null = null;
  if (plan && startDate !== null && !found.has('startDate') && !found.has('dueDate')) {
    try {
      dates = checkCycleDates(lookups.today, startDate, dueDate ?? undefined, plan.durationDays);
    } catch (error) {
      addFrom(error);
    }
  }

  // The existing membership, found the same way as adding a member by hand (invited phone, then registered user).
  if (phone !== null) {
    const existing = await lookups.findExistingMembership(phone);
    try {
      lookups.assertCanAdd(existing);
      // A removed or rejected row is reused and may still hold fee cycles: they must not overlap the new one.
      if (existing && dates) await lookups.assertNoOverlap(existing.id, dates);
    } catch (error) {
      addFrom(error);
    }
  }

  const order: Array<ImportColumn | 'row'> = [...IMPORT_COLUMNS, 'row'];
  const errors = order.flatMap((key) => {
    const error = found.get(key);
    return error ? [error] : [];
  });
  if (errors.length > 0 || name === null || phone === null) return { errors, checked: null };

  return {
    errors: [],
    checked: {
      row: data.row,
      name,
      phone,
      planId: plan?.id ?? null,
      startDate: plan ? startDate : null,
      dueDate: plan ? dueDate : null,
    },
  };
}

// ------------------------------------------------------------------ the whole file

// Checks every row, then decides duplicates in file order. The first row with a phone number that passed
// every check claims the number; a later row that passed with the same number is DUPLICATE. A row that
// failed a check is INVALID, keeps its own errors and never claims a number. Preview and import both use this.
export async function classifyRows(rows: readonly CsvDataRow[], lookups: RowLookups): Promise<Classification> {
  const results: RowResult[] = [];
  const eligible: CheckedRow[] = [];
  const claimedBy = new Map<string, number>();

  for (const data of rows) {
    const { errors, checked } = await checkRow(data, lookups);
    if (!checked) {
      results.push({ row: data.row, outcome: 'INVALID', errors });
      continue;
    }
    const first = claimedBy.get(checked.phone);
    if (first !== undefined) {
      results.push({
        row: data.row,
        outcome: 'DUPLICATE',
        duplicateOf: first,
        errors: [rowError(null, 'DUPLICATE_IN_FILE', `Same phone number as row ${first}.`)],
      });
      continue;
    }
    claimedBy.set(checked.phone, data.row);
    eligible.push(checked);
    results.push({ row: data.row, outcome: 'VALID' });
  }
  return { results, eligible };
}

export function countOutcomes(results: readonly RowResult[]): Record<RowOutcome, number> {
  const counts: Record<RowOutcome, number> = { VALID: 0, IMPORTED: 0, INVALID: 0, DUPLICATE: 0, FAILED: 0 };
  for (const r of results) counts[r.outcome] += 1;
  return counts;
}

// ------------------------------------------------------------------ stored size

const UUID_SAMPLE = '00000000-0000-4000-8000-000000000000';
const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

// The largest entry a VALID row can turn into once the import has run: IMPORTED with both ids, or FAILED with
// one error of the maximum length (a business rule, a server error or "not processed").
export function worstFinalEntryBytes(row: number): number {
  const imported: RowResult = { row, outcome: 'IMPORTED', memberId: UUID_SAMPLE, feeId: UUID_SAMPLE };
  const failed: RowResult = {
    row,
    outcome: 'FAILED',
    errors: [
      {
        field: 'startDate', // the longest column name
        code: 'X'.repeat(MAX_ERROR_CODE_LENGTH),
        message: 'X'.repeat(MAX_ERROR_MESSAGE_LENGTH),
      },
    ],
  };
  return Math.max(bytes(imported), bytes(failed));
}

// An upper bound for JSON.stringify(final results), worked out BEFORE anything is written.
export function worstCaseResultsBytes(results: readonly RowResult[]): number {
  let total = 2 + Math.max(0, results.length - 1); // [ ] and the commas
  for (const r of results) total += r.outcome === 'VALID' ? worstFinalEntryBytes(r.row) : bytes(r);
  return total;
}
