import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { failure } from '../../test/support/failure.js';
import { makeReminderDb } from '../../test/support/fake-reminder-db.js';
import { GymAccessService } from '../gyms/gym-access.service.js';
import type { ReminderAvailability } from './reminder-availability.service.js';
import { REMINDER_SETTING_DEFAULTS, ReminderSettingsService, changedSettings } from './reminder-settings.service.js';

const NOW = new Date('2026-12-04T06:00:00.000Z'); // 11:30 IST
const AVAILABLE: ReminderAvailability = {
  available: true,
  templates: {
    FEE_REMINDER_BEFORE: { id: 't1', name: 'before', language: 'en' },
    FEE_REMINDER_DUE: { id: 't2', name: 'due', language: 'en' },
    FEE_REMINDER_OVERDUE: { id: 't3', name: 'overdue', language: 'en' },
  },
};

function setup() {
  const db = makeReminderDb();
  const owner = db.seed.user({ name: 'Owner' });
  const trainer = db.seed.user({ name: 'Coach' });
  const member = db.seed.user({ name: 'Asha' });
  const gym = db.seed.gym({ createdById: owner.id });
  const sub = db.seed.sub({ gymId: gym.id, status: 'TRIAL', monthlyMessageLimit: 1000 });
  const settings = db.seed.settings({ gymId: gym.id });
  db.seed.member({ gymId: gym.id, userId: owner.id, role: 'OWNER' });
  db.seed.member({ gymId: gym.id, userId: trainer.id, role: 'TRAINER' });
  db.seed.member({ gymId: gym.id, userId: member.id, role: 'MEMBER' });
  let availability: ReminderAvailability = AVAILABLE;
  const checker = { check: vi.fn(async () => availability) };
  const service = new ReminderSettingsService(db.prisma as never, new GymAccessService(db.prisma as never), checker as never);
  const setAvailability = (value: ReminderAvailability) => {
    availability = value;
  };
  const audits = () => db.state.audits.map(({ id: _id, createdAt: _at, ...rest }) => rest);
  return { db, gym, sub, settings, owner, trainer, member, service, checker, setAvailability, audits };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('reading settings', () => {
  it('shows the settings, availability and this IST month\'s usage', async () => {
    const { db, gym, owner, service } = setup();
    db.seed.usage({ gymId: gym.id, period: '2026-12', sentCount: 40, failedCount: 3 });
    db.seed.usage({ gymId: gym.id, period: '2026-11', sentCount: 999, failedCount: 9 });
    expect(await service.get(owner.id, gym.id)).toEqual({
      ...REMINDER_SETTING_DEFAULTS,
      available: true,
      unavailableReason: null,
      usage: { month: '2026-12', limit: 1000, used: 40, failed: 3, remaining: 960 },
    });
  });

  it('reports why reminders are unavailable', async () => {
    const { gym, owner, service, setAvailability } = setup();
    for (const reason of ['PROVIDER_UNAVAILABLE', 'TEMPLATES_NOT_APPROVED', 'TEMPLATES_AMBIGUOUS'] as const) {
      setAvailability({ available: false, reason });
      expect(await service.get(owner.id, gym.id)).toMatchObject({ available: false, unavailableReason: reason });
    }
  });

  it('handles no usage row, usage above the limit, a missing settings row and the IST month boundary', async () => {
    const { db, gym, owner, service, settings } = setup();
    expect((await service.get(owner.id, gym.id)).usage).toEqual({ month: '2026-12', limit: 1000, used: 0, failed: 0, remaining: 1000 });
    db.seed.usage({ gymId: gym.id, period: '2026-12', sentCount: 1005 });
    expect((await service.get(owner.id, gym.id)).usage.remaining).toBe(0);
    db.state.settings.splice(db.state.settings.indexOf(settings), 1);
    expect(await service.get(owner.id, gym.id)).toMatchObject(REMINDER_SETTING_DEFAULTS);
    vi.setSystemTime(new Date('2026-12-31T18:30:00.000Z')); // 00:00 IST, 1 January
    expect((await service.get(owner.id, gym.id)).usage.month).toBe('2027-01');
  });

  it('never shows sendReceipts or any other column', async () => {
    const { gym, owner, service } = setup();
    expect(Object.keys(await service.get(owner.id, gym.id)).sort()).toEqual([
      'available', 'maxOverdueReminders', 'overdueRepeatEveryDays', 'remindBeforeDays', 'remindOnDueDate',
      'remindWhenOverdue', 'unavailableReason', 'usage', 'whatsappEnabled',
    ]);
  });
});

describe('changing the schedule', () => {
  it('saves and audits only the fields that change, under the gym lock', async () => {
    const { db, gym, owner, service, audits } = setup();
    const view = await service.update(owner.id, gym.id, { remindBeforeDays: 1, remindOnDueDate: true, maxOverdueReminders: 5 }, '10.0.0.1');
    expect(view).toMatchObject({ remindBeforeDays: 1, remindOnDueDate: true, maxOverdueReminders: 5, whatsappEnabled: false });
    expect(audits()).toEqual([
      {
        actorId: owner.id, gymId: gym.id, action: 'reminder_settings.updated', entityType: 'reminder_settings', entityId: gym.id,
        metadata: { changes: { remindBeforeDays: 1, maxOverdueReminders: 5 } }, ip: '10.0.0.1',
      },
    ]);
    expect(db.control.rawCalls.some((c) => c.includes('FROM "gym_reminder_settings"') && c.includes('FOR UPDATE'))).toBe(true);
  });

  it('locks the reminder settings row, creating it first if needed, and never the gyms row', async () => {
    const { db, gym, owner, service, settings } = setup();
    db.state.settings.splice(db.state.settings.indexOf(settings), 1);
    await service.update(owner.id, gym.id, { remindBeforeDays: 2 });
    await service.enable(owner.id, gym.id);
    await service.disable(owner.id, gym.id);
    const calls = db.control.rawCalls;
    expect(calls.filter((c) => c.includes('INSERT INTO "gym_reminder_settings"') && c.includes('ON CONFLICT'))).toHaveLength(3);
    expect(calls.filter((c) => c.includes('FROM "gym_reminder_settings"') && c.includes('FOR UPDATE'))).toHaveLength(3);
    expect(calls.some((c) => c.includes('"gyms"'))).toBe(false);
    // Create-if-missing comes before the lock, every time.
    for (let i = 0; i < calls.length; i += 2) {
      expect([calls[i]?.includes('INSERT INTO'), calls[i + 1]?.includes('FOR UPDATE')]).toEqual([true, true]);
    }
    expect(db.state.settings.filter((s) => s.gymId === gym.id)).toHaveLength(1);
  });

  it('writes and audits nothing when nothing changes', async () => {
    const { db, gym, owner, service } = setup();
    await service.update(owner.id, gym.id, { remindBeforeDays: 3, remindOnDueDate: true });
    expect(db.state.audits).toHaveLength(0);
  });

  it('creates the settings row if it is missing', async () => {
    const { db, gym, owner, service, settings } = setup();
    db.state.settings.splice(db.state.settings.indexOf(settings), 1);
    await service.update(owner.id, gym.id, { overdueRepeatEveryDays: 7 });
    expect(db.state.settings.find((s) => s.gymId === gym.id)).toMatchObject({ overdueRepeatEveryDays: 7, whatsappEnabled: false });
  });

  it('rolls the change back when the audit row cannot be written', async () => {
    const { db, gym, owner, service, settings } = setup();
    db.control.failAuditAction = 'reminder_settings.updated';
    await expect(service.update(owner.id, gym.id, { remindBeforeDays: 5 })).rejects.toThrow('audit insert failed');
    expect(settings.remindBeforeDays).toBe(3);
    expect(db.state.audits).toHaveLength(0);
  });

  it('works out the changed fields', () => {
    expect(changedSettings(REMINDER_SETTING_DEFAULTS, {})).toEqual({});
    expect(changedSettings(REMINDER_SETTING_DEFAULTS, { remindWhenOverdue: false, overdueRepeatEveryDays: 3 })).toEqual({ remindWhenOverdue: false });
  });
});

describe('turning reminders on and off', () => {
  it('enables when available, with an exact audit, and does nothing when already on', async () => {
    const { db, gym, owner, service, audits, checker } = setup();
    const view = await service.enable(owner.id, gym.id, '10.0.0.2');
    expect(view.whatsappEnabled).toBe(true);
    expect(db.state.settings[0]).toMatchObject({ whatsappEnabled: true });
    expect(audits()).toEqual([
      { actorId: owner.id, gymId: gym.id, action: 'reminder_settings.enabled', entityType: 'reminder_settings', entityId: gym.id, metadata: {}, ip: '10.0.0.2' },
    ]);
    await service.enable(owner.id, gym.id);
    expect(db.state.audits).toHaveLength(1);
    expect(checker.check).toHaveBeenCalled();
  });

  it('refuses to enable with a 409 for each reason, even when already on', async () => {
    const { db, gym, owner, service, setAvailability, settings } = setup();
    const codes = {
      PROVIDER_UNAVAILABLE: 'WHATSAPP_PROVIDER_UNAVAILABLE',
      TEMPLATES_NOT_APPROVED: 'WHATSAPP_TEMPLATES_NOT_APPROVED',
      TEMPLATES_AMBIGUOUS: 'WHATSAPP_TEMPLATES_AMBIGUOUS',
    } as const;
    for (const [reason, code] of Object.entries(codes) as Array<[keyof typeof codes, string]>) {
      setAvailability({ available: false, reason });
      expect(await failure(service.enable(owner.id, gym.id))).toEqual({ status: 409, code });
    }
    expect([settings.whatsappEnabled, db.state.audits.length]).toEqual([false, 0]);
    settings.whatsappEnabled = true;
    expect(await failure(service.enable(owner.id, gym.id))).toEqual({ status: 409, code: 'WHATSAPP_TEMPLATES_AMBIGUOUS' });
  });

  it('disables with an exact audit, does nothing when already off, and rolls back a failed audit', async () => {
    const { db, gym, owner, service, audits, settings } = setup();
    await service.disable(owner.id, gym.id);
    expect(db.state.audits).toHaveLength(0);
    settings.whatsappEnabled = true;
    db.control.failAuditAction = 'reminder_settings.disabled';
    await expect(service.disable(owner.id, gym.id)).rejects.toThrow('audit insert failed');
    expect(settings.whatsappEnabled).toBe(true);
    db.control.failAuditAction = null;
    expect((await service.disable(owner.id, gym.id, '10.0.0.3')).whatsappEnabled).toBe(false);
    expect(audits()).toEqual([
      { actorId: owner.id, gymId: gym.id, action: 'reminder_settings.disabled', entityType: 'reminder_settings', entityId: gym.id, metadata: {}, ip: '10.0.0.3' },
    ]);
  });
});

describe('access', () => {
  it('is for the owner only', async () => {
    const { db, gym, owner, trainer, member, service } = setup();
    const calls = (userId: string, gymId = gym.id) => [
      service.get(userId, gymId),
      service.update(userId, gymId, { remindBeforeDays: 1 }),
      service.enable(userId, gymId),
      service.disable(userId, gymId),
    ];
    for (const call of [...calls(trainer.id), ...calls(member.id)]) expect(await failure(call)).toEqual({ status: 403, code: 'GYM_FORBIDDEN' });
    for (const call of [...calls(db.seed.user().id), ...calls(owner.id, 'not-a-uuid')]) {
      expect(await failure(call)).toEqual({ status: 404, code: 'GYM_NOT_FOUND' });
    }
    expect(db.state.audits).toHaveLength(0);
  });

  it('allows reading and disabling, but not changing or enabling, in read-only and suspended gyms', async () => {
    const { db, gym, sub, owner, service, settings } = setup();
    settings.whatsappEnabled = true;
    for (const [state, code] of [
      [() => (sub.status = 'READ_ONLY'), 'GYM_READ_ONLY'],
      [() => (gym.status = 'SUSPENDED'), 'GYM_SUSPENDED'],
    ] as const) {
      state();
      expect(await failure(service.update(owner.id, gym.id, { remindBeforeDays: 1 }))).toEqual({ status: 403, code });
      expect(await failure(service.enable(owner.id, gym.id))).toEqual({ status: 403, code });
      expect((await service.get(owner.id, gym.id)).whatsappEnabled).toBe(true);
    }
    expect((await service.disable(owner.id, gym.id)).whatsappEnabled).toBe(false);
    expect(db.state.audits.map((a) => a.action)).toEqual(['reminder_settings.disabled']);
  });
});
