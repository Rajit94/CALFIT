import type { HttpException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { readImportFile, sanitizeFileName } from './import-file.js';
import type { UploadedCsv } from './import-file.js';
import { MAX_DATA_ROWS, MAX_FILE_BYTES } from './member-imports.constants.js';

const HEADER = 'name,phone,plan,startDate,dueDate';

function upload(content: string | Buffer, over: Partial<UploadedCsv> = {}): UploadedCsv {
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  return { originalname: 'members.csv', mimetype: 'text/csv', size: buffer.length, buffer, ...over };
}

function refusal(run: () => unknown): { status: number; code?: string; message?: string } {
  try {
    run();
  } catch (error) {
    const e = error as HttpException;
    const body = e.getResponse() as { code?: string; message?: string };
    return { status: e.getStatus(), code: body.code, message: body.message };
  }
  throw new Error('Expected the file to be refused');
}

describe('readImportFile: the upload itself', () => {
  it('needs a file', () => {
    expect(refusal(() => readImportFile(undefined))).toMatchObject({ status: 400, code: 'IMPORT_FILE_REQUIRED' });
  });

  it('accepts exactly 1 MB and refuses one byte more', () => {
    const fill = (size: number) => {
      const start = `${HEADER}\nAsha,9876543210,`;
      return start + 'x'.repeat(size - Buffer.byteLength(start));
    };
    expect(readImportFile(upload(fill(MAX_FILE_BYTES))).rows).toHaveLength(1);
    expect(refusal(() => readImportFile(upload(fill(MAX_FILE_BYTES + 1))))).toMatchObject({
      status: 413,
      code: 'IMPORT_FILE_TOO_LARGE',
    });
  });

  it('accepts .csv files sent as text/csv, application/vnd.ms-excel or text/plain', () => {
    for (const mimetype of ['text/csv', 'text/csv; charset=utf-8', 'application/vnd.ms-excel', 'text/plain', 'TEXT/CSV']) {
      expect(readImportFile(upload(`${HEADER}\nAsha,9876543210`, { mimetype })).rows).toHaveLength(1);
    }
    expect(readImportFile(upload(`${HEADER}\nAsha,9876543210`, { originalname: 'MEMBERS.CSV' })).fileName).toBe('MEMBERS.CSV');
  });

  it('refuses other types, Excel workbooks and binary content', () => {
    const csv = `${HEADER}\nAsha,9876543210`;
    const cases: UploadedCsv[] = [
      upload(csv, { originalname: 'members.xlsx' }),
      upload(csv, { originalname: 'members.txt' }),
      upload(csv, { mimetype: 'application/json' }),
      upload(Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(csv)])), // a renamed .xlsx
      upload(Buffer.concat([Buffer.from(csv), Buffer.from([0x00])])),
    ];
    for (const file of cases) {
      expect(refusal(() => readImportFile(file))).toMatchObject({ status: 415, code: 'IMPORT_FILE_TYPE' });
    }
  });

  it('refuses text that is not UTF-8, and removes a UTF-8 byte order mark', () => {
    const latin1 = Buffer.concat([Buffer.from(`${HEADER}\nJos`), Buffer.from([0xe9]), Buffer.from(',9876543210')]);
    expect(refusal(() => readImportFile(upload(latin1)))).toMatchObject({ status: 400, code: 'IMPORT_FILE_ENCODING' });
    const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`${HEADER}\nAsha,9876543210`)]);
    expect(readImportFile(upload(withBom)).rows[0]!.values.name).toBe('Asha');
  });

  it('refuses a file whose quotes do not close, naming the row', () => {
    expect(refusal(() => readImportFile(upload(`${HEADER}\nAsha,9876543210\n"Ravi,9876543211`)))).toMatchObject({
      status: 400,
      code: 'IMPORT_FILE_MALFORMED',
      message: 'The file could not be read: check the quotation marks in row 3.',
    });
  });
});

describe('readImportFile: header and rows', () => {
  it('matches header names ignoring case and order; plan, startDate and dueDate may be left out', () => {
    const file = readImportFile(upload(' PHONE ,Name,DueDate\r\n9876543210,Asha,2026-11-10\r\n'));
    expect(file.rows).toEqual([
      { row: 2, values: { phone: '9876543210', name: 'Asha', dueDate: '2026-11-10' }, extraValues: false },
    ]);
  });

  it('refuses a missing required, unknown, repeated or empty column without repeating the header text', () => {
    for (const header of ['name,plan', 'name,phone,secretcolumnxyz', 'name,phone,Name', 'name,phone,', '', ',,,']) {
      const result = refusal(() => readImportFile(upload(`${header}\nAsha,9876543210`)));
      expect([header, result.status, result.code]).toEqual([header, 400, 'IMPORT_HEADER_INVALID']);
      expect(result.message).not.toContain('secretcolumnxyz');
    }
  });

  it('refuses a header row with no member rows under it', () => {
    expect(refusal(() => readImportFile(upload(`${HEADER}\n\n,,,,\n`)))).toMatchObject({ code: 'IMPORT_FILE_EMPTY' });
  });

  it('skips blank lines without changing the row numbers of the others', () => {
    const file = readImportFile(upload(`${HEADER}\nAsha,9876543210\n\n , ,,,\nRavi,9876543211\n`));
    expect(file.rows.map((r) => r.row)).toEqual([2, 5]);
  });

  it('numbers rows like a spreadsheet even when a quoted field spans lines', () => {
    const file = readImportFile(upload(`${HEADER}\n"Asha\nRao",9876543210\nRavi,9876543211`));
    expect(file.rows.map((r) => r.row)).toEqual([2, 3]);
  });

  it('flags extra values and treats missing trailing values as empty', () => {
    const file = readImportFile(upload(`${HEADER}\nAsha,9876543210,Monthly,2026-11-04,2026-11-04,extra\nRavi,9876543211`));
    expect(file.rows[0]!.extraValues).toBe(true);
    expect(file.rows[1]).toEqual({
      row: 3,
      values: { name: 'Ravi', phone: '9876543211', plan: '', startDate: '', dueDate: '' },
      extraValues: false,
    });
  });

  it('accepts 1,000 member rows (blank lines not counted) and refuses 1,001', () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `Member ${i},98765${String(i).padStart(5, '0')}`);
    const ok = readImportFile(upload([HEADER, ...lines(MAX_DATA_ROWS), '', ''].join('\n')));
    expect(ok.rows).toHaveLength(MAX_DATA_ROWS);
    expect(refusal(() => readImportFile(upload([HEADER, ...lines(MAX_DATA_ROWS + 1)].join('\n'))))).toMatchObject({
      status: 400,
      code: 'IMPORT_TOO_MANY_ROWS',
    });
  });
});

describe('sanitizeFileName', () => {
  it('keeps the last path segment, drops control characters and cuts at 100 characters', () => {
    expect(sanitizeFileName('C:\\Users\\Asha\\members.csv')).toBe('members.csv');
    expect(sanitizeFileName('../../etc/members.csv')).toBe('members.csv');
    expect(sanitizeFileName('mem\u0000bers\n.csv')).toBe('members.csv');
    expect(sanitizeFileName(`${'a'.repeat(150)}.csv`)).toHaveLength(100);
    expect(sanitizeFileName('  ')).toBe('import.csv');
  });
});
