import { randomUUID } from 'node:crypto';
import { HttpException, Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { failure } from '../../test/support/failure.js';
import { makeImportDb } from '../../test/support/fake-import-db.js';
import { FeesService } from '../fees/fees.service.js';
import { GymAccessService } from '../gyms/gym-access.service.js';
import { conflict } from '../gyms/gym-errors.js';
import { MembersService } from '../members/members.service.js';
import type { UploadedCsv } from './import-file.js';
import type { RowResult } from './import-rows.js';
import { MemberImportsService } from './member-imports.service.js';

const NOW = new Date('2026-11-04T10:00:00.000Z');
const TODAY = '2026-11-04'; // in India
const HEADER = 'name,phone,plan,startDate,dueDate';

function setup() {
  const db = makeImportDb();
  const owner = db.seed.user({ name: 'Owner' });
  const gym = db.seed.gym({ code: 'K7M2QX', createdById: owner.id });
  const sub = db.seed.sub({ gymId: gym.id, status: 'TRIAL' });
  db.seed.member({ gymId: gym.id, userId: owner.id, role: 'OWNER', status: 'ACTIVE' });
  const monthly = db.seed.plan({ gymId: gym.id, name: 'Monthly', durationDays: 30, price: 500 });
  const access = new GymAccessService(db.prisma as never);
  const members = new MembersService(db.prisma as never, access);
  const fees = new FeesService(db.prisma as never, access);
  const service = new MemberImportsService(db.prisma as never, access, members, fees);

  const csv = (...lines: string[]): UploadedCsv => {
    const buffer = Buffer.from([HEADER, ...lines].join('\r\n'), 'utf8');
    return { originalname: 'my members.csv', mimetype: 'text/csv', size: buffer.length, buffer };
  };
  const snapshot = () =>
    JSON.stringify([db.state.members, db.state.fees, db.state.audits, db.state.consents, db.imports]);
  const importFile = (file: UploadedCsv) => service.import(owner.id, gym.id, file, '1.2.3.4');
  const byPhone = (phone: string) => db.state.members.filter((m) => m.invitedPhone === phone);

  return { db, owner, gym, sub, monthly, members, fees, service, csv, snapshot, importFile, byPhone };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('access', () => {
  it('is for the owner only: 404 for strangers, 403 for members, on every endpoint', async () => {
    const { db, gym, service, csv } = setup();
    const stranger = db.seed.user();
    const member = db.seed.user();
    db.seed.member({ gymId: gym.id, userId: member.id, role: 'MEMBER', status: 'ACTIVE' });
    const calls = (userId: string) => [
      service.template(userId, gym.id),
      service.preview(userId, gym.id, csv('Asha,9876543210')),
      service.import(userId, gym.id, csv('Asha,9876543210'), undefined),
      service.history(userId, gym.id, { limit: 20 }),
      service.details(userId, gym.id, randomUUID()),
    ];
    for (const call of calls(stranger.id)) expect(await failure(call)).toEqual({ status: 404, code: 'GYM_NOT_FOUND' });
    for (const call of calls(member.id)) expect(await failure(call)).toEqual({ status: 403, code: 'GYM_FORBIDDEN' });
  });

  it('allows template, preview and history in read-only and suspended gyms, but not import', async () => {
    const { db, owner, gym, sub, service, csv, importFile, snapshot } = setup();
    for (const change of [() => (sub.status = 'READ_ONLY'), () => ((sub.status = 'TRIAL'), (gym.status = 'SUSPENDED'))]) {
      change();
      await expect(service.template(owner.id, gym.id)).resolves.toContain('name,phone');
      await expect(service.preview(owner.id, gym.id, csv('Asha,9876543210'))).resolves.toMatchObject({ counts: { valid: 1 } });
      await expect(service.history(owner.id, gym.id, { limit: 20 })).resolves.toEqual({ items: [], nextCursor: null });
      const before = snapshot();
      const blocked = await failure(importFile(csv('Asha,9876543210')));
      expect(blocked).toEqual({ status: 403, code: gym.status === 'SUSPENDED' ? 'GYM_SUSPENDED' : 'GYM_READ_ONLY' });
      expect(snapshot()).toBe(before);
    }
    expect(db.imports).toHaveLength(0);
  });
});

describe('template', () => {
  it('is the header row only, with a byte order mark', async () => {
    const { owner, gym, service } = setup();
    expect(await service.template(owner.id, gym.id)).toBe('﻿name,phone,plan,startDate,dueDate\r\n');
  });
});

describe('preview', () => {
  it('classifies every row and writes nothing at all', async () => {
    const { db, owner, gym, service, csv, snapshot } = setup();
    db.seed.member({ gymId: gym.id, invitedPhone: '+919876543212', invitedName: 'Old', status: 'INVITED' });
    const before = snapshot();

    const result = await service.preview(
      owner.id,
      gym.id,
      csv('Asha,9876543210,Monthly,04/11/2026', 'Ravi,9876543211', 'Asha Again,+919876543210', 'Already,9876543212', 'X,12'),
    );

    expect(snapshot()).toBe(before);
    expect(result).toMatchObject({ fileName: 'my members.csv', totalRows: 5, counts: { valid: 2, invalid: 2, duplicate: 1 } });
    expect(result.rows.map((r) => [r.row, r.outcome])).toEqual([
      [2, 'VALID'],
      [3, 'VALID'],
      [4, 'DUPLICATE'],
      [5, 'INVALID'],
      [6, 'INVALID'],
    ]);
    expect(JSON.stringify(result)).not.toMatch(/987654321\d|Asha|Ravi/);
  });

  it('refuses a bad file before reading the database', async () => {
    const { owner, gym, service } = setup();
    const file: UploadedCsv = { originalname: 'members.xlsx', mimetype: 'text/csv', size: 3, buffer: Buffer.from('a,b') };
    expect(await failure(service.preview(owner.id, gym.id, file))).toEqual({ status: 415, code: 'IMPORT_FILE_TYPE' });
  });
});

describe('import', () => {
  it('creates INVITED members without WhatsApp consent, with a first fee at the plan price when a plan is given', async () => {
    const { db, gym, monthly, csv, importFile, byPhone } = setup();

    const result = await importFile(csv('Asha Rao,98765 43210,monthly,04-11-2026', 'Ravi,09876543211,,,'));

    expect(result).toMatchObject({ status: 'COMPLETED', totalRows: 2, counts: { created: 2, skipped: 0, failed: 0 } });
    const [asha] = byPhone('+919876543210');
    expect(asha).toMatchObject({ status: 'INVITED', invitedName: 'Asha Rao', userId: null, whatsappConsent: false });
    expect(byPhone('+919876543211')[0]).toMatchObject({ status: 'INVITED', whatsappConsent: false });
    expect(db.state.fees).toHaveLength(1);
    expect(db.state.fees[0]).toMatchObject({ gymMemberId: asha!.id, planId: monthly.id, amount: 500, status: 'PENDING' });
    expect(db.state.fees[0]!.dueDate.toISOString().slice(0, 10)).toBe(TODAY);
    expect(result.rows).toEqual([
      { row: 2, outcome: 'IMPORTED', memberId: asha!.id, feeId: db.state.fees[0]!.id },
      { row: 3, outcome: 'IMPORTED', memberId: byPhone('+919876543211')[0]!.id, feeId: null },
    ]);

    const record = db.imports[0]!;
    expect(record).toMatchObject({
      gymId: gym.id, fileName: 'my members.csv', status: 'COMPLETED', totalRows: 2, importedRows: 2, failedRows: 0,
    });
    expect(record.errors).toEqual(result.rows);
    expect(record.completedAt).toBeInstanceOf(Date);

    const actions = db.state.audits.map((a) => a.action);
    expect(actions.filter((a) => a === 'gym_member.added')).toHaveLength(2);
    expect(actions.filter((a) => a === 'fee.assigned')).toHaveLength(1);
    const done = db.state.audits.find((a) => a.action === 'member_import.completed')!;
    expect(done).toMatchObject({ entityType: 'member_import', entityId: record.id, ip: '1.2.3.4' });
    expect(done.metadata).toEqual({ status: 'COMPLETED', totalRows: 2, created: 2, skipped: 0, failed: 0 });
  });

  it('skips invalid and duplicate rows and imports the rest (partial success is COMPLETED)', async () => {
    const { db, csv, importFile } = setup();
    const result = await importFile(csv('Asha,9876543210', 'Bad,123', 'Asha Two,+919876543210', 'Ravi,9876543211,Gold,2026-11-04'));
    expect(result.counts).toEqual({ created: 1, skipped: 3, failed: 0 });
    expect(result.rows.map((r) => r.outcome)).toEqual(['IMPORTED', 'INVALID', 'DUPLICATE', 'INVALID']);
    expect(db.imports[0]).toMatchObject({ status: 'COMPLETED', importedRows: 1, failedRows: 3 });
    expect(db.state.members.filter((m) => m.role === 'MEMBER')).toHaveLength(1);
  });

  it('refuses ACTIVE, INVITED and PENDING people, found by invited phone or by registered user', async () => {
    const { db, gym, csv, importFile } = setup();
    db.seed.member({ gymId: gym.id, invitedPhone: '+919876543210', status: 'INVITED' });
    const registered = db.seed.user({ phone: '+919876543211' });
    db.seed.member({ gymId: gym.id, userId: registered.id, status: 'ACTIVE' });
    const pending = db.seed.user({ phone: '+919876543212' });
    db.seed.member({ gymId: gym.id, userId: pending.id, status: 'PENDING' });
    const before = db.state.members.map((m) => ({ ...m }));

    const result = await importFile(csv('A1,9876543210', 'A2,9876543211', 'A3,9876543212'));

    expect(result.rows.map((r) => r.errors?.[0]?.code)).toEqual(['MEMBER_EXISTS', 'MEMBER_EXISTS', 'MEMBER_EXISTS']);
    expect(db.state.members).toEqual(before); // nothing changed: pending requests are never approved
  });

  it('reuses a removed member row, keeping its fee history and revoking old WhatsApp consent', async () => {
    const { db, gym, monthly, csv, importFile } = setup();
    const person = db.seed.user({ phone: '+919876543210' });
    const removed = db.seed.member({
      gymId: gym.id, userId: person.id, status: 'REMOVED', removedAt: new Date('2026-09-01T00:00:00.000Z'), whatsappConsent: false,
    });
    db.seed.fee({
      gymId: gym.id, gymMemberId: removed.id, planId: monthly.id, periodStart: new Date('2026-08-01T00:00:00.000Z'),
      periodEnd: new Date('2026-08-30T00:00:00.000Z'), dueDate: new Date('2026-08-01T00:00:00.000Z'), amount: 500, status: 'PAID',
    });
    db.state.consents.push({ id: randomUUID(), userId: person.id, gymId: gym.id, type: 'WHATSAPP', revokedAt: null });

    const result = await importFile(csv('Asha,9876543210,Monthly,2026-11-04'));

    expect(result.rows[0]).toMatchObject({ outcome: 'IMPORTED', memberId: removed.id });
    expect(removed).toMatchObject({ status: 'INVITED', removedAt: null, whatsappConsent: false });
    expect(db.state.fees.filter((f) => f.gymMemberId === removed.id)).toHaveLength(2);
    expect(db.state.consents[0]!.revokedAt).toEqual(NOW);
  });

  it('checks every row again inside its own transaction, whatever an earlier check said', async () => {
    const { db, gym, members, csv, importFile } = setup();
    db.seed.member({ gymId: gym.id, invitedPhone: '+919876543210', status: 'INVITED' });
    // The whole-file check misses the existing row (as if it appeared after the check); the transaction finds it.
    vi.spyOn(members, 'findExistingMembership').mockResolvedValueOnce(null);

    const result = await importFile(csv('Asha,9876543210'));

    expect(result.rows[0]).toMatchObject({ outcome: 'FAILED', errors: [{ code: 'MEMBER_EXISTS' }] });
    expect(result.counts).toEqual({ created: 0, skipped: 0, failed: 1 });
  });

  it('rolls back the membership when the fee fails, and keeps the rows before and after', async () => {
    const { db, fees, csv, importFile, byPhone } = setup();
    let call = 0;
    vi.spyOn(fees, 'assignWithin').mockImplementation(async (tx, input) => {
      call += 1;
      if (call === 2) throw conflict('FEE_PERIOD_OVERLAP', 'This member already has a fee that covers some of these days.');
      return FeesService.prototype.assignWithin.call(fees, tx, input);
    });

    const result = await importFile(
      csv('A1,9876543210,Monthly,2026-11-04', 'A2,9876543211,Monthly,2026-11-04', 'A3,9876543212,Monthly,2026-11-04'),
    );

    expect(result.rows.map((r) => r.outcome)).toEqual(['IMPORTED', 'FAILED', 'IMPORTED']);
    expect(result.rows[1]!.errors).toEqual([
      { field: null, code: 'FEE_PERIOD_OVERLAP', message: 'This member already has a fee that covers some of these days.' },
    ]);
    expect(byPhone('+919876543211')).toHaveLength(0); // spreadsheet row 3: the membership was rolled back with its fee
    expect(byPhone('+919876543210')).toHaveLength(1);
    expect(byPhone('+919876543212')).toHaveLength(1);
    expect(db.state.fees).toHaveLength(2);
    expect(db.state.audits.filter((a) => a.action === 'gym_member.added')).toHaveLength(2);
    expect(db.imports[0]).toMatchObject({ status: 'COMPLETED', importedRows: 2, failedRows: 1 });
  });

  it('never writes or retries a duplicate, even when the row that claimed the number fails', async () => {
    const { db, members, csv, importFile } = setup();
    const addWithin = vi.spyOn(members, 'addWithin').mockRejectedValueOnce(
      conflict('MEMBER_EXISTS', 'This phone number is already in your member list or has a pending request.'),
    );

    const result = await importFile(csv('First,9876543210', 'Second,9876543210'));

    expect(result.rows).toMatchObject([
      { row: 2, outcome: 'FAILED', errors: [{ code: 'MEMBER_EXISTS' }] },
      { row: 3, outcome: 'DUPLICATE', duplicateOf: 2 },
    ]);
    expect(addWithin).toHaveBeenCalledTimes(1);
    expect(db.state.members.filter((m) => m.role === 'MEMBER')).toHaveLength(0);
  });

  it('stops on an unexpected error, keeps earlier rows, and records the failure safely', async () => {
    const { db, gym, fees, csv, importFile, byPhone } = setup();
    const logged: string[] = [];
    vi.spyOn(Logger.prototype, 'error').mockImplementation((message: unknown) => {
      logged.push(String(message));
    });
    let call = 0;
    vi.spyOn(fees, 'assignWithin').mockImplementation(async (tx, input) => {
      call += 1;
      if (call === 2) throw new Error('database exploded near +919876543211 Ravi Kumar');
      return FeesService.prototype.assignWithin.call(fees, tx, input);
    });

    const error = await importFile(
      csv('Asha Rao,9876543210,Monthly,2026-11-04', 'Ravi Kumar,9876543211,Monthly,2026-11-04', 'Mira,9876543212', 'Bad,1'),
    ).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(500);
    expect(byPhone('+919876543210')).toHaveLength(1); // row 2 stays committed
    expect(byPhone('+919876543211')).toHaveLength(0); // row 3 rolled back
    expect(byPhone('+919876543212')).toHaveLength(0); // row 4 never reached

    const record = db.imports[0]!;
    expect(record).toMatchObject({ status: 'FAILED', importedRows: 1, failedRows: 3 });
    expect((record.errors as RowResult[]).map((r) => [r.row, r.outcome, r.errors?.[0]?.code ?? null])).toEqual([
      [2, 'IMPORTED', null],
      [3, 'FAILED', 'INTERNAL_ERROR'],
      [4, 'FAILED', 'NOT_PROCESSED'],
      [5, 'INVALID', 'INVALID_PHONE'],
    ]);
    const audit = db.state.audits.find((a) => a.action === 'member_import.failed')!;
    expect(audit).toMatchObject({ gymId: gym.id, entityType: 'member_import', entityId: record.id });
    expect(audit.metadata).toEqual({
      status: 'FAILED', totalRows: 4, processedRows: 2, created: 1, skipped: 1, failed: 2, errorCode: 'INTERNAL_ERROR',
    });
    expect(db.state.audits.some((a) => a.action === 'member_import.completed')).toBe(false);
    expect(logged.join('\n')).not.toMatch(/9876543211|Ravi|exploded/);
  });

  it('stores no names or phone numbers in the import record or the import audit entries', async () => {
    const { db, csv, importFile } = setup();
    await importFile(csv('Asha Rao,9876543210,Monthly,2026-11-04', 'Ravi Kumar,12345', 'Mira Shah,+91 98765 43210'));
    const stored = JSON.stringify([db.imports, db.state.audits.filter((a) => a.entityType === 'member_import')]);
    expect(stored).not.toMatch(/9876543210|98765 43210|Asha|Ravi|Kumar|Mira|Shah/);
  });
});

describe('plan lookup', () => {
  it('loads at most 50 plans (the per-gym limit), once per request, and still matches any of them', async () => {
    const { db, owner, gym, service, csv, importFile, byPhone } = setup();
    for (let i = 2; i <= 50; i += 1) db.seed.plan({ gymId: gym.id, name: `Plan ${i}`, durationDays: 30, price: 100 + i });
    const findMany = vi.spyOn(db.prisma.membershipPlan, 'findMany');

    await service.preview(owner.id, gym.id, csv('Asha,9876543210,plan 50,2026-11-04'));
    const result = await importFile(csv('Asha,9876543210,PLAN 50,2026-11-04', 'Ravi,9876543211,Monthly,2026-11-04'));

    expect(findMany).toHaveBeenCalledTimes(2); // one lookup for the preview, one for the import
    for (const [args] of findMany.mock.calls) {
      expect(args).toMatchObject({ where: { gymId: gym.id }, take: 50 });
    }
    expect(result.rows.map((r) => r.outcome)).toEqual(['IMPORTED', 'IMPORTED']);
    const plan50 = db.state.plans.find((p) => p.name === 'Plan 50')!;
    expect(db.state.fees.find((f) => f.gymMemberId === byPhone('+919876543210')[0]!.id)).toMatchObject({ planId: plan50.id, amount: 150 });
  });
});

describe('history and details', () => {
  it('lists imports newest first with paging, and shows one import with its rows', async () => {
    const { owner, gym, service, csv, importFile } = setup();
    const first = await importFile(csv('Asha,9876543210'));
    const second = await importFile(csv('Ravi,9876543211', 'Bad,1'));

    const page1 = await service.history(owner.id, gym.id, { limit: 1 });
    expect(page1.items.map((i) => i.importId)).toEqual([second.importId]);
    expect(page1.items[0]).toMatchObject({ fileName: 'my members.csv', status: 'COMPLETED', totalRows: 2, importedRows: 1, failedRows: 1 });
    expect(page1.items[0]).not.toHaveProperty('rows');
    const page2 = await service.history(owner.id, gym.id, { limit: 1, cursor: page1.nextCursor! });
    expect(page2).toEqual({ items: [expect.objectContaining({ importId: first.importId })], nextCursor: null });

    const detail = await service.details(owner.id, gym.id, second.importId);
    expect(detail).toMatchObject({ importId: second.importId, uploadedById: owner.id, counts: { created: 1, skipped: 1, failed: 0 } });
    expect(detail.rows).toEqual(second.rows);
  });

  it('answers 404 for unknown, malformed or other gyms\' imports, and 400 for an unknown cursor', async () => {
    const { db, owner, gym, service, csv, importFile } = setup();
    const done = await importFile(csv('Asha,9876543210'));
    const otherGym = db.seed.gym({ code: 'OTHER2' });
    db.seed.sub({ gymId: otherGym.id });
    db.seed.member({ gymId: otherGym.id, userId: owner.id, role: 'OWNER', status: 'ACTIVE' });

    expect(await failure(service.details(owner.id, gym.id, 'not-a-uuid'))).toEqual({ status: 404, code: 'IMPORT_NOT_FOUND' });
    expect(await failure(service.details(owner.id, gym.id, randomUUID()))).toEqual({ status: 404, code: 'IMPORT_NOT_FOUND' });
    expect(await failure(service.details(owner.id, otherGym.id, done.importId))).toEqual({ status: 404, code: 'IMPORT_NOT_FOUND' });
    expect(await failure(service.history(owner.id, gym.id, { limit: 20, cursor: randomUUID() }))).toEqual({
      status: 400,
      code: 'VALIDATION_FAILED',
    });
  });
});
