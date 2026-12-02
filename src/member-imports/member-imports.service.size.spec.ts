import { describe, expect, it, vi } from 'vitest';
import { failure } from '../../test/support/failure.js';
import { makeImportDb } from '../../test/support/fake-import-db.js';
import { FeesService } from '../fees/fees.service.js';
import { GymAccessService } from '../gyms/gym-access.service.js';
import { MembersService } from '../members/members.service.js';
import { MemberImportsService } from './member-imports.service.js';

// Real files cannot reach the 2 MB report limit (see import-rows.spec.ts), so the size estimate is forced over it
// here to prove the import refuses the file before writing anything.
vi.mock('./import-rows.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./import-rows.js')>();
  return { ...original, worstCaseResultsBytes: () => 2 * 1_048_576 + 1 };
});

describe('import: report size limit', () => {
  it('refuses the file with IMPORT_RESULTS_TOO_LARGE before any membership, fee, record or audit entry is written', async () => {
    const db = makeImportDb();
    const owner = db.seed.user();
    const gym = db.seed.gym({ createdById: owner.id });
    db.seed.sub({ gymId: gym.id });
    db.seed.member({ gymId: gym.id, userId: owner.id, role: 'OWNER', status: 'ACTIVE' });
    const access = new GymAccessService(db.prisma as never);
    const service = new MemberImportsService(
      db.prisma as never,
      access,
      new MembersService(db.prisma as never, access),
      new FeesService(db.prisma as never, access),
    );
    const buffer = Buffer.from('name,phone\nAsha,9876543210\n');
    const before = JSON.stringify([db.state.members, db.state.fees, db.state.audits]);

    const result = await failure(
      service.import(owner.id, gym.id, { originalname: 'm.csv', mimetype: 'text/csv', size: buffer.length, buffer }, undefined),
    );

    expect(result).toEqual({ status: 400, code: 'IMPORT_RESULTS_TOO_LARGE' });
    expect(JSON.stringify([db.state.members, db.state.fees, db.state.audits])).toBe(before);
    expect(db.imports).toHaveLength(0);
  });
});
