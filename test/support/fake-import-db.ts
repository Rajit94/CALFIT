import { randomUUID } from 'node:crypto';
import { makeFeeDb } from './fake-fee-db.js';
import type { Row } from './fake-fee-db.js';

// The fee fake plus an in-memory member_imports table, for the member import unit tests.
export function makeImportDb() {
  const db = makeFeeDb();
  const imports: Row[] = [];
  const matches = (row: Row, where: Row = {}) =>
    Object.entries(where).every(([key, value]) => value === undefined || row[key] === value);

  const memberImport = {
    create: async ({ data }: { data: Row }) => {
      const row: Row = {
        id: randomUUID(), status: 'PROCESSING', totalRows: 0, importedRows: 0, failedRows: 0, errors: null,
        // Strictly increasing, so "newest first" is well defined even under fake timers.
        createdAt: new Date(Date.now() + imports.length), completedAt: null, ...data,
      };
      imports.push(row);
      return row;
    },
    update: async ({ where, data }: { where: Row; data: Row }) => {
      const row = imports.find((r) => r.id === where.id);
      if (!row) throw new Error('Record not found');
      Object.assign(row, structuredClone(data)); // stored as JSON, like the real column
      return row;
    },
    findFirst: async ({ where }: { where: Row }) => imports.find((r) => matches(r, where)) ?? null,
    findMany: async ({ where, take, cursor, skip }: Row) => {
      let rows = imports
        .filter((r) => matches(r, where))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      if (cursor) rows = rows.slice(rows.findIndex((r) => r.id === cursor.id) + (skip ?? 0));
      return take === undefined ? rows : rows.slice(0, take);
    },
  };
  Object.assign(db.models, { memberImport });
  Object.assign(db.prisma, { memberImport });
  return { ...db, imports };
}
