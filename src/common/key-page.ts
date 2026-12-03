import { issuesToException } from './validation/validation-pipe.js';

// Paging for small lists sorted in memory by a key of strings and numbers, compared element by element.
// The cursor holds the key of the last item returned, so later pages stay correct while rows change.

export type SortKey = Array<string | number>;

function compare(a: SortKey, b: SortKey): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}

function decode(cursor: string): SortKey {
  try {
    const key = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (Array.isArray(key) && key.every((k) => typeof k === 'string' || (typeof k === 'number' && Number.isFinite(k)))) {
      return key as SortKey;
    }
  } catch {
    /* fall through */
  }
  throw issuesToException([{ message: 'Invalid cursor', path: ['cursor'] }]);
}

export function pageByKey<T>(
  items: readonly T[],
  keyOf: (item: T) => SortKey,
  limit: number,
  cursor: string | undefined,
): { items: T[]; nextCursor: string | null } {
  const keyed = items.map((item) => ({ item, key: keyOf(item) })).sort((a, b) => compare(a.key, b.key));
  let start = 0;
  if (cursor) {
    const after = decode(cursor);
    start = keyed.findIndex((e) => compare(e.key, after) > 0);
    if (start === -1) start = keyed.length;
  }
  const page = keyed.slice(start, start + limit);
  const last = page[page.length - 1];
  return {
    items: page.map((e) => e.item),
    nextCursor: start + limit < keyed.length && last ? Buffer.from(JSON.stringify(last.key)).toString('base64url') : null,
  };
}
