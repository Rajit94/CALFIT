import { parseCsv } from './csv-parser.js';
import {
  importFileEmpty,
  importFileEncoding,
  importFileMalformed,
  importFileRequired,
  importFileTooLarge,
  importFileType,
  importHeaderInvalid,
  importTooManyRows,
} from './member-import-errors.js';
import {
  ALLOWED_MIME_TYPES,
  IMPORT_COLUMNS,
  MAX_DATA_ROWS,
  MAX_FILE_BYTES,
  MAX_FILE_NAME_LENGTH,
  REQUIRED_COLUMNS,
} from './member-imports.constants.js';
import type { ImportColumn } from './member-imports.constants.js';

// The parts of a multer file (memory storage) that the import uses. Declared here so no @types package is needed.
export interface UploadedCsv {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

export interface CsvDataRow {
  row: number; // spreadsheet row number: the header is row 1
  values: Partial<Record<ImportColumn, string>>; // raw text, untrimmed
  extraValues: boolean; // more fields than the header has columns
}

export interface ImportFile {
  fileName: string;
  rows: CsvDataRow[]; // non-blank data rows, in file order
}

const COLUMN_BY_KEY = new Map<string, ImportColumn>(IMPORT_COLUMNS.map((c) => [c.toLowerCase(), c] as const));
const ZIP_SIGNATURE = [0x50, 0x4b, 0x03, 0x04]; // "PK..": .xlsx and other Office files

function looksBinary(buffer: Buffer): boolean {
  if (buffer.includes(0)) return true;
  return ZIP_SIGNATURE.every((byte, i) => buffer[i] === byte);
}

function isCsvUpload(file: UploadedCsv): boolean {
  const mime = file.mimetype.split(';')[0]!.trim().toLowerCase();
  return (
    file.originalname.toLowerCase().endsWith('.csv') &&
    ALLOWED_MIME_TYPES.includes(mime) &&
    !looksBinary(file.buffer)
  );
}

// Keeps only the last path segment, removes control characters and cuts the name to 100 characters.
export function sanitizeFileName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  const clean = Array.from(base.replace(/[\u0000-\u001F\u007F]/g, '').trim())
    .slice(0, MAX_FILE_NAME_LENGTH)
    .join('')
    .trim();
  return clean === '' ? 'import.csv' : clean;
}

function readHeader(header: string[] | undefined): Array<ImportColumn> {
  if (!header || header.every((cell) => cell.trim() === '')) {
    throw importHeaderInvalid(`The first row must be the header row: ${IMPORT_COLUMNS.join(',')}.`);
  }
  const columns: ImportColumn[] = [];
  header.forEach((cell, index) => {
    const column = COLUMN_BY_KEY.get(cell.trim().toLowerCase());
    if (!column) {
      throw importHeaderInvalid(
        `Column ${index + 1} of the header row is not one of: ${IMPORT_COLUMNS.join(', ')}. Remove any extra or empty columns.`,
      );
    }
    if (columns.includes(column)) {
      throw importHeaderInvalid(`Column ${index + 1} of the header row repeats an earlier column.`);
    }
    columns.push(column);
  });
  if (!REQUIRED_COLUMNS.every((c) => columns.includes(c))) {
    throw importHeaderInvalid(`The header row must include the columns ${REQUIRED_COLUMNS.join(' and ')}.`);
  }
  return columns;
}

// Every file-level check, in order. Throws the matching IMPORT_* error; never writes anything.
export function readImportFile(file: UploadedCsv | undefined): ImportFile {
  if (!file || !Buffer.isBuffer(file.buffer)) throw importFileRequired();
  if (file.size > MAX_FILE_BYTES || file.buffer.length > MAX_FILE_BYTES) throw importFileTooLarge();
  if (!isCsvUpload(file)) throw importFileType();

  let text: string;
  try {
    // A UTF-8 byte order mark at the start is removed by the decoder.
    text = new TextDecoder('utf-8', { fatal: true }).decode(file.buffer);
  } catch {
    throw importFileEncoding();
  }

  const parsed = parseCsv(text);
  if (!parsed.ok) throw importFileMalformed(parsed.record);

  const [header, ...data] = parsed.records;
  const columns = readHeader(header);

  const rows: CsvDataRow[] = [];
  data.forEach((fields, index) => {
    if (fields.every((f) => f.trim() === '')) return; // blank lines are skipped and not counted
    const values: Partial<Record<ImportColumn, string>> = {};
    columns.forEach((column, i) => {
      values[column] = fields[i] ?? ''; // missing trailing fields count as empty
    });
    rows.push({ row: index + 2, values, extraValues: fields.length > columns.length });
  });

  if (rows.length > MAX_DATA_ROWS) throw importTooManyRows();
  if (rows.length === 0) throw importFileEmpty();
  return { fileName: sanitizeFileName(file.originalname), rows };
}
