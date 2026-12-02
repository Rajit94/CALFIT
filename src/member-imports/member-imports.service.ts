import { HttpException, Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { istDateString } from '../common/profile/age.js';
import { isUuid } from '../common/uuid.js';
import { issuesToException } from '../common/validation/validation-pipe.js';
import { MAX_PLANS_PER_GYM } from '../fees/fees.constants.js';
import { FeesService } from '../fees/fees.service.js';
import { GymAccessService } from '../gyms/gym-access.service.js';
import { MembersService } from '../members/members.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { readImportFile } from './import-file.js';
import type { UploadedCsv } from './import-file.js';
import {
  INTERNAL_ERROR_MESSAGE,
  NOT_PROCESSED_MESSAGE,
  classifyRows,
  countOutcomes,
  planKey,
  rowError,
  toRowError,
  worstCaseResultsBytes,
} from './import-rows.js';
import type { CheckedRow, RowLookups, RowResult } from './import-rows.js';
import { importNotFound, importResultsTooLarge } from './member-import-errors.js';
import { IMPORT_COLUMNS, MAX_RESULTS_JSON_BYTES } from './member-imports.constants.js';
import type { ImportHistoryQuery } from './member-imports.schemas.js';

const SUMMARY_SELECT = {
  id: true,
  fileName: true,
  status: true,
  totalRows: true,
  importedRows: true,
  failedRows: true,
  createdAt: true,
  completedAt: true,
} as const;

export interface ImportSummary {
  importId: string;
  fileName: string;
  status: string;
  totalRows: number;
  importedRows: number; // created
  failedRows: number; // skipped (invalid + duplicate) + failed while writing
  createdAt: string;
  completedAt: string | null;
}

export interface ImportCounts {
  created: number;
  skipped: number; // INVALID + DUPLICATE: never attempted
  failed: number; // FAILED: attempted and rolled back, or not reached
}

export interface PreviewResult {
  fileName: string;
  totalRows: number;
  counts: { valid: number; invalid: number; duplicate: number };
  rows: RowResult[];
}

export interface ImportResult {
  importId: string;
  fileName: string;
  status: 'COMPLETED';
  totalRows: number;
  counts: ImportCounts;
  rows: RowResult[];
}

export interface ImportDetail extends ImportSummary {
  uploadedById: string;
  counts: ImportCounts;
  rows: RowResult[];
}

type SummaryRow = {
  id: string;
  fileName: string;
  status: string;
  totalRows: number;
  importedRows: number;
  failedRows: number;
  createdAt: Date;
  completedAt: Date | null;
};

function toSummary(row: SummaryRow): ImportSummary {
  return {
    importId: row.id,
    fileName: row.fileName,
    status: row.status,
    totalRows: row.totalRows,
    importedRows: row.importedRows,
    failedRows: row.failedRows,
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
  };
}

function toCounts(results: readonly RowResult[]): ImportCounts {
  const c = countOutcomes(results);
  return { created: c.IMPORTED, skipped: c.INVALID + c.DUPLICATE, failed: c.FAILED };
}

// Only the error's class name and Prisma code are logged: database error text can contain the values of a query.
function describe(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? `${error.name} ${code}` : error.name;
}

// The 500 answer for anything unexpected. The exception filter replaces its message with a generic one.
const importStopped = (): InternalServerErrorException =>
  new InternalServerErrorException({
    code: 'IMPORT_FAILED',
    message: 'The import stopped because of a server error. Rows imported before the error were kept.',
  });

@Injectable()
export class MemberImportsService {
  private readonly logger = new Logger(MemberImportsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: GymAccessService,
    private readonly members: MembersService,
    private readonly fees: FeesService,
  ) {}

  // Header row only, with a UTF-8 byte order mark so Excel shows names in any script correctly.
  async template(ownerId: string, gymId: string): Promise<string> {
    await this.access.requireOwner(ownerId, gymId);
    return `﻿${IMPORT_COLUMNS.join(',')}\r\n`;
  }

  // Checks the file and every row. Reads only: never writes a membership, fee, import record or audit entry.
  async preview(ownerId: string, gymId: string, file: UploadedCsv | undefined): Promise<PreviewResult> {
    await this.access.requireOwner(ownerId, gymId);
    const parsed = readImportFile(file);
    const lookups = await this.guard('preview', () => this.lookups(gymId, istDateString()));
    const { results } = await this.guard('preview', () => classifyRows(parsed.rows, lookups));
    const c = countOutcomes(results);
    return {
      fileName: parsed.fileName,
      totalRows: results.length,
      counts: { valid: c.VALID, invalid: c.INVALID, duplicate: c.DUPLICATE },
      rows: results,
    };
  }

  // Checks everything again (a preview is never trusted), then writes each eligible row in its own transaction.
  async import(
    ownerId: string,
    gymId: string,
    file: UploadedCsv | undefined,
    ip: string | undefined,
  ): Promise<ImportResult> {
    const access = await this.access.requireOwner(ownerId, gymId);
    this.access.assertWritable(access);
    const parsed = readImportFile(file);
    const today = istDateString();

    const lookups = await this.guard('import check', () => this.lookups(gymId, today));
    const { results, eligible } = await this.guard('import check', () => classifyRows(parsed.rows, lookups));
    // Guarantees the stored report fits before any membership or fee is written.
    if (worstCaseResultsBytes(results) > MAX_RESULTS_JSON_BYTES) throw importResultsTooLarge();

    const { id: importId } = await this.guard('import start', () =>
      this.prisma.memberImport.create({
        data: {
          gymId,
          uploadedById: ownerId,
          fileName: parsed.fileName,
          status: 'PROCESSING',
          totalRows: results.length,
        },
        select: { id: true },
      }),
    );

    const indexByRow = new Map(results.map((r, i) => [r.row, i] as const));
    let processed = 0;
    for (const row of eligible) {
      const index = indexByRow.get(row.row)!;
      try {
        const written = await this.writeRow(ownerId, gymId, row, today, ip);
        results[index] = { row: row.row, outcome: 'IMPORTED', memberId: written.memberId, feeId: written.feeId };
      } catch (error) {
        const mapped = toRowError(error);
        if (!mapped) {
          results[index] = { row: row.row, outcome: 'FAILED', errors: [rowError(null, 'INTERNAL_ERROR', INTERNAL_ERROR_MESSAGE)] };
          await this.recordFailure(importId, gymId, ownerId, ip, results, processed + 1, error);
          throw importStopped();
        }
        results[index] = { row: row.row, outcome: 'FAILED', errors: [mapped] };
      }
      processed += 1;
    }

    const counts = toCounts(results);
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.memberImport.update({
          where: { id: importId },
          data: {
            status: 'COMPLETED',
            importedRows: counts.created,
            failedRows: counts.skipped + counts.failed,
            errors: results as never, // RowResult[]: plain JSON with no names or phone numbers
            completedAt: new Date(),
          },
        });
        await tx.auditLog.create({
          data: {
            actorId: ownerId,
            gymId,
            action: 'member_import.completed',
            entityType: 'member_import',
            entityId: importId,
            metadata: { status: 'COMPLETED', totalRows: results.length, ...counts },
            ip: ip ?? null,
          },
        });
      });
    } catch (error) {
      await this.recordFailure(importId, gymId, ownerId, ip, results, processed, error);
      throw importStopped();
    }

    return { importId, fileName: parsed.fileName, status: 'COMPLETED', totalRows: results.length, counts, rows: results };
  }

  async history(
    ownerId: string,
    gymId: string,
    query: ImportHistoryQuery,
  ): Promise<{ items: ImportSummary[]; nextCursor: string | null }> {
    await this.access.requireOwner(ownerId, gymId);
    if (query.cursor) {
      const known = await this.prisma.memberImport.findFirst({
        where: { id: query.cursor, gymId },
        select: { id: true },
      });
      if (!known) throw issuesToException([{ message: 'Invalid cursor', path: ['cursor'] }]);
    }
    const rows = await this.prisma.memberImport.findMany({
      where: { gymId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      select: SUMMARY_SELECT,
    });
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: page.map(toSummary),
      nextCursor: rows.length > query.limit && last ? last.id : null,
    };
  }

  async details(ownerId: string, gymId: string, importId: string): Promise<ImportDetail> {
    await this.access.requireOwner(ownerId, gymId);
    if (!isUuid(importId)) throw importNotFound();
    const row = await this.prisma.memberImport.findFirst({
      where: { id: importId, gymId },
      select: { ...SUMMARY_SELECT, uploadedById: true, errors: true },
    });
    if (!row) throw importNotFound();
    const rows = Array.isArray(row.errors) ? (row.errors as unknown as RowResult[]) : [];
    return { ...toSummary(row), uploadedById: row.uploadedById, counts: toCounts(rows), rows };
  }

  // ---------------------------------------------------------------- internals

  // One row, one transaction: every check that depends on the database runs again through the transaction client,
  // then the membership and the optional first fee cycle are written. Any error rolls the whole row back.
  private writeRow(
    ownerId: string,
    gymId: string,
    row: CheckedRow,
    today: string,
    ip: string | undefined,
  ): Promise<{ memberId: string; feeId: string | null }> {
    return this.prisma.$transaction(async (tx) => {
      const existing = await this.members.findExistingMembership(tx, gymId, row.phone);
      this.members.assertCanAdd(existing);
      const memberId = await this.members.addWithin(tx, {
        ownerId,
        gymId,
        name: row.name,
        phone: row.phone,
        existing,
        ip,
        now: new Date(),
      });
      let feeId: string | null = null;
      if (row.planId !== null && row.startDate !== null) {
        feeId = await this.fees.assignWithin(tx, {
          ownerId,
          gymId,
          gymMemberId: memberId,
          planId: row.planId,
          startDate: row.startDate,
          dueDate: row.dueDate ?? undefined,
          today,
          ip,
        });
      }
      return { memberId, feeId };
    });
  }

  // Lookups for row checking, all through the normal client (no transaction is open during checking).
  private async lookups(gymId: string, today: string): Promise<RowLookups> {
    // A gym can never have more than MAX_PLANS_PER_GYM (50) plans, active or not, and plans are never deleted.
    const plans = await this.prisma.membershipPlan.findMany({
      where: { gymId },
      select: { id: true, name: true, durationDays: true, isActive: true },
      take: MAX_PLANS_PER_GYM,
    });
    return {
      today,
      plans: new Map(plans.map((p) => [planKey(p.name), p] as const)),
      findExistingMembership: (phone) => this.members.findExistingMembership(this.prisma, gymId, phone),
      assertCanAdd: (existing) => this.members.assertCanAdd(existing),
      assertNoOverlap: (gymMemberId, dates) => this.fees.assertNoOverlap(this.prisma, gymMemberId, dates),
    };
  }

  // After an unexpected error: rows not yet reached become FAILED (not processed), the record becomes FAILED with
  // the counts so far, and a member_import.failed audit entry is written. Each write is attempted on its own and
  // a failure is only logged, never thrown. Rows already imported stay committed.
  private async recordFailure(
    importId: string,
    gymId: string,
    ownerId: string,
    ip: string | undefined,
    results: RowResult[],
    processedRows: number,
    error: unknown,
  ): Promise<void> {
    this.logger.error(`Member import ${importId} stopped: ${describe(error)}`);
    for (let i = 0; i < results.length; i += 1) {
      const r = results[i]!;
      if (r.outcome === 'VALID') {
        results[i] = { row: r.row, outcome: 'FAILED', errors: [rowError(null, 'NOT_PROCESSED', NOT_PROCESSED_MESSAGE)] };
      }
    }
    const counts = toCounts(results);
    try {
      await this.prisma.memberImport.update({
        where: { id: importId },
        data: {
          status: 'FAILED',
          importedRows: counts.created,
          failedRows: counts.skipped + counts.failed,
          errors: results as never,
          completedAt: new Date(),
        },
      });
    } catch (updateError) {
      this.logger.error(`Could not mark member import ${importId} as failed: ${describe(updateError)}`);
    }
    try {
      await this.prisma.auditLog.create({
        data: {
          actorId: ownerId,
          gymId,
          action: 'member_import.failed',
          entityType: 'member_import',
          entityId: importId,
          metadata: {
            status: 'FAILED',
            totalRows: results.length,
            processedRows,
            ...counts,
            errorCode: 'INTERNAL_ERROR',
          },
          ip: ip ?? null,
        },
      });
    } catch (auditError) {
      this.logger.error(`Could not write audit entry member_import.failed: ${describe(auditError)}`);
    }
  }

  // Business errors pass through; anything else is logged by class name only and answered with a plain 500.
  private async guard<T>(stage: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.error(`Member ${stage} failed: ${describe(error)}`);
      throw importStopped();
    }
  }
}
