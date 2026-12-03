import { issuesToException } from './validation/validation-pipe.js';

// Name-ordered paging for small lists loaded in full (trainers of a gym, members of one trainer).
// Order: people with a name first, by lower-case name, then by id; people without a name last.
// The cursor holds the position of the last item, so paging stays stable while rows change.

interface Key {
  g: 0 | 1;
  v: string;
  i: string;
}

const keyOf = (name: string | null, id: string): Key =>
  name ? { g: 0, v: name.toLowerCase(), i: id } : { g: 1, v: '', i: id };

function compare(a: Key, b: Key): number {
  if (a.g !== b.g) return a.g - b.g;
  if (a.v !== b.v) return a.v < b.v ? -1 : 1;
  return a.i < b.i ? -1 : a.i > b.i ? 1 : 0;
}

function decode(cursor: string): Key {
  try {
    const p = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<Key> | null;
    if (p && (p.g === 0 || p.g === 1) && typeof p.v === 'string' && typeof p.i === 'string') {
      return { g: p.g, v: p.v, i: p.i };
    }
  } catch {
    /* fall through */
  }
  throw issuesToException([{ message: 'Invalid cursor', path: ['cursor'] }]);
}

export function pageByName<T>(
  items: readonly T[],
  nameOf: (item: T) => string | null,
  idOf: (item: T) => string,
  limit: number,
  cursor: string | undefined,
): { items: T[]; nextCursor: string | null } {
  const keyed = items.map((item) => ({ item, key: keyOf(nameOf(item), idOf(item)) })).sort((a, b) => compare(a.key, b.key));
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
    nextCursor:
      start + limit < keyed.length && last ? Buffer.from(JSON.stringify(last.key)).toString('base64url') : null,
  };
}
