import { describe, expect, it } from 'vitest';
import { parseCsv } from './csv-parser.js';

const records = (text: string): string[][] => {
  const result = parseCsv(text);
  if (!result.ok) throw new Error(`could not parse record ${result.record}`);
  return result.records;
};

describe('parseCsv', () => {
  it('reads plain fields with CRLF, LF and lone CR line endings', () => {
    expect(records('a,b\r\nc,d\r\n')).toEqual([['a', 'b'], ['c', 'd']]);
    expect(records('a,b\nc,d')).toEqual([['a', 'b'], ['c', 'd']]);
    expect(records('a\rb')).toEqual([['a'], ['b']]);
  });

  it('reads quoted fields with commas, escaped quotes and line breaks', () => {
    expect(records('"x, y","say ""hi"""\n')).toEqual([['x, y', 'say "hi"']]);
    expect(records('"line1\r\nline2",z\nnext')).toEqual([['line1\r\nline2', 'z'], ['next']]);
    expect(records('a,"b"')).toEqual([['a', 'b']]);
    expect(records('""')).toEqual([['']]);
  });

  it('keeps blank records so record numbers match spreadsheet rows, but adds none for a final line break', () => {
    expect(records('a,\n,\n\nb\n')).toEqual([['a', ''], ['', ''], [''], ['b']]);
    expect(records('')).toEqual([]);
  });

  it('keeps a quote inside an unquoted field as an ordinary character, and does not trim', () => {
    expect(records('ab"c, d ')).toEqual([['ab"c', ' d ']]);
  });

  it('reports the record of an unterminated quote or of text after a closing quote', () => {
    expect(parseCsv('"open\nnever closed')).toEqual({ ok: false, record: 1 });
    expect(parseCsv('a\nb\n"c')).toEqual({ ok: false, record: 3 });
    expect(parseCsv('a\n"b"x,c')).toEqual({ ok: false, record: 2 });
  });
});
