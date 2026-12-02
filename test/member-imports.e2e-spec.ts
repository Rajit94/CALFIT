import { randomBytes, randomInt } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { addDays } from '../src/common/date-only.js';
import { istDateString } from '../src/common/profile/age.js';
import type { FeesService } from '../src/fees/fees.service.js';
import { conflict } from '../src/gyms/gym-errors.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import { ALLOWED_TEST_DATABASES } from './support/e2e-env.js';

// The database guard already ran (see test/support/e2e-setup.ts) before this file was loaded.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let app: INestApplication;
let prisma: PrismaService;
let fees: FeesService;
let baseUrl = '';

const tag = randomBytes(3).toString('hex');
const phones: string[] = [];
const uname = (label: string) => `e2e${tag}${label}`;
const today = istDateString();
const day = (n: number) => addDays(today, n);
const HEADER = 'name,phone,plan,startDate,dueDate';
const UNKNOWN_ID = '33333333-3333-4333-8333-333333333333';

beforeAll(async () => {
  const { AppModule } = await import('../src/app.module.js');
  const { PrismaService: PrismaServiceClass } = await import('../src/prisma/prisma.service.js');
  const { FeesService: FeesServiceClass } = await import('../src/fees/fees.service.js');
  const { createRequestLogger } = await import('../src/common/logging/request-logger.js');

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication({ logger: false });
  app.setGlobalPrefix('api/v1');
  app.use(createRequestLogger({ log: () => undefined, warn: () => undefined, error: () => undefined }));
  await app.init();
  prisma = app.get(PrismaServiceClass);
  fees = app.get(FeesServiceClass);

  const rows = await prisma.$queryRaw<Array<{ db: string }>>`SELECT current_database() AS db`;
  const connected = rows[0]?.db ?? '(unknown)';
  if (!ALLOWED_TEST_DATABASES.includes(connected)) {
    await app.close();
    throw new Error(`Refusing to run: connected to "${connected}", which is not a test database.`);
  }
  await app.listen(0, '127.0.0.1');
  baseUrl = await app.getUrl();
}, 60_000);

afterAll(async () => {
  try {
    if (prisma) {
      const users = await prisma.user.findMany({ where: { phone: { in: phones } }, select: { id: true } });
      const ids = users.map((u) => u.id);
      // Gym deletion removes memberships, plans, fees and member_imports through the cascades.
      await prisma.gym.deleteMany({ where: { createdById: { in: ids } } });
      await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
      await prisma.otpRequest.deleteMany({ where: { phone: { in: phones } } });
      await prisma.user.deleteMany({ where: { id: { in: ids } } });
    }
  } finally {
    await app?.close();
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------- helpers

function newPhone(): string {
  const phone = `+919${String(randomInt(0, 1_000_000_000)).padStart(9, '0')}`;
  phones.push(phone);
  return phone;
}
const local = (phone: string) => phone.slice(3); // +919876543210 -> 9876543210

async function parse(res: Response) {
  const text = await res.text();
  let json: Json = {};
  try {
    json = text ? (JSON.parse(text) as Json) : {};
  } catch {
    /* not JSON */
  }
  return { status: res.status, json, text, headers: res.headers };
}

async function api(method: string, path: string, opts: { body?: unknown; token?: string } = {}) {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  return parse(
    await fetch(`${baseUrl}/api/v1${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
  );
}

interface UploadOptions {
  fileName?: string;
  type?: string;
  field?: string;
}
async function upload(path: string, token: string, content: string | Buffer, opts: UploadOptions = {}) {
  const form = new FormData();
  const blob = new Blob([typeof content === 'string' ? content : new Uint8Array(content)], { type: opts.type ?? 'text/csv' });
  form.append(opts.field ?? 'file', blob, opts.fileName ?? 'members.csv');
  return parse(
    await fetch(`${baseUrl}/api/v1${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form }),
  );
}

async function signIn(phone = newPhone()): Promise<{ phone: string; token: string }> {
  expect((await api('POST', '/auth/otp/request', { body: { phone } })).status).toBe(200);
  const res = await api('POST', '/auth/otp/verify', { body: { phone, code: '123456', acceptedTerms: true } });
  expect(res.status).toBe(200);
  return { phone, token: res.json.accessToken as string };
}

function dobFor(ageYears: number): string {
  const d = new Date(`${today}T00:00:00.000Z`);
  d.setUTCFullYear(d.getUTCFullYear() - ageYears);
  d.setUTCDate(d.getUTCDate() - 30);
  return d.toISOString().slice(0, 10);
}

interface Person {
  phone: string;
  token: string;
  id: string;
}

async function adult(label: string): Promise<Person> {
  const session = await signIn();
  const res = await api('PUT', '/users/me/profile', {
    token: session.token,
    body: { name: `User ${label}`, username: uname(label), dateOfBirth: dobFor(30) },
  });
  expect(res.status).toBe(200);
  const id = (await prisma.user.findUniqueOrThrow({ where: { phone: session.phone } })).id;
  return { ...session, id };
}

async function createGym(token: string): Promise<Json> {
  const res = await api('POST', '/gyms', {
    token,
    body: { name: `Import Gym ${tag}`, city: 'Jabalpur', latitude: 23.1815, longitude: 79.9864 },
  });
  expect(res.status).toBe(201);
  return res.json;
}

async function createPlan(owner: Person, gymId: string, over: Json = {}): Promise<Json> {
  const res = await api('POST', `/gyms/${gymId}/plans`, {
    token: owner.token,
    body: { name: 'Monthly', durationDays: 30, price: 500, ...over },
  });
  expect(res.status).toBe(201);
  return res.json;
}

// Joins with the gym code; the request stays PENDING until the owner approves it.
async function requestToJoin(gym: Json, person: Person): Promise<string> {
  const joined = await api('POST', '/gyms/join', { token: person.token, body: { code: gym.code, whatsappConsent: false } });
  expect(joined.status).toBe(200);
  return (await prisma.gymMember.findFirstOrThrow({ where: { gymId: gym.id, userId: person.id, role: 'MEMBER' } })).id;
}

async function activate(owner: Person, gym: Json, person: Person): Promise<string> {
  const rowId = await requestToJoin(gym, person);
  const approved = await api('POST', `/gyms/${gym.id}/join-requests/${rowId}/approve`, { token: owner.token });
  expect(approved.status).toBe(200);
  return rowId;
}

const csv = (...lines: string[]) => [HEADER, ...lines].join('\r\n') + '\r\n';
const preview = (token: string, gymId: string, content: string | Buffer, opts?: UploadOptions) =>
  upload(`/gyms/${gymId}/member-imports/preview`, token, content, opts);
const runImport = (token: string, gymId: string, content: string | Buffer, opts?: UploadOptions) =>
  upload(`/gyms/${gymId}/member-imports`, token, content, opts);
const outcomes = (res: { json: Json }) => (res.json.rows as Json[]).map((r) => [r.row, r.outcome, r.errors?.[0]?.code ?? null]);
const invitedRows = (gymId: string, phone: string) =>
  prisma.gymMember.findMany({ where: { gymId, role: 'MEMBER', invitedPhone: phone } });

// Everything the import could write for one gym, in a comparable form.
async function footprint(gymId: string): Promise<string> {
  const [members, memberFees, imports, audits] = await Promise.all([
    prisma.gymMember.findMany({ where: { gymId }, select: { id: true, status: true, updatedAt: true }, orderBy: { id: 'asc' } }),
    prisma.memberFee.findMany({ where: { gymId }, select: { id: true, updatedAt: true }, orderBy: { id: 'asc' } }),
    prisma.memberImport.count({ where: { gymId } }),
    prisma.auditLog.count({ where: { gymId } }),
  ]);
  return JSON.stringify({ members, memberFees, imports, audits });
}

// ------------------------------------------------------------------ tests

describe('every member import route needs a token', () => {
  it('answers 401 TOKEN_MISSING without one', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const routes: Array<[string, string]> = [
      ['GET', `/gyms/${id}/member-imports/template`],
      ['POST', `/gyms/${id}/member-imports/preview`],
      ['POST', `/gyms/${id}/member-imports`],
      ['GET', `/gyms/${id}/member-imports`],
      ['GET', `/gyms/${id}/member-imports/${id}`],
    ];
    for (const [method, path] of routes) {
      const res = await api(method, path, { body: method === 'GET' ? undefined : {} });
      expect([method, path, res.status, res.json.code]).toEqual([method, path, 401, 'TOKEN_MISSING']);
    }
  });
});

describe('access', () => {
  let owner: Person;
  let member: Person;
  let stranger: Person;
  let gym: Json;

  beforeAll(async () => {
    owner = await adult('ao');
    member = await adult('am');
    stranger = await adult('as');
    gym = await createGym(owner.token);
    await activate(owner, gym, member);
  });

  it('is for the owner only: 403 for members and 404 for strangers on all five endpoints', async () => {
    const file = csv(`Asha,${local(newPhone())}`);
    const calls = (token: string) => [
      api('GET', `/gyms/${gym.id}/member-imports/template`, { token }),
      preview(token, gym.id, file),
      runImport(token, gym.id, file),
      api('GET', `/gyms/${gym.id}/member-imports`, { token }),
      api('GET', `/gyms/${gym.id}/member-imports/${UNKNOWN_ID}`, { token }),
    ];
    for (const res of await Promise.all(calls(member.token))) expect([res.status, res.json.code]).toEqual([403, 'GYM_FORBIDDEN']);
    for (const res of await Promise.all(calls(stranger.token))) expect([res.status, res.json.code]).toEqual([404, 'GYM_NOT_FOUND']);
    expect(await prisma.memberImport.count({ where: { gymId: gym.id } })).toBe(0);
  });

  it('allows template, preview and history in a read-only gym, and blocks the import', async () => {
    await prisma.gymSubscription.update({ where: { gymId: gym.id }, data: { status: 'READ_ONLY' } });
    try {
      const before = await footprint(gym.id);
      const file = csv(`Asha,${local(newPhone())}`);
      expect((await api('GET', `/gyms/${gym.id}/member-imports/template`, { token: owner.token })).status).toBe(200);
      expect((await preview(owner.token, gym.id, file)).json.counts).toEqual({ valid: 1, invalid: 0, duplicate: 0 });
      expect((await api('GET', `/gyms/${gym.id}/member-imports`, { token: owner.token })).status).toBe(200);
      const blocked = await runImport(owner.token, gym.id, file);
      expect([blocked.status, blocked.json.code]).toEqual([403, 'GYM_READ_ONLY']);
      expect(await footprint(gym.id)).toBe(before);
    } finally {
      await prisma.gymSubscription.update({ where: { gymId: gym.id }, data: { status: 'TRIAL' } });
    }
  });

  it('allows template, preview and history in a suspended gym, and blocks the import', async () => {
    await prisma.gym.update({ where: { id: gym.id }, data: { status: 'SUSPENDED' } });
    try {
      const before = await footprint(gym.id);
      const file = csv(`Asha,${local(newPhone())}`);
      expect((await api('GET', `/gyms/${gym.id}/member-imports/template`, { token: owner.token })).status).toBe(200);
      expect((await preview(owner.token, gym.id, file)).status).toBe(200);
      expect((await api('GET', `/gyms/${gym.id}/member-imports`, { token: owner.token })).status).toBe(200);
      const blocked = await runImport(owner.token, gym.id, file);
      expect([blocked.status, blocked.json.code]).toEqual([403, 'GYM_SUSPENDED']);
      expect(await footprint(gym.id)).toBe(before);
    } finally {
      await prisma.gym.update({ where: { id: gym.id }, data: { status: 'ACTIVE' } });
    }
  });
});

describe('template', () => {
  it('is a header-only CSV download with a UTF-8 byte order mark', async () => {
    const owner = await adult('to');
    const gym = await createGym(owner.token);
    // Read the raw bytes: Response.text() would silently drop the byte order mark.
    const res = await fetch(`${baseUrl}/api/v1/gyms/${gym.id}/member-imports/template`, {
      headers: { authorization: `Bearer ${owner.token}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/csv/);
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="calfit-member-import-template.csv"');
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.equals(Buffer.from('\uFEFFname,phone,plan,startDate,dueDate\r\n', 'utf8'))).toBe(true);
  });
});

describe('file checks', () => {
  let owner: Person;
  let gym: Json;

  beforeAll(async () => {
    owner = await adult('fo');
    gym = await createGym(owner.token);
  });

  const code = async (res: Promise<{ status: number; json: Json }>) => {
    const r = await res;
    return [r.status, r.json.code];
  };

  it('needs exactly one file in the "file" field', async () => {
    const json = await api('POST', `/gyms/${gym.id}/member-imports/preview`, { token: owner.token, body: {} });
    expect([json.status, json.json.code]).toEqual([400, 'IMPORT_FILE_REQUIRED']);
    expect(await code(preview(owner.token, gym.id, csv('Asha,9876543210'), { field: 'upload' }))).toEqual([400, 'IMPORT_FILE_REQUIRED']);
  });

  it('accepts exactly 1 MB and refuses one byte more with 413', async () => {
    const fill = (size: number) => {
      const start = `${HEADER}\r\nAsha,${local(newPhone())},`;
      return start + 'x'.repeat(size - Buffer.byteLength(start));
    };
    const ok = await preview(owner.token, gym.id, fill(1_048_576));
    expect([ok.status, ok.json.totalRows]).toEqual([200, 1]);
    expect(await code(preview(owner.token, gym.id, fill(1_048_577)))).toEqual([413, 'IMPORT_FILE_TOO_LARGE']);
    expect(await code(runImport(owner.token, gym.id, fill(1_048_577)))).toEqual([413, 'IMPORT_FILE_TOO_LARGE']);
  });

  it('refuses other file types, Excel workbooks and text that is not UTF-8', async () => {
    const file = csv('Asha,9876543210');
    expect(await code(preview(owner.token, gym.id, file, { fileName: 'members.xlsx' }))).toEqual([415, 'IMPORT_FILE_TYPE']);
    expect(await code(preview(owner.token, gym.id, file, { type: 'application/pdf' }))).toEqual([415, 'IMPORT_FILE_TYPE']);
    const xlsx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(file)]);
    expect(await code(preview(owner.token, gym.id, xlsx))).toEqual([415, 'IMPORT_FILE_TYPE']);
    const latin1 = Buffer.concat([Buffer.from(`${HEADER}\r\nJos`), Buffer.from([0xe9]), Buffer.from(',9876543210\r\n')]);
    expect(await code(preview(owner.token, gym.id, latin1))).toEqual([400, 'IMPORT_FILE_ENCODING']);
    expect(await code(preview(owner.token, gym.id, file, { type: 'application/vnd.ms-excel' }))).toEqual([200, undefined]);
  });

  it('refuses bad headers, unclosed quotes and files without rows', async () => {
    expect(await code(preview(owner.token, gym.id, 'name,mobile\r\nAsha,9876543210\r\n'))).toEqual([400, 'IMPORT_HEADER_INVALID']);
    expect(await code(preview(owner.token, gym.id, csv('"Asha,9876543210')))).toEqual([400, 'IMPORT_FILE_MALFORMED']);
    expect(await code(preview(owner.token, gym.id, csv('', ',,,,')))).toEqual([400, 'IMPORT_FILE_EMPTY']);
  });

  it('accepts 1,000 member rows and refuses 1,001', async () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `Member ${i},6${String(i).padStart(9, '0')}`);
    const ok = await preview(owner.token, gym.id, csv(...lines(1000)));
    expect([ok.status, ok.json.totalRows, ok.json.counts.valid]).toEqual([200, 1000, 1000]);
    expect(await code(preview(owner.token, gym.id, csv(...lines(1001))))).toEqual([400, 'IMPORT_TOO_MANY_ROWS']);
    expect(await prisma.memberImport.count({ where: { gymId: gym.id } })).toBe(0);
  }, 120_000);
});

describe('preview', () => {
  it('classifies every row, hides names and numbers, and writes nothing', async () => {
    const owner = await adult('po');
    const gym = await createGym(owner.token);
    await createPlan(owner, gym.id);
    const [a, b, c] = [newPhone(), newPhone(), newPhone()];
    const added = await api('POST', `/gyms/${gym.id}/members`, { token: owner.token, body: { name: 'Already Here', phone: c } });
    expect(added.status).toBe(201);
    const before = await footprint(gym.id);

    const res = await preview(
      owner.token,
      gym.id,
      csv(
        `Asha Rao,${local(a)},monthly,${today}`,
        `Ravi Kumar,0${local(b)}`,
        `Asha Again,+91 ${local(a)}`,
        `Already,${local(c)}`,
        'Nobody,12345',
      ),
      { fileName: 'exports/october.csv' }, // only the last path segment is kept
    );

    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ fileName: 'october.csv', totalRows: 5, counts: { valid: 2, invalid: 2, duplicate: 1 } });
    expect(outcomes(res)).toEqual([
      [2, 'VALID', null],
      [3, 'VALID', null],
      [4, 'DUPLICATE', 'DUPLICATE_IN_FILE'],
      [5, 'INVALID', 'MEMBER_EXISTS'],
      [6, 'INVALID', 'INVALID_PHONE'],
    ]);
    expect(res.json.rows[2].duplicateOf).toBe(2);
    for (const secret of [local(a), local(b), local(c), 'Asha', 'Ravi', '12345']) expect(res.text).not.toContain(secret);
    expect(await footprint(gym.id)).toBe(before);
  });
});

describe('import', () => {
  let owner: Person;
  let gym: Json;
  let plan: Json;

  beforeAll(async () => {
    owner = await adult('io');
    gym = await createGym(owner.token);
    plan = await createPlan(owner, gym.id);
    await createPlan(owner, gym.id, { name: 'Yearly', durationDays: 365, price: 5000 });
    const retired = await createPlan(owner, gym.id, { name: 'Retired', durationDays: 30, price: 300 });
    const off = await api('PATCH', `/gyms/${gym.id}/plans/${retired.planId}`, { token: owner.token, body: { isActive: false } });
    expect(off.status).toBe(200);
  });

  it('creates INVITED members without WhatsApp consent, first fees at the plan price, history and audit entries', async () => {
    const [a, b] = [newPhone(), newPhone()];
    const res = await runImport(owner.token, gym.id, csv(`Asha Rao,${local(a)},Monthly,${today},${day(5)}`, `Ravi,(${local(b).slice(0, 5)}) ${local(b).slice(5)}`));

    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ status: 'COMPLETED', totalRows: 2, counts: { created: 2, skipped: 0, failed: 0 } });
    const [asha] = await invitedRows(gym.id, a);
    const [ravi] = await invitedRows(gym.id, b);
    expect(asha).toMatchObject({ status: 'INVITED', userId: null, invitedName: 'Asha Rao', whatsappConsent: false });
    expect(ravi).toMatchObject({ status: 'INVITED', whatsappConsent: false });
    expect(res.json.rows).toEqual([
      { row: 2, outcome: 'IMPORTED', memberId: asha!.id, feeId: expect.any(String) },
      { row: 3, outcome: 'IMPORTED', memberId: ravi!.id, feeId: null },
    ]);

    const fee = await prisma.memberFee.findUniqueOrThrow({ where: { id: res.json.rows[0].feeId } });
    expect([Number(fee.amount), fee.status, fee.planId, fee.gymMemberId]).toEqual([500, 'PENDING', plan.planId, asha!.id]);
    expect(fee.periodStart.toISOString().slice(0, 10)).toBe(today);
    expect(fee.dueDate.toISOString().slice(0, 10)).toBe(day(5));
    expect(await prisma.memberFee.count({ where: { gymMemberId: ravi!.id } })).toBe(0);

    const record = await prisma.memberImport.findUniqueOrThrow({ where: { id: res.json.importId } });
    expect(record).toMatchObject({ status: 'COMPLETED', totalRows: 2, importedRows: 2, failedRows: 0, uploadedById: owner.id });
    expect(record.errors).toEqual(res.json.rows);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: res.json.importId, action: 'member_import.completed' } });
    expect(audit.metadata).toEqual({ status: 'COMPLETED', totalRows: 2, created: 2, skipped: 0, failed: 0 });
    expect(await prisma.auditLog.count({ where: { gymId: gym.id, action: 'gym_member.added', entityId: { in: [asha!.id, ravi!.id] } } })).toBe(2);
    expect(await prisma.auditLog.count({ where: { action: 'fee.assigned', entityId: fee.id } })).toBe(1);
  });

  it('imports valid rows and skips invalid and duplicate ones', async () => {
    const [a, b] = [newPhone(), newPhone()];
    const res = await runImport(
      owner.token,
      gym.id,
      csv(
        `First,${local(a)}`,
        `Wrong Plan,${local(b)},Gold,${today}`,
        `Inactive Plan,${local(b)},retired,${today}`,
        `No Start,${local(b)},Monthly`,
        `Date Without Plan,${local(b)},,${today}`,
        `Copy,0${local(a)}`,
        `Second,${local(b)}`,
      ),
    );
    expect(res.status).toBe(201);
    expect(outcomes(res)).toEqual([
      [2, 'IMPORTED', null],
      [3, 'INVALID', 'PLAN_NOT_FOUND'],
      [4, 'INVALID', 'PLAN_INACTIVE'],
      [5, 'INVALID', 'START_DATE_REQUIRED'],
      [6, 'INVALID', 'PLAN_REQUIRED'],
      [7, 'DUPLICATE', 'DUPLICATE_IN_FILE'],
      [8, 'IMPORTED', null], // invalid earlier rows with the same number never claimed it
    ]);
    expect(res.json.counts).toEqual({ created: 2, skipped: 5, failed: 0 });
    expect(await invitedRows(gym.id, a)).toHaveLength(1);
    expect(await invitedRows(gym.id, b)).toHaveLength(1);
  });

  it('applies the fee date rules: at most 90 days back, and the due-date window', async () => {
    const res = await runImport(
      owner.token,
      gym.id,
      csv(
        `Ninety,${local(newPhone())},Monthly,${day(-90)}`,
        `Ninety One,${local(newPhone())},Monthly,${day(-91)}`,
        `Half Year,${local(newPhone())},Yearly,${day(-182)}`,
        `Early Due,${local(newPhone())},Monthly,${today},${day(-31)}`,
        `Late Due,${local(newPhone())},Monthly,${today},${day(30)}`,
        `Bad Date,${local(newPhone())},Monthly,12/31/2026`,
      ),
    );
    expect(outcomes(res)).toEqual([
      [2, 'IMPORTED', null],
      [3, 'INVALID', 'START_DATE_OUT_OF_RANGE'],
      [4, 'INVALID', 'START_DATE_OUT_OF_RANGE'],
      [5, 'INVALID', 'DUE_DATE_OUT_OF_RANGE'],
      [6, 'INVALID', 'DUE_DATE_OUT_OF_RANGE'],
      [7, 'INVALID', 'INVALID_DATE'],
    ]);
  });

  it('refuses ACTIVE, INVITED and PENDING people by either lookup path, without approving anyone', async () => {
    const active = await adult('ia');
    await activate(owner, gym, active);
    const pending = await adult('ip');
    const pendingRow = await requestToJoin(gym, pending);
    const invited = newPhone();
    expect((await api('POST', `/gyms/${gym.id}/members`, { token: owner.token, body: { name: 'Invited', phone: invited } })).status).toBe(201);

    const res = await runImport(owner.token, gym.id, csv(`Active,${local(active.phone)}`, `Pending,${local(pending.phone)}`, `Invited,${local(invited)}`));

    expect(outcomes(res)).toEqual([
      [2, 'INVALID', 'MEMBER_EXISTS'],
      [3, 'INVALID', 'MEMBER_EXISTS'],
      [4, 'INVALID', 'MEMBER_EXISTS'],
    ]);
    expect(new Set((res.json.rows as Json[]).map((r) => r.errors[0].message)).size).toBe(1); // same answer for every path
    expect((await prisma.gymMember.findUniqueOrThrow({ where: { id: pendingRow } })).status).toBe('PENDING');
  });

  it('reuses a removed member row with its fee history, and refuses a new cycle that overlaps an old one', async () => {
    const phone = newPhone();
    const other = newPhone();
    const added = await api('POST', `/gyms/${gym.id}/members`, { token: owner.token, body: { name: 'Comeback', phone } });
    const addedOther = await api('POST', `/gyms/${gym.id}/members`, { token: owner.token, body: { name: 'Overlap', phone: other } });
    for (const m of [added, addedOther]) {
      const fee = await api('POST', `/gyms/${gym.id}/members/${m.json.memberId}/fees`, {
        token: owner.token,
        body: { planId: plan.planId, startDate: day(-60) },
      });
      expect(fee.status).toBe(201);
      expect((await api('DELETE', `/gyms/${gym.id}/members/${m.json.memberId}`, { token: owner.token })).status).toBe(204);
    }

    const res = await runImport(owner.token, gym.id, csv(`Comeback Again,${local(phone)},Monthly,${today}`, `Overlap,${local(other)},Monthly,${day(-45)}`));

    expect(outcomes(res)).toEqual([
      [2, 'IMPORTED', null],
      [3, 'INVALID', 'FEE_PERIOD_OVERLAP'],
    ]);
    expect(res.json.rows[0].memberId).toBe(added.json.memberId);
    const row = await prisma.gymMember.findUniqueOrThrow({ where: { id: added.json.memberId } });
    expect(row).toMatchObject({ status: 'INVITED', invitedName: 'Comeback Again', removedAt: null, whatsappConsent: false });
    expect(await prisma.memberFee.count({ where: { gymMemberId: added.json.memberId } })).toBe(2);
    expect((await prisma.gymMember.findUniqueOrThrow({ where: { id: addedOther.json.memberId } })).status).toBe('REMOVED');
  });

  it('checks the file again: a preview result is never trusted', async () => {
    const phone = newPhone();
    const file = csv(`Late Comer,${local(phone)}`);
    expect((await preview(owner.token, gym.id, file)).json.counts.valid).toBe(1);
    expect((await api('POST', `/gyms/${gym.id}/members`, { token: owner.token, body: { name: 'Manual', phone } })).status).toBe(201);
    const res = await runImport(owner.token, gym.id, file);
    expect(outcomes(res)).toEqual([[2, 'INVALID', 'MEMBER_EXISTS']]);
  });

  it('is safe to run twice with the same file', async () => {
    const file = csv(`Twice,${local(newPhone())},Monthly,${today}`);
    expect((await runImport(owner.token, gym.id, file)).json.counts).toEqual({ created: 1, skipped: 0, failed: 0 });
    const again = await runImport(owner.token, gym.id, file);
    expect(again.json.counts).toEqual({ created: 0, skipped: 1, failed: 0 });
    expect(outcomes(again)).toEqual([[2, 'INVALID', 'MEMBER_EXISTS']]);
  });

  it('rolls back a row whose fee fails while writing, keeping the rows before and after', async () => {
    const [a, b, c] = [newPhone(), newPhone(), newPhone()];
    const original = fees.assignWithin.bind(fees);
    let call = 0;
    vi.spyOn(fees, 'assignWithin').mockImplementation(async (tx, input) => {
      call += 1;
      if (call === 2) throw conflict('FEE_PERIOD_OVERLAP', 'This member already has a fee that covers some of these days.');
      return original(tx, input);
    });

    const res = await runImport(
      owner.token,
      gym.id,
      csv(`Row Two,${local(a)},Monthly,${today}`, `Row Three,${local(b)},Monthly,${today}`, `Row Four,${local(c)},Monthly,${today}`),
    );

    expect(res.status).toBe(201);
    expect(outcomes(res)).toEqual([
      [2, 'IMPORTED', null],
      [3, 'FAILED', 'FEE_PERIOD_OVERLAP'],
      [4, 'IMPORTED', null],
    ]);
    expect(res.json.counts).toEqual({ created: 2, skipped: 0, failed: 1 });
    expect(await invitedRows(gym.id, b)).toHaveLength(0); // the membership was rolled back with the fee
    expect(await invitedRows(gym.id, a)).toHaveLength(1);
    expect(await invitedRows(gym.id, c)).toHaveLength(1);
  });

  it('does not retry a duplicate when the row that claimed the number fails while writing', async () => {
    const phone = newPhone();
    vi.spyOn(fees, 'assignWithin').mockRejectedValueOnce(conflict('FEE_PERIOD_OVERLAP', 'x'));
    const res = await runImport(owner.token, gym.id, csv(`Claims,${local(phone)},Monthly,${today}`, `Later,${local(phone)}`));
    expect(outcomes(res)).toEqual([
      [2, 'FAILED', 'FEE_PERIOD_OVERLAP'],
      [3, 'DUPLICATE', 'DUPLICATE_IN_FILE'],
    ]);
    expect(await invitedRows(gym.id, phone)).toHaveLength(0);
  });

  it('stops on an unexpected error, keeps the earlier rows and records the failure without personal data', async () => {
    const [a, b, c] = [newPhone(), newPhone(), newPhone()];
    const original = fees.assignWithin.bind(fees);
    let call = 0;
    vi.spyOn(fees, 'assignWithin').mockImplementation(async (tx, input) => {
      call += 1;
      if (call === 2) throw new Error(`simulated outage ${b}`);
      return original(tx, input);
    });

    const res = await runImport(
      owner.token,
      gym.id,
      csv(`Kept,${local(a)},Monthly,${today}`, `Broken,${local(b)},Monthly,${today}`, `Never,${local(c)}`, 'Bad,1'),
    );

    expect(res.status).toBe(500);
    expect(res.text).not.toContain(local(b));
    expect(await invitedRows(gym.id, a)).toHaveLength(1);
    expect(await invitedRows(gym.id, b)).toHaveLength(0);
    expect(await invitedRows(gym.id, c)).toHaveLength(0);

    const record = await prisma.memberImport.findFirstOrThrow({ where: { gymId: gym.id, status: 'FAILED' } });
    expect(record).toMatchObject({ totalRows: 4, importedRows: 1, failedRows: 3 });
    expect((record.errors as Json[]).map((r) => [r.row, r.outcome, r.errors?.[0]?.code ?? null])).toEqual([
      [2, 'IMPORTED', null],
      [3, 'FAILED', 'INTERNAL_ERROR'],
      [4, 'FAILED', 'NOT_PROCESSED'],
      [5, 'INVALID', 'INVALID_PHONE'],
    ]);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: record.id, action: 'member_import.failed' } });
    expect(audit.metadata).toEqual({
      status: 'FAILED', totalRows: 4, processedRows: 2, created: 1, skipped: 1, failed: 2, errorCode: 'INTERNAL_ERROR',
    });
    expect(await prisma.auditLog.count({ where: { entityId: record.id, action: 'member_import.completed' } })).toBe(0);
  });

  it('never stores names or phone numbers in import records or import audit entries', async () => {
    const imports = await prisma.memberImport.findMany({ where: { gymId: gym.id } });
    const audits = await prisma.auditLog.findMany({ where: { gymId: gym.id, entityType: 'member_import' } });
    expect(imports.length).toBeGreaterThan(5);
    const stored = JSON.stringify([imports.map((i) => i.errors), audits.map((a) => a.metadata)]);
    for (const phone of phones) expect(stored).not.toContain(local(phone));
    for (const name of ['Asha', 'Ravi', 'Comeback', 'Kept', 'Broken', 'Row Two']) expect(stored).not.toContain(name);
  });

  it('imports 1,000 rows in one request', async () => {
    const big = Array.from({ length: 1000 }, (_, i) => `Bulk ${i},${local(newPhone())}`);
    const started = Date.now();
    const res = await runImport(owner.token, gym.id, csv(...big));
    const seconds = (Date.now() - started) / 1000;
    expect([res.status, res.json.counts.created + res.json.counts.skipped]).toEqual([201, 1000]);
    console.info(`[member-imports e2e] 1,000-row import took ${seconds.toFixed(1)} s`);
  }, 300_000);
});

describe('history and details', () => {
  it('pages the history newest first and shows the rows of one import; other gyms and bad ids are 404', async () => {
    const owner = await adult('ho');
    const gym = await createGym(owner.token);
    const otherGym = await createGym(owner.token);
    const first = await runImport(owner.token, gym.id, csv(`One,${local(newPhone())}`));
    const second = await runImport(owner.token, gym.id, csv(`Two,${local(newPhone())}`, 'Bad,1'));

    const page1 = await api('GET', `/gyms/${gym.id}/member-imports?limit=1`, { token: owner.token });
    expect(page1.status).toBe(200);
    expect(page1.json.items).toEqual([
      {
        importId: second.json.importId, fileName: 'members.csv', status: 'COMPLETED', totalRows: 2, importedRows: 1,
        failedRows: 1, createdAt: expect.any(String), completedAt: expect.any(String),
      },
    ]);
    const page2 = await api('GET', `/gyms/${gym.id}/member-imports?limit=1&cursor=${page1.json.nextCursor}`, { token: owner.token });
    expect(page2.json.items.map((i: Json) => i.importId)).toEqual([first.json.importId]);
    expect(page2.json.nextCursor).toBeNull();

    const detail = await api('GET', `/gyms/${gym.id}/member-imports/${second.json.importId}`, { token: owner.token });
    expect(detail.json).toMatchObject({ importId: second.json.importId, uploadedById: owner.id, counts: { created: 1, skipped: 1, failed: 0 } });
    expect(detail.json.rows).toEqual(second.json.rows);

    const notFound = async (gymId: string, importId: string) => {
      const r = await api('GET', `/gyms/${gymId}/member-imports/${importId}`, { token: owner.token });
      return [r.status, r.json.code];
    };
    expect(await notFound(gym.id, UNKNOWN_ID)).toEqual([404, 'IMPORT_NOT_FOUND']);
    expect(await notFound(gym.id, 'not-a-uuid')).toEqual([404, 'IMPORT_NOT_FOUND']);
    expect(await notFound(otherGym.id, first.json.importId)).toEqual([404, 'IMPORT_NOT_FOUND']);

    for (const query of ['limit=0', 'limit=101', 'cursor=nope', `cursor=${UNKNOWN_ID}`]) {
      const r = await api('GET', `/gyms/${gym.id}/member-imports?${query}`, { token: owner.token });
      expect([query, r.status, r.json.code]).toEqual([query, 400, 'VALIDATION_FAILED']);
    }
  });
});
