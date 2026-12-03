import { afterEach, describe, expect, it, vi } from 'vitest';
import { failure } from '../../test/support/failure.js';
import { makePlansDb } from '../../test/support/fake-plans-db.js';
import type { Row } from '../../test/support/fake-gym-db.js';
import { GymAccessService } from '../gyms/gym-access.service.js';
import { TrainersService } from './trainers.service.js';

function setup() {
  const db = makePlansDb();
  const owner = db.seed.user({ name: 'Owner', phone: '+919800000001' });
  const gym = db.seed.gym({ code: 'TRNGYM', createdById: owner.id });
  const sub = db.seed.sub({ gymId: gym.id, status: 'TRIAL' });
  db.seed.member({ gymId: gym.id, userId: owner.id, role: 'OWNER', status: 'ACTIVE' });
  const service = new TrainersService(db.prisma as never, new GymAccessService(db.prisma as never));

  const person = (name: string, over: Row = {}) => db.seed.user({ name, ...over });
  const trainerRow = (over: Row = {}) => db.seed.member({ gymId: gym.id, role: 'TRAINER', status: 'ACTIVE', ...over });
  const memberRow = (over: Row = {}) => db.seed.member({ gymId: gym.id, role: 'MEMBER', status: 'ACTIVE', ...over });
  const auditsOf = (action: string) => db.state.audits.filter((a) => a.action === action);
  return { db, owner, gym, sub, service, person, trainerRow, memberRow, auditsOf };
}

afterEach(() => vi.restoreAllMocks());

describe('A1 invite', () => {
  it('creates an INVITED trainer row and audits only { reInvited }', async () => {
    const { db, owner, gym, service, auditsOf } = setup();
    const item = await service.invite(owner.id, gym.id, { name: 'Ravi Coach', phone: '+919811111111' }, '1.2.3.4');
    expect(item).toMatchObject({ status: 'INVITED', registered: false, name: 'Ravi Coach', phone: '+919811111111', assignedMembers: 0 });
    expect(db.state.members.find((m) => m.id === item.trainerId)).toMatchObject({ role: 'TRAINER', invitedPhone: '+919811111111' });
    expect(auditsOf('trainer.invited')).toEqual([
      expect.objectContaining({ actorId: owner.id, entityType: 'gym_member', entityId: item.trainerId, metadata: { reInvited: false }, ip: '1.2.3.4' }),
    ]);
  });

  it('reuses a removed trainer row', async () => {
    const { owner, gym, service, trainerRow, auditsOf } = setup();
    const old = trainerRow({ status: 'REMOVED', invitedPhone: '+919811111111', removedAt: new Date() });
    const item = await service.invite(owner.id, gym.id, { name: 'Back Again', phone: '+919811111111' }, undefined);
    expect(item).toMatchObject({ trainerId: old.id, status: 'INVITED', removedAt: null, name: 'Back Again' });
    expect(auditsOf('trainer.invited')[0]!.metadata).toEqual({ reInvited: true });
  });

  it('refuses an existing trainer (by invited phone or registered person), the owner, and a race', async () => {
    const { db, owner, gym, service, trainerRow, person } = setup();
    trainerRow({ status: 'INVITED', invitedPhone: '+919811111111' });
    const registered = person('Reg', { phone: '+919822222222' });
    trainerRow({ status: 'ACTIVE', userId: registered.id });
    const invite = (phone: string) => service.invite(owner.id, gym.id, { name: 'Someone', phone }, undefined);
    expect(await failure(invite('+919811111111'))).toEqual({ status: 409, code: 'TRAINER_EXISTS' });
    expect(await failure(invite('+919822222222'))).toEqual({ status: 409, code: 'TRAINER_EXISTS' });
    expect(await failure(invite('+919800000001'))).toEqual({ status: 409, code: 'TRAINER_IS_OWNER' });

    // The look-up misses a row created at the same moment; the unique constraint catches it.
    trainerRow({ status: 'INVITED', invitedPhone: '+919833333333' });
    const findFirst = db.models.gymMember.findFirst;
    vi.spyOn(db.models.gymMember, 'findFirst').mockImplementation(async (args: Row) =>
      args.where.role === 'TRAINER' && args.where.invitedPhone ? null : findFirst(args),
    );
    expect(await failure(invite('+919833333333'))).toEqual({ status: 409, code: 'TRAINER_EXISTS' });
    expect(db.state.audits).toHaveLength(0);
  });

  it('is owner-only and needs a writable gym', async () => {
    const { owner, gym, sub, service, person, trainerRow } = setup();
    const trainer = person('T');
    trainerRow({ userId: trainer.id });
    const invite = (userId: string) => service.invite(userId, gym.id, { name: 'X Y', phone: '+919844444444' }, undefined);
    expect(await failure(invite(trainer.id))).toEqual({ status: 403, code: 'GYM_FORBIDDEN' });
    expect(await failure(invite(person('S').id))).toEqual({ status: 404, code: 'GYM_NOT_FOUND' });
    sub.status = 'READ_ONLY';
    expect(await failure(invite(owner.id))).toEqual({ status: 403, code: 'GYM_READ_ONLY' });
    sub.status = 'TRIAL';
    gym.status = 'SUSPENDED';
    expect(await failure(invite(owner.id))).toEqual({ status: 403, code: 'GYM_SUSPENDED' });
  });
});

describe('A2 list', () => {
  it('lists ACTIVE and INVITED by name, counts ACTIVE assigned members, and masks removed phones', async () => {
    const { db, owner, gym, service, person, trainerRow, memberRow } = setup();
    const zed = trainerRow({ userId: person('Zed', { phone: '+919811111111' }).id });
    trainerRow({ status: 'INVITED', invitedName: 'amit', invitedPhone: '+919822222222' });
    trainerRow({ status: 'REMOVED', invitedName: 'Gone', invitedPhone: '+919833333333' });
    const m1 = memberRow();
    const m2 = memberRow({ status: 'REMOVED' });
    db.state.trainerLinks.push({ id: 'l1', gymId: gym.id, trainerId: zed.id, memberId: m1.id, createdAt: new Date() });
    db.state.trainerLinks.push({ id: 'l2', gymId: gym.id, trainerId: zed.id, memberId: m2.id, createdAt: new Date() });

    const list = await service.list(owner.id, gym.id, { limit: 50 } as never);
    expect(list.items.map((i) => [i.name, i.status, i.assignedMembers, i.phone])).toEqual([
      ['amit', 'INVITED', 0, '+919822222222'],
      ['Zed', 'ACTIVE', 1, '+919811111111'],
    ]);
    const removed = await service.list(owner.id, gym.id, { status: 'REMOVED', limit: 50 } as never);
    expect(removed.items[0]).toMatchObject({ name: 'Gone', phone: null, phoneMasked: '+91******3333' });

    const first = await service.list(owner.id, gym.id, { limit: 1 } as never);
    const second = await service.list(owner.id, gym.id, { limit: 1, cursor: first.nextCursor } as never);
    expect([first.items[0]!.name, second.items[0]!.name, second.nextCursor]).toEqual(['amit', 'Zed', null]);
  });
});

describe('A3 remove', () => {
  it('removes the trainer and deletes their member assignments (D8)', async () => {
    const { db, owner, gym, service, trainerRow, memberRow, auditsOf } = setup();
    const t = trainerRow();
    for (const m of [memberRow(), memberRow()]) {
      db.state.trainerLinks.push({ id: `l-${m.id}`, gymId: gym.id, trainerId: t.id, memberId: m.id, createdAt: new Date() });
    }
    await service.remove(owner.id, gym.id, t.id, undefined);
    expect(t).toMatchObject({ status: 'REMOVED' });
    expect(t.removedAt).toBeInstanceOf(Date);
    expect(db.state.trainerLinks).toHaveLength(0);
    expect(auditsOf('trainer.removed')[0]!.metadata).toEqual({ previousStatus: 'ACTIVE', unassignedMembers: 2 });
    expect(await failure(service.remove(owner.id, gym.id, t.id, undefined))).toEqual({ status: 409, code: 'TRAINER_NOT_REMOVABLE' });
    expect(await failure(service.remove(owner.id, gym.id, 'nope', undefined))).toEqual({ status: 404, code: 'TRAINER_NOT_FOUND' });
  });

  it('also cancels an invitation', async () => {
    const { owner, gym, service, trainerRow, auditsOf } = setup();
    const t = trainerRow({ status: 'INVITED', invitedPhone: '+919811111111' });
    await service.remove(owner.id, gym.id, t.id, undefined);
    expect(auditsOf('trainer.removed')[0]!.metadata).toEqual({ previousStatus: 'INVITED', unassignedMembers: 0 });
  });
});

describe('A4 accept', () => {
  it('activates the invited trainer and audits {}', async () => {
    const { gym, service, person, trainerRow, auditsOf } = setup();
    const p = person('New Coach');
    const row = trainerRow({ status: 'INVITED', userId: p.id, invitedPhone: p.phone });
    expect(await service.accept(p.id, gym.id, '1.2.3.4')).toEqual({ gymId: gym.id, gymName: 'Seed Gym', status: 'ACTIVE' });
    expect(row).toMatchObject({ status: 'ACTIVE' });
    expect(row.joinedAt).toBeInstanceOf(Date);
    expect(row.approvedAt).toBeInstanceOf(Date);
    expect(auditsOf('trainer.accepted')).toEqual([expect.objectContaining({ actorId: p.id, entityId: row.id, metadata: {} })]);
  });

  it('uses assertWritable(): GYM_READ_ONLY when read-only and GYM_SUSPENDED when suspended, writing nothing', async () => {
    const { db, gym, sub, service, person, trainerRow } = setup();
    const p = person('Coach');
    const row = trainerRow({ status: 'INVITED', userId: p.id });
    sub.status = 'READ_ONLY';
    expect(await failure(service.accept(p.id, gym.id, undefined))).toEqual({ status: 403, code: 'GYM_READ_ONLY' });
    sub.status = 'TRIAL';
    gym.status = 'SUSPENDED';
    expect(await failure(service.accept(p.id, gym.id, undefined))).toEqual({ status: 403, code: 'GYM_SUSPENDED' });
    expect(row.status).toBe('INVITED');
    expect(db.state.audits).toHaveLength(0);
  });

  it('answers ALREADY_TRAINER or INVITATION_NOT_FOUND for every other case', async () => {
    const { gym, service, person, trainerRow, memberRow } = setup();
    const active = person('A');
    trainerRow({ status: 'ACTIVE', userId: active.id });
    const removed = person('R');
    trainerRow({ status: 'REMOVED', userId: removed.id });
    const memberOnly = person('M');
    memberRow({ status: 'INVITED', userId: memberOnly.id }); // a MEMBER invitation is not a trainer invitation
    expect(await failure(service.accept(active.id, gym.id, undefined))).toEqual({ status: 409, code: 'ALREADY_TRAINER' });
    expect(await failure(service.accept(removed.id, gym.id, undefined))).toEqual({ status: 404, code: 'INVITATION_NOT_FOUND' });
    expect(await failure(service.accept(memberOnly.id, gym.id, undefined))).toEqual({ status: 404, code: 'INVITATION_NOT_FOUND' });
    expect(await failure(service.accept(active.id, 'not-a-uuid', undefined))).toEqual({ status: 404, code: 'INVITATION_NOT_FOUND' });
  });
});

describe('A5 and A6 assign and unassign', () => {
  it('assigns once (201 then created: false), audits ids only, and unassigns', async () => {
    const { db, owner, gym, service, trainerRow, memberRow, auditsOf } = setup();
    const t = trainerRow();
    const m = memberRow();
    const first = await service.assign(owner.id, gym.id, t.id, m.id, undefined);
    expect(first).toMatchObject({ trainerId: t.id, memberId: m.id, created: true });
    const again = await service.assign(owner.id, gym.id, t.id, m.id, undefined);
    expect(again).toMatchObject({ created: false, assignedAt: first.assignedAt });
    expect(auditsOf('trainer.member_assigned')).toEqual([
      expect.objectContaining({ entityType: 'trainer_assignment', metadata: { trainerId: t.id, memberId: m.id } }),
    ]);

    await service.unassign(owner.id, gym.id, t.id, m.id, undefined);
    expect(db.state.trainerLinks).toHaveLength(0);
    expect(auditsOf('trainer.member_unassigned')[0]!.metadata).toEqual({ trainerId: t.id, memberId: m.id });
    expect(await failure(service.unassign(owner.id, gym.id, t.id, m.id, undefined))).toEqual({
      status: 404, code: 'TRAINER_ASSIGNMENT_NOT_FOUND',
    });
  });

  it('needs an ACTIVE trainer (C2) and an ACTIVE member', async () => {
    const { owner, gym, service, trainerRow, memberRow } = setup();
    const invited = trainerRow({ status: 'INVITED', invitedPhone: '+919811111111' });
    const t = trainerRow();
    const pending = memberRow({ status: 'PENDING' });
    const m = memberRow();
    expect(await failure(service.assign(owner.id, gym.id, invited.id, m.id, undefined))).toEqual({ status: 409, code: 'TRAINER_NOT_ACTIVE' });
    expect(await failure(service.assign(owner.id, gym.id, t.id, pending.id, undefined))).toEqual({ status: 409, code: 'MEMBER_NOT_ACTIVE' });
    expect(await failure(service.assign(owner.id, gym.id, 'nope', m.id, undefined))).toEqual({ status: 404, code: 'TRAINER_NOT_FOUND' });
    expect(await failure(service.assign(owner.id, gym.id, t.id, 'nope', undefined))).toEqual({ status: 404, code: 'MEMBER_NOT_FOUND' });
  });

  it('treats a simultaneous duplicate as already assigned', async () => {
    const { db, owner, gym, service, trainerRow, memberRow } = setup();
    const t = trainerRow();
    const m = memberRow();
    const findUnique = db.models.trainerAssignment.findUnique;
    let calls = 0;
    vi.spyOn(db.models.trainerAssignment, 'findUnique').mockImplementation(async (args: Row) => {
      calls += 1;
      if (calls === 1) {
        db.state.trainerLinks.push({ id: 'raced', gymId: gym.id, trainerId: t.id, memberId: m.id, createdAt: new Date() });
        return null;
      }
      return findUnique(args);
    });
    const result = await service.assign(owner.id, gym.id, t.id, m.id, undefined);
    expect(result.created).toBe(false);
    expect(db.state.audits).toHaveLength(0);
  });
});

describe('A7 assigned members', () => {
  it('lets the owner see any trainer, a trainer only themselves via "me", and lists ACTIVE members by name without phones', async () => {
    const { db, owner, gym, service, person, trainerRow, memberRow } = setup();
    const coach = person('Coach');
    const t = trainerRow({ userId: coach.id });
    const other = person('Other Coach');
    const t2 = trainerRow({ userId: other.id });
    const zara = memberRow({ userId: person('Zara', { phone: '+919811111111' }).id });
    const anil = memberRow({ invitedName: 'Anil', invitedPhone: '+919822222222' });
    const gone = memberRow({ status: 'REMOVED', invitedName: 'Gone' });
    for (const m of [zara, anil, gone]) {
      db.state.trainerLinks.push({ id: `l-${m.id}`, gymId: gym.id, trainerId: t.id, memberId: m.id, createdAt: new Date() });
    }

    const mine = await service.assignedMembers(coach.id, gym.id, 'me', { limit: 50 } as never);
    expect(mine.items.map((i) => i.name)).toEqual(['Anil', 'Zara']);
    expect(JSON.stringify(mine)).not.toMatch(/\+91|phone/);
    expect((await service.assignedMembers(owner.id, gym.id, t.id, { limit: 50 } as never)).items).toHaveLength(2);
    expect(await failure(service.assignedMembers(coach.id, gym.id, t2.id, { limit: 50 } as never))).toEqual({ status: 403, code: 'GYM_FORBIDDEN' });
    expect(await failure(service.assignedMembers(owner.id, gym.id, 'me', { limit: 50 } as never))).toEqual({ status: 404, code: 'TRAINER_NOT_FOUND' });
    const plainMember = person('Plain');
    memberRow({ userId: plainMember.id });
    expect(await failure(service.assignedMembers(plainMember.id, gym.id, 'me', { limit: 50 } as never))).toEqual({ status: 403, code: 'GYM_FORBIDDEN' });
  });

  it('is a read: works in read-only and suspended gyms', async () => {
    const { gym, sub, service, person, trainerRow } = setup();
    const coach = person('Coach');
    trainerRow({ userId: coach.id });
    sub.status = 'READ_ONLY';
    gym.status = 'SUSPENDED';
    await expect(service.assignedMembers(coach.id, gym.id, 'me', { limit: 50 } as never)).resolves.toEqual({ items: [], nextCursor: null });
  });
});
