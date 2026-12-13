import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { failure } from '../../test/support/failure.js';
import { makeDashboardDb } from '../../test/support/fake-dashboard-db.js';
import { GymAccessService } from '../gyms/gym-access.service.js';
import { createBroadcastSchema } from './broadcasts.schemas.js';
import type { CreateBroadcastDto } from './broadcasts.schemas.js';
import { BroadcastsService, countRecipients } from './broadcasts.service.js';

// 11:30 IST on Friday 4 December 2026.
const NOW = new Date('2026-12-04T06:00:00.000Z');
const at = (iso: string) => new Date(iso);
const dto = (over: Partial<CreateBroadcastDto> = {}): CreateBroadcastDto => ({ title: 'Gym closed Sunday', body: 'Maintenance.\nSee you Monday!', pin: false, pinDays: null, ...over });
const pinned = (pinDays = 7) => dto({ pin: true, pinDays });

function setup() {
  const db = makeDashboardDb();
  const owner = db.seed.user({ name: 'Owner' });
  const gym = db.seed.gym({ name: 'Iron Gym', createdById: owner.id });
  const sub = db.seed.sub({ gymId: gym.id, status: 'TRIAL' });
  const other = db.seed.gym({ name: 'Other Gym', code: 'OTHER2' });
  db.seed.sub({ gymId: other.id });
  const otherOwner = db.seed.user({ name: 'Other Owner' });
  db.seed.member({ gymId: other.id, userId: otherOwner.id, role: 'OWNER', status: 'ACTIVE' });
  db.seed.member({ gymId: other.id, userId: db.seed.user().id, status: 'ACTIVE' });

  // Recipients: owner (OWNER + MEMBER rows: once), trainer (TRAINER + MEMBER rows: once), asha, two unlinked rows.
  db.seed.member({ gymId: gym.id, userId: owner.id, role: 'OWNER', status: 'ACTIVE' });
  db.seed.member({ gymId: gym.id, userId: owner.id, role: 'MEMBER', status: 'ACTIVE' });
  const trainer = db.seed.user({ name: 'Coach' });
  db.seed.member({ gymId: gym.id, userId: trainer.id, role: 'TRAINER', status: 'ACTIVE' });
  db.seed.member({ gymId: gym.id, userId: trainer.id, role: 'MEMBER', status: 'ACTIVE' });
  const asha = db.seed.user({ name: 'Asha' });
  db.seed.member({ gymId: gym.id, userId: asha.id, status: 'ACTIVE' });
  db.seed.member({ gymId: gym.id, status: 'ACTIVE', invitedName: 'Esha', invitedPhone: '+919800000005' });
  db.seed.member({ gymId: gym.id, status: 'ACTIVE', invitedName: 'Esha again', invitedPhone: '+919800000005', role: 'TRAINER' });
  // Not recipients.
  db.seed.member({ gymId: gym.id, status: 'INVITED', invitedName: 'Farah', invitedPhone: '+919800000006' });
  db.seed.member({ gymId: gym.id, userId: db.seed.user().id, status: 'PENDING' });
  db.seed.member({ gymId: gym.id, userId: db.seed.user().id, status: 'REMOVED' });
  db.seed.member({ gymId: gym.id, userId: db.seed.user().id, status: 'REJECTED' });

  const dispatch = vi.fn(async () => undefined);
  const service = new BroadcastsService(db.prisma as never, new GymAccessService(db.prisma as never), { dispatch } as never);
  const audits = (action: string, gymId = gym.id) => db.state.audits.filter((a) => a.action === action && a.gymId === gymId);
  return { db, gym, sub, other, otherOwner, owner, trainer, asha, service, audits, dispatch };
}

const bad = (input: unknown) => {
  const r = createBroadcastSchema.safeParse(input);
  return r.success ? null : r.error.issues.map((i) => i.path.join('.'));
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('create broadcast body', () => {
  it('trims and checks the title and message', () => {
    expect(createBroadcastSchema.parse({ title: '  Hi all ', body: ' Line 1\nLine 2 ' })).toEqual({ title: 'Hi all', body: 'Line 1\nLine 2', pin: false, pinDays: null });
    expect(bad({ title: 'ab', body: 'x' })).toEqual(['title']);
    expect(bad({ title: 'a'.repeat(81), body: 'x' })).toEqual(['title']);
    expect(createBroadcastSchema.parse({ title: 'a'.repeat(80), body: 'b'.repeat(1000) }).body).toHaveLength(1000);
    expect(bad({ title: 'Two\nlines', body: 'x' })).toEqual(['title']);
    expect(bad({ title: 'Tab\there', body: 'x' })).toEqual(['title']);
    expect(bad({ title: 'Fine', body: '   ' })).toEqual(['body']);
    expect(bad({ title: 'Fine', body: 'b'.repeat(1001) })).toEqual(['body']);
    expect(bad({ title: 'Fine', body: 'tab\there' })).toEqual(['body']);
    expect(bad({ title: 'Fine', body: 'bell\u0007' })).toEqual(['body']);
    expect(bad({ body: 'x' })).toEqual(['title']);
    expect(bad({ title: 'Fine' })).toEqual(['body']);
  });

  it('allows pinDays only with pin true, 1 to 30 whole days, default 7', () => {
    expect(createBroadcastSchema.parse({ title: 'Fine', body: 'x', pin: true })).toMatchObject({ pin: true, pinDays: 7 });
    expect(createBroadcastSchema.parse({ title: 'Fine', body: 'x', pin: true, pinDays: 1 })).toMatchObject({ pinDays: 1 });
    expect(createBroadcastSchema.parse({ title: 'Fine', body: 'x', pin: true, pinDays: 30 })).toMatchObject({ pinDays: 30 });
    expect(createBroadcastSchema.parse({ title: 'Fine', body: 'x', pin: false })).toMatchObject({ pin: false, pinDays: null });
    expect(bad({ title: 'Fine', body: 'x', pinDays: 7 })).toEqual(['pinDays']);
    expect(bad({ title: 'Fine', body: 'x', pin: false, pinDays: 7 })).toEqual(['pinDays']);
    for (const pinDays of [0, 31, 1.5, '7', null]) expect(bad({ title: 'Fine', body: 'x', pin: true, pinDays })).toEqual(['pinDays']);
    expect(bad({ title: 'Fine', body: 'x', pin: 'yes' })).toEqual(['pin']);
  });

  it('ignores push and WhatsApp fields', () => {
    expect(createBroadcastSchema.parse({ title: 'Fine', body: 'x', sendPush: true, sendWhatsApp: true })).toEqual({ title: 'Fine', body: 'x', pin: false, pinDays: null });
  });
});

describe('recipients (D7, E1)', () => {
  it('counts each linked person once and each unlinked row separately', () => {
    expect(countRecipients([{ userId: 'a' }, { userId: 'a' }, { userId: 'b' }, { userId: null }, { userId: null }])).toBe(4);
    expect(countRecipients([])).toBe(0);
  });
});

describe('create (B1)', () => {
  it('stores an in-app broadcast, counts recipients at send time and audits it', async () => {
    const { db, gym, owner, service, audits } = setup();
    const view = await service.create(owner.id, gym.id, dto(), '10.0.0.1');
    expect(view).toEqual({
      broadcastId: view.broadcastId, title: 'Gym closed Sunday', body: 'Maintenance.\nSee you Monday!', isPinned: false, pinnedUntil: null,
      recipientsCount: 5, sentAt: NOW.toISOString(), createdBy: { userId: owner.id, name: 'Owner' },
    });
    expect(db.state.broadcasts[0]).toMatchObject({ gymId: gym.id, sendPush: true, sendWhatsApp: false, isPinned: false, pinnedUntil: null, sentAt: NOW });
    expect(db.control.rawCalls.some((c) => c.includes('FROM "gyms"') && c.includes('FOR UPDATE'))).toBe(true);
    const [audit] = audits('broadcast.created');
    expect(audit).toEqual({
      id: audit!.id, actorId: owner.id, gymId: gym.id, action: 'broadcast.created', entityType: 'broadcast', entityId: view.broadcastId,
      metadata: { recipientsCount: 5, isPinned: false }, ip: '10.0.0.1', createdAt: NOW,
    });
    // No message text, names or phone numbers in the audit.
    expect(JSON.stringify(audit)).not.toContain('Sunday');
  });

  it('notifies each linked recipient once, but not the owner who wrote it', async () => {
    const { gym, owner, trainer, asha, service, dispatch } = setup();
    const view = await service.create(owner.id, gym.id, dto());
    const item = (userId: string) => ({
      userId, type: 'BROADCAST', title: 'Gym closed Sunday', body: 'Maintenance.\nSee you Monday!', gymId: gym.id,
      data: { gymId: gym.id, broadcastId: view.broadcastId },
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith([item(trainer.id), item(asha.id)]);
  });

  it('pins until the IST midnight after pinDays calendar days', async () => {
    const { db, gym, owner, service, audits } = setup();
    const view = await service.create(owner.id, gym.id, pinned(7));
    expect([view.isPinned, view.pinnedUntil]).toEqual([true, '2026-12-10T18:30:00.000Z']);
    expect(audits('broadcast.created')[0]!.metadata).toEqual({ recipientsCount: 5, isPinned: true });
    expect((await service.create(owner.id, gym.id, pinned(1))).pinnedUntil).toBe('2026-12-04T18:30:00.000Z');
    expect((await service.create(owner.id, gym.id, pinned(30))).pinnedUntil).toBe('2027-01-02T18:30:00.000Z');
    expect(db.state.broadcasts.every((b) => b.sendPush === true && b.sendWhatsApp === false)).toBe(true);
  });

  it('uses the IST date: just before midnight IST a 1-day pin ends within the minute', async () => {
    const { gym, owner, service } = setup();
    vi.setSystemTime(at('2026-12-04T18:29:00.000Z')); // 23:59 IST
    expect((await service.create(owner.id, gym.id, pinned(1))).pinnedUntil).toBe('2026-12-04T18:30:00.000Z');
    vi.setSystemTime(at('2026-12-04T18:30:00.000Z')); // 00:00 IST, 5 December
    expect((await service.create(owner.id, gym.id, pinned(1))).pinnedUntil).toBe('2026-12-05T18:30:00.000Z');
  });

  it('is for the owner of a writable gym', async () => {
    const { db, gym, sub, owner, trainer, asha, otherOwner, service } = setup();
    expect(await failure(service.create(trainer.id, gym.id, dto()))).toEqual({ status: 403, code: 'GYM_FORBIDDEN' });
    expect(await failure(service.create(asha.id, gym.id, dto()))).toEqual({ status: 403, code: 'GYM_FORBIDDEN' });
    expect(await failure(service.create(otherOwner.id, gym.id, dto()))).toEqual({ status: 404, code: 'GYM_NOT_FOUND' });
    expect(await failure(service.create(owner.id, 'nope', dto()))).toEqual({ status: 404, code: 'GYM_NOT_FOUND' });
    sub.status = 'READ_ONLY';
    expect(await failure(service.create(owner.id, gym.id, dto()))).toEqual({ status: 403, code: 'GYM_READ_ONLY' });
    gym.status = 'SUSPENDED';
    expect(await failure(service.create(owner.id, gym.id, dto()))).toEqual({ status: 403, code: 'GYM_SUSPENDED' });
    expect([db.state.broadcasts.length, db.state.audits.length]).toEqual([0, 0]);
  });

  it('rolls the broadcast back when the audit row cannot be written', async () => {
    const { db, gym, owner, service } = setup();
    db.control.failAuditAction = 'broadcast.created';
    await expect(service.create(owner.id, gym.id, pinned())).rejects.toThrow('audit insert failed');
    expect([db.state.broadcasts.length, db.state.audits.length]).toEqual([0, 0]);
    db.control.failAuditAction = null;
    await service.create(owner.id, gym.id, pinned());
    expect(db.state.broadcasts).toHaveLength(1);
  });
});

describe('daily limit (D10)', () => {
  it('allows 10 per IST day, and deleting does not give a slot back', async () => {
    const { db, gym, owner, service, audits } = setup();
    const ids: string[] = [];
    for (let i = 0; i < 10; i += 1) ids.push((await service.create(owner.id, gym.id, dto({ title: `Notice ${i}` }))).broadcastId);
    expect(await failure(service.create(owner.id, gym.id, dto()))).toEqual({ status: 409, code: 'BROADCAST_DAILY_LIMIT_REACHED' });
    for (const id of ids) await service.remove(owner.id, gym.id, id);
    expect(db.state.broadcasts).toHaveLength(0);
    expect(audits('broadcast.created')).toHaveLength(10);
    expect(await failure(service.create(owner.id, gym.id, dto()))).toEqual({ status: 409, code: 'BROADCAST_DAILY_LIMIT_REACHED' });
    expect(audits('broadcast.created')).toHaveLength(10);

    vi.setSystemTime(at('2026-12-04T18:29:59.000Z')); // 23:59:59 IST: still the same day
    expect(await failure(service.create(owner.id, gym.id, dto()))).toEqual({ status: 409, code: 'BROADCAST_DAILY_LIMIT_REACHED' });
    vi.setSystemTime(at('2026-12-04T18:30:00.000Z')); // the next IST day
    await service.create(owner.id, gym.id, dto());
    expect(audits('broadcast.created')).toHaveLength(11);
  });

  it('counts only this gym and only creations', async () => {
    const { db, gym, other, owner, otherOwner, service } = setup();
    for (let i = 0; i < 10; i += 1) await service.create(otherOwner.id, other.id, dto());
    const pinnedOne = await service.create(owner.id, gym.id, pinned());
    await service.unpin(owner.id, gym.id, pinnedOne.broadcastId);
    // Rows that are not broadcast.created for this gym, including yesterday's creations, are not counted.
    db.state.audits.push({ id: 'y', gymId: gym.id, action: 'broadcast.created', createdAt: at('2026-12-03T18:29:59.000Z') });
    for (let i = 0; i < 9; i += 1) await service.create(owner.id, gym.id, dto());
    expect(await failure(service.create(owner.id, gym.id, dto()))).toEqual({ status: 409, code: 'BROADCAST_DAILY_LIMIT_REACHED' });
  });

  it('lets exactly 10 of 12 parallel creations through', async () => {
    const { db, gym, owner, service } = setup();
    const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => service.create(owner.id, gym.id, dto({ title: `Parallel ${i}` }))));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(10);
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(refused.map((r) => r.reason.getResponse().code)).toEqual(['BROADCAST_DAILY_LIMIT_REACHED', 'BROADCAST_DAILY_LIMIT_REACHED']);
    expect(db.state.broadcasts).toHaveLength(10);
  });
});

describe('pin limit (D9)', () => {
  it('allows 3 current pins; expiry, unpin and delete free a slot', async () => {
    const { db, gym, owner, service } = setup();
    const a = await service.create(owner.id, gym.id, pinned(1));
    const b = await service.create(owner.id, gym.id, pinned(7));
    await service.create(owner.id, gym.id, pinned(7));
    expect(await failure(service.create(owner.id, gym.id, pinned()))).toEqual({ status: 409, code: 'BROADCAST_PIN_LIMIT_REACHED' });
    await service.create(owner.id, gym.id, dto()); // unpinned is fine
    expect(db.state.broadcasts).toHaveLength(4);

    vi.setSystemTime(at('2026-12-04T18:30:00.000Z')); // a's pin has expired
    const d = await service.create(owner.id, gym.id, pinned());
    expect(await failure(service.create(owner.id, gym.id, pinned()))).toEqual({ status: 409, code: 'BROADCAST_PIN_LIMIT_REACHED' });
    await service.unpin(owner.id, gym.id, b.broadcastId);
    const e = await service.create(owner.id, gym.id, pinned());
    await service.remove(owner.id, gym.id, d.broadcastId);
    await service.create(owner.id, gym.id, pinned());
    expect(await failure(service.create(owner.id, gym.id, pinned()))).toEqual({ status: 409, code: 'BROADCAST_PIN_LIMIT_REACHED' });
    expect([a.broadcastId, e.broadcastId].every(Boolean)).toBe(true);
  });

  it('checks the daily limit before the pin limit', async () => {
    const { gym, owner, service } = setup();
    for (let i = 0; i < 3; i += 1) await service.create(owner.id, gym.id, pinned());
    for (let i = 0; i < 7; i += 1) await service.create(owner.id, gym.id, dto());
    expect(await failure(service.create(owner.id, gym.id, pinned()))).toEqual({ status: 409, code: 'BROADCAST_DAILY_LIMIT_REACHED' });
  });
});

describe('list (B2)', () => {
  it('shows anyone active the noticeboard, newest first, with current pins separately', async () => {
    const { gym, owner, trainer, asha, service } = setup();
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      vi.setSystemTime(new Date(NOW.getTime() + i * 60_000));
      ids.push((await service.create(owner.id, gym.id, i === 1 ? pinned(1) : i === 3 ? pinned(7) : dto({ title: `Notice ${i}` }))).broadcastId);
    }
    const all = await service.list(asha.id, gym.id, { limit: 50 });
    expect(all.items.map((i) => i.broadcastId)).toEqual([...ids].reverse());
    expect(all.nextCursor).toBeNull();

    const pins = await service.list(trainer.id, gym.id, { pinned: 'true', limit: 1 });
    expect([pins.items.map((i) => i.broadcastId), pins.nextCursor]).toEqual([[ids[3], ids[1]], null]);
    expect((await service.list(owner.id, gym.id, { pinned: 'false', limit: 50 })).items.map((i) => i.broadcastId)).toEqual([ids[4], ids[2], ids[0]]);

    vi.setSystemTime(at('2026-12-04T18:30:00.000Z')); // ids[1]'s pin has expired
    expect((await service.list(asha.id, gym.id, { pinned: 'true', limit: 50 })).items.map((i) => i.broadcastId)).toEqual([ids[3]]);
    const rest = await service.list(asha.id, gym.id, { pinned: 'false', limit: 50 });
    expect(rest.items.map((i) => i.broadcastId)).toEqual([ids[4], ids[2], ids[1], ids[0]]);
    expect(rest.items.find((i) => i.broadcastId === ids[1])).toMatchObject({ isPinned: false, pinnedUntil: null });
  });

  it('pages with a cursor and refuses unknown cursors', async () => {
    const { gym, other, owner, otherOwner, asha, service } = setup();
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      vi.setSystemTime(new Date(NOW.getTime() + i * 1000));
      ids.push((await service.create(owner.id, gym.id, dto())).broadcastId);
    }
    const first = await service.list(asha.id, gym.id, { limit: 2 });
    expect([first.items.map((i) => i.broadcastId), first.nextCursor]).toEqual([[ids[2], ids[1]], ids[1]]);
    const second = await service.list(asha.id, gym.id, { limit: 2, cursor: first.nextCursor! });
    expect([second.items.map((i) => i.broadcastId), second.nextCursor]).toEqual([[ids[0]], null]);
    const foreign = await service.create(otherOwner.id, other.id, dto());
    for (const cursor of [foreign.broadcastId, '00000000-0000-4000-8000-000000000000']) {
      expect(await failure(service.list(asha.id, gym.id, { limit: 2, cursor }))).toEqual({ status: 400, code: 'VALIDATION_FAILED' });
    }
  });

  it('is refused to people outside the gym and works in read-only and suspended gyms', async () => {
    const { db, gym, sub, owner, otherOwner, asha, service } = setup();
    await service.create(owner.id, gym.id, dto());
    expect(await failure(service.list(otherOwner.id, gym.id, { limit: 50 }))).toEqual({ status: 404, code: 'GYM_NOT_FOUND' });
    sub.status = 'READ_ONLY';
    gym.status = 'SUSPENDED';
    expect((await service.list(asha.id, gym.id, { limit: 50 })).items).toHaveLength(1);
    expect(db.state.audits.filter((a) => a.action !== 'broadcast.created')).toHaveLength(0);
  });
});

describe('unpin (B3) and delete (B4)', () => {
  it('unpins a current pin once and audits it with empty metadata', async () => {
    const { db, gym, owner, service, audits } = setup();
    const b = await service.create(owner.id, gym.id, pinned());
    const view = await service.unpin(owner.id, gym.id, b.broadcastId, '10.0.0.2');
    expect(view).toMatchObject({ broadcastId: b.broadcastId, isPinned: false, pinnedUntil: null });
    expect(db.state.broadcasts[0]).toMatchObject({ isPinned: false, pinnedUntil: null });
    expect(audits('broadcast.unpinned')).toEqual([
      { id: audits('broadcast.unpinned')[0]!.id, actorId: owner.id, gymId: gym.id, action: 'broadcast.unpinned', entityType: 'broadcast', entityId: b.broadcastId, metadata: {}, ip: '10.0.0.2', createdAt: NOW },
    ]);
    expect(await failure(service.unpin(owner.id, gym.id, b.broadcastId))).toEqual({ status: 409, code: 'BROADCAST_NOT_PINNED' });
    const plain = await service.create(owner.id, gym.id, dto());
    expect(await failure(service.unpin(owner.id, gym.id, plain.broadcastId))).toEqual({ status: 409, code: 'BROADCAST_NOT_PINNED' });
    const expiring = await service.create(owner.id, gym.id, pinned(1));
    vi.setSystemTime(at('2026-12-04T18:30:00.000Z'));
    expect(await failure(service.unpin(owner.id, gym.id, expiring.broadcastId))).toEqual({ status: 409, code: 'BROADCAST_NOT_PINNED' });
    expect(audits('broadcast.unpinned')).toHaveLength(1);
  });

  it('deletes once, audits with empty metadata and keeps the creation audit', async () => {
    const { db, gym, owner, service, audits } = setup();
    const b = await service.create(owner.id, gym.id, pinned());
    expect(await service.remove(owner.id, gym.id, b.broadcastId, '10.0.0.3')).toBeUndefined();
    expect(db.state.broadcasts).toHaveLength(0);
    expect(audits('broadcast.deleted')).toEqual([
      { id: audits('broadcast.deleted')[0]!.id, actorId: owner.id, gymId: gym.id, action: 'broadcast.deleted', entityType: 'broadcast', entityId: b.broadcastId, metadata: {}, ip: '10.0.0.3', createdAt: NOW },
    ]);
    expect(audits('broadcast.created')).toHaveLength(1);
    expect(await failure(service.remove(owner.id, gym.id, b.broadcastId))).toEqual({ status: 404, code: 'BROADCAST_NOT_FOUND' });
    expect(await failure(service.unpin(owner.id, gym.id, b.broadcastId))).toEqual({ status: 404, code: 'BROADCAST_NOT_FOUND' });
  });

  it('only finds broadcasts of this gym and refuses non-owners and non-writable gyms', async () => {
    const { db, gym, sub, other, owner, otherOwner, trainer, asha, service } = setup();
    const b = await service.create(owner.id, gym.id, pinned());
    const foreign = await service.create(otherOwner.id, other.id, pinned());
    for (const id of [foreign.broadcastId, 'not-a-uuid', '00000000-0000-4000-8000-000000000000']) {
      expect(await failure(service.unpin(owner.id, gym.id, id))).toEqual({ status: 404, code: 'BROADCAST_NOT_FOUND' });
      expect(await failure(service.remove(owner.id, gym.id, id))).toEqual({ status: 404, code: 'BROADCAST_NOT_FOUND' });
    }
    for (const userId of [trainer.id, asha.id]) {
      expect(await failure(service.unpin(userId, gym.id, b.broadcastId))).toEqual({ status: 403, code: 'GYM_FORBIDDEN' });
      expect(await failure(service.remove(userId, gym.id, b.broadcastId))).toEqual({ status: 403, code: 'GYM_FORBIDDEN' });
    }
    sub.status = 'READ_ONLY';
    expect(await failure(service.unpin(owner.id, gym.id, b.broadcastId))).toEqual({ status: 403, code: 'GYM_READ_ONLY' });
    expect(await failure(service.remove(owner.id, gym.id, b.broadcastId))).toEqual({ status: 403, code: 'GYM_READ_ONLY' });
    gym.status = 'SUSPENDED';
    expect(await failure(service.remove(owner.id, gym.id, b.broadcastId))).toEqual({ status: 403, code: 'GYM_SUSPENDED' });
    expect(db.state.broadcasts).toHaveLength(2);
    expect(db.state.audits.filter((a) => a.action !== 'broadcast.created')).toHaveLength(0);
  });

  it('rolls back an unpin or delete whose audit row cannot be written', async () => {
    const { db, gym, owner, service } = setup();
    const b = await service.create(owner.id, gym.id, pinned());
    db.control.failAuditAction = 'broadcast.unpinned';
    await expect(service.unpin(owner.id, gym.id, b.broadcastId)).rejects.toThrow('audit insert failed');
    expect(db.state.broadcasts[0]).toMatchObject({ isPinned: true });
    db.control.failAuditAction = 'broadcast.deleted';
    await expect(service.remove(owner.id, gym.id, b.broadcastId)).rejects.toThrow('audit insert failed');
    expect(db.state.broadcasts).toHaveLength(1);
  });
});
