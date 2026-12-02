// A small CSV reader (RFC 4180 style), written here so the import needs no extra package.
//  - Fields are separated by commas. A field in double quotes may contain commas, line breaks and "" (one quote).
//  - Records end at CRLF, LF or a lone CR. A line break at the very end of the file does not start a new record.
//  - A quote inside an unquoted field is kept as an ordinary character.
//  - After a closing quote, only a comma or a line break may follow.
// Every record is returned, including blank ones, so record numbers match spreadsheet row numbers.
// Text is returned exactly as written (no trimming); the byte order mark is the caller's job.

export type CsvParseResult =
  | { ok: true; records: string[][] }
  | { ok: false; record: number }; // 1-based number of the record that could not be read

export function parseCsv(text: string): CsvParseResult {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let inQuotes = false;
  let afterClosingQuote = false;
  let recordStarted = false;
  let i = 0;

  const endField = () => {
    record.push(field);
    field = '';
    afterClosingQuote = false;
  };
  const endRecord = () => {
    endField();
    records.push(record);
    record = [];
    recordStarted = false;
  };

  while (i < text.length) {
    const ch = text[i]!;

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        afterClosingQuote = true;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }

    if (ch === ',') {
      recordStarted = true;
      endField();
      i += 1;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      endRecord();
      i += ch === '\r' && text[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    if (afterClosingQuote) return { ok: false, record: records.length + 1 };

    recordStarted = true;
    if (ch === '"' && field === '') {
      inQuotes = true;
      i += 1;
      continue;
    }
    field += ch;
    i += 1;
  }

  if (inQuotes) return { ok: false, record: records.length + 1 };
  if (recordStarted || field !== '' || afterClosingQuote || record.length > 0) endRecord();
  return { ok: true, records };
}
