import { describe, expect, it, vi } from 'vitest';
import { makeReminderDb } from '../../test/support/fake-reminder-db.js';
import type { Row } from '../../test/support/fake-gym-db.js';
import { WhatsAppSender } from '../whatsapp/whatsapp-sender.js';
import type { WhatsAppProviderName, WhatsAppSendResult, WhatsAppTemplateMessage } from '../whatsapp/whatsapp-sender.js';
import { ReminderQueueService } from './reminder-queue.service.js';
import { FEE_REMINDERS_SENT_ACTION, ReminderSendService, finish, formatReminderDate } from './reminder-send.service.js';

const NOW = new Date('2026-12-04T04:30:00.000Z'); // 10:00 IST, 4 December
const TODAY = '2026-12-04';
const TEMPLATES = {
  FEE_REMINDER_BEFORE: { id: 'tpl-before', name: 'fee_before', language: 'en' },
  FEE_REMINDER_DUE: { id: 'tpl-due', name: 'fee_due', language: 'en' },
  FEE_REMINDER_OVERDUE: { id: 'tpl-overdue', name: 'fee_overdue', language: 'en' },
};
const day = (date: string) => new Date(`${date}T00:00:00.000Z`);

// Records every message, answers from a script (ACCEPTED by default) and fails the test if called inside a transaction.
class FakeSender extends WhatsAppSender {
  readonly provider: WhatsAppProviderName = 'console';
  readonly sent: WhatsAppTemplateMessage[] = [];
  script: Array<WhatsAppSendResult | Error> = [];
  calledInTransaction = false;
  onSend: (() => void) | null = null; // runs while the message is with the "provider"
  constructor(private readonly inTransaction: () => boolean) {
    super();
  }
  isConfigured(): boolean {
    return true;
  }
  async send(message: WhatsAppTemplateMessage): Promise<WhatsAppSendResult> {
    if (this.inTransaction()) this.calledInTransaction = true;
    this.sent.push(message);
    this.onSend?.();
    const next = this.script.shift();
    if (next instanceof Error) throw next;
    return next ?? { outcome: 'ACCEPTED', providerMessageId: `prov-${this.sent.length}` };
  }
}

function setup() {
  const db = makeReminderDb();
  const owner = db.seed.user({ name: 'Owner' });
  const gym = db.seed.gym({ createdById: owner.id, name: 'Iron House' });
  const sub = db.seed.sub({ gymId: gym.id, status: 'TRIAL', monthlyMessageLimit: 1000 });
  const settings = db.seed.settings({ gymId: gym.id, whatsappEnabled: true });
  db.seed.member({ gymId: gym.id, userId: owner.id, role: 'OWNER' });
  const sender = new FakeSender(() => db.control.inTransaction);
  const queueService = new ReminderQueueService(db.prisma as never);
  const service = new ReminderSendService(db.prisma as never, sender);
  const waits: number[] = [];
  const sleep = async (ms: number) => {
    waits.push(ms);
  };

  const member = (over: { user?: Row; member?: Row } = {}) => {
    const user = db.seed.user({
      name: 'Asha Verma',
      status: 'ACTIVE',
      deletedAt: null,
      phoneVerifiedAt: new Date('2026-10-01T00:00:00.000Z'),
      dateOfBirth: day('1995-05-20'),
      ...over.user,
    });
    const membership = db.seed.member({ gymId: gym.id, userId: user.id, role: 'MEMBER', status: 'ACTIVE', whatsappConsent: true, ...over.member });
    return { user, membership };
  };
  const fee = (gymMemberId: string, dueDate: string, over: Row = {}) => db.seed.fee({ gymId: gym.id, gymMemberId, dueDate, ...over });
  const queue = (now: Date = NOW) => queueService.queueForGym(gym.id, { now, templates: TEMPLATES });
  const send = (now: Date = NOW) => service.sendForGym(gym.id, { now, templates: TEMPLATES, sleep });
  const usage = (period = '2026-12') => {
    const row = db.state.usage.find((u) => u.gymId === gym.id && u.period === period);
    return row ? { sentCount: row.sentCount, failedCount: row.failedCount } : null;
  };
  const log = (feeId: string) => db.state.logs.find((l) => l.memberFeeId === feeId);
  const summaries = () => db.state.audits.filter((a) => a.action === FEE_REMINDERS_SENT_ACTION);
  return { db, gym, sub, settings, sender, service, waits, member, fee, queue, send, usage, log, summaries };
}

describe('sending queued reminders', () => {
  it('sends each one with the template values in order, records SENT and keeps the allowance used', async () => {
    const { gym, sender, member, fee, queue, send, usage, log, summaries } = setup();
    const asha = member();
    const due = fee(asha.membership.id, TODAY, { amount: 1500, amountPaid: 400, status: 'PARTIAL' });
    await queue();

    expect(await send()).toEqual({ sent: 1, failed: 0, unknown: 0, cancelled: {} });
    expect(sender.sent).toEqual([
      { to: asha.user.phone, templateName: 'fee_due', language: 'en', parameters: ['Asha Verma', 'Iron House', 'Rs 1100.00', '4 Dec 2026'] },
    ]);
    expect(sender.calledInTransaction).toBe(false);
    expect(log(due.id)).toMatchObject({ status: 'SENT', providerMessageId: 'prov-1', errorCode: null });
    expect(log(due.id)?.sentAt).toBeInstanceOf(Date);
    expect(usage()).toEqual({ sentCount: 1, failedCount: 0 });

    const [summary, ...more] = summaries();
    expect(more).toEqual([]);
    expect(summary).toMatchObject({
      actorId: null,
      gymId: gym.id,
      entityType: 'fee_reminders',
      entityId: gym.id,
      metadata: { date: TODAY, sent: 1, failed: 0, unknown: 0, cancelled: {} },
    });
    const text = JSON.stringify(summary);
    for (const secret of [asha.user.phone, 'Asha', 'Rs 1100.00']) expect(text.includes(secret)).toBe(false);
  });

  it('uses each type\'s own template, sends the oldest first, and falls back to "Member" without a name', async () => {
    const { sender, member, fee, queue, send, log } = setup();
    const late = fee(member({ user: { name: null } }).membership.id, '2026-12-01'); // overdue
    const early = fee(member().membership.id, '2026-12-07'); // 3 days before
    await queue();
    const lateRow = log(late.id);
    if (!lateRow) throw new Error('row expected');
    lateRow.queuedAt = new Date(NOW.getTime() + 1000); // queued after the other one

    await send();
    expect(sender.sent.map((m) => [m.templateName, m.parameters[0], m.parameters[3]])).toEqual([
      ['fee_before', 'Asha Verma', '7 Dec 2026'],
      ['fee_overdue', 'Member', '1 Dec 2026'],
    ]);
    expect(log(early.id)?.status).toBe('SENT');
  });

  it('marks the row SENDING with the claim time in sentAt while the message is with the provider', async () => {
    const { sender, member, fee, queue, send, log } = setup();
    const f = fee(member().membership.id, TODAY);
    await queue();
    let during: unknown[] = [];
    sender.onSend = () => {
      const row = log(f.id);
      during = [row?.status, row?.sentAt instanceof Date];
    };
    await send();
    expect(during).toEqual(['SENDING', true]);
    expect(log(f.id)?.status).toBe('SENT');
  });

  it('sends to the account\'s current verified phone, and updates the row to it', async () => {
    const { sender, member, fee, queue, send, log } = setup();
    const asha = member();
    const f = fee(asha.membership.id, TODAY);
    await queue();
    asha.user.phone = '+919999900001';
    await send();
    expect(sender.sent[0]?.to).toBe('+919999900001');
    expect(log(f.id)?.toPhone).toBe('+919999900001');
  });

  it('touches only this gym\'s QUEUED reminders for the IST day', async () => {
    const { db, gym, sender, member, fee, queue, send } = setup();
    fee(member().membership.id, TODAY);
    await queue();
    const other = db.seed.log({ gymId: 'other-gym', status: 'QUEUED', type: 'FEE_REMINDER_DUE', reminderDate: day(TODAY), queuedAt: NOW });
    const yesterday = db.seed.log({ gymId: gym.id, status: 'QUEUED', type: 'FEE_REMINDER_DUE', reminderDate: day('2026-12-03'), queuedAt: NOW });
    const sending = db.seed.log({ gymId: gym.id, status: 'SENDING', type: 'FEE_REMINDER_DUE', reminderDate: day(TODAY), queuedAt: NOW });
    const receipt = db.seed.log({ gymId: gym.id, status: 'QUEUED', type: 'FEE_RECEIPT', reminderDate: null, queuedAt: NOW });

    expect(await send()).toMatchObject({ sent: 1 });
    expect(sender.sent).toHaveLength(1);
    expect([other.status, yesterday.status, sending.status, receipt.status]).toEqual(['QUEUED', 'QUEUED', 'SENDING', 'QUEUED']);
  });

  it('does nothing, and writes no summary, when nothing is queued', async () => {
    const { db, sender, send, summaries } = setup();
    expect(await send()).toEqual({ sent: 0, failed: 0, unknown: 0, cancelled: {} });
    expect([sender.sent.length, summaries().length, db.state.audits.length]).toEqual([0, 0, 0]);
  });
});

describe('checking again before sending', () => {
  const cases: Array<[string, (s: ReturnType<typeof setup>, m: ReturnType<ReturnType<typeof setup>['member']>, f: Row) => void]> = [
    ['NO_CONSENT', (_s, m) => (m.membership.whatsappConsent = false)],
    ['PHONE_NOT_VERIFIED', (_s, m) => (m.user.phoneVerifiedAt = null)],
    ['ACCOUNT_INACTIVE', (_s, m) => (m.user.status = 'SUSPENDED')],
    ['ACCOUNT_INACTIVE', (_s, m) => (m.user.deletedAt = new Date())],
    ['NO_DATE_OF_BIRTH', (_s, m) => (m.user.dateOfBirth = null)],
    ['UNDER_18', (_s, m) => (m.user.dateOfBirth = day('2010-01-01'))],
    ['NOT_ACTIVE_MEMBER', (_s, m) => (m.membership.status = 'REMOVED')],
    ['NOT_ACTIVE_MEMBER', (s, m) => s.db.state.members.splice(s.db.state.members.indexOf(m.membership), 1)],
    ['NO_ACCOUNT', (_s, m) => (m.membership.userId = null)],
    ['FEE_NOT_DUE', (_s, _m, f) => Object.assign(f, { amountPaid: 1000, status: 'PAID' })],
    ['FEE_NOT_DUE', (_s, _m, f) => (f.status = 'WAIVED')],
    ['FEE_NOT_DUE', (s, _m, f) => s.db.state.fees.splice(s.db.state.fees.indexOf(f), 1)],
    ['GYM_NOT_ENABLED', (s) => (s.settings.whatsappEnabled = false)],
    ['GYM_NOT_ALLOWED', (s) => (s.gym.status = 'SUSPENDED')],
    ['GYM_NOT_ALLOWED', (s) => (s.sub.status = 'READ_ONLY')],
    ['GYM_NOT_ALLOWED', (s) => s.db.state.subs.splice(s.db.state.subs.indexOf(s.sub), 1)],
  ];

  cases.forEach(([reason, change], i) => {
    it(`cancels with CANCELLED_${reason}, returns the allowance and sends nothing (case ${i + 1})`, async () => {
      const s = setup();
      const m = s.member();
      const f = s.fee(m.membership.id, TODAY);
      await s.queue();
      const row = s.log(f.id);
      change(s, m, f);

      expect(await s.send()).toEqual({ sent: 0, failed: 0, unknown: 0, cancelled: { [reason]: 1 } });
      expect(s.sender.sent).toEqual([]);
      expect(row).toMatchObject({ status: 'FAILED', errorCode: `CANCELLED_${reason}` });
      expect(row?.failedAt).toBeInstanceOf(Date);
      expect(s.usage()).toEqual({ sentCount: 0, failedCount: 0 });
      expect(s.summaries()[0]?.metadata).toEqual({ date: TODAY, sent: 0, failed: 0, unknown: 0, cancelled: { [reason]: 1 } });
    });
  });

  it('cancels with CANCELLED_TEMPLATE_CHANGED when the approved template is no longer the queued one', async () => {
    const { gym, sender, member, fee, queue, service, usage, log, waits } = setup();
    const f = fee(member().membership.id, TODAY);
    await queue();
    const templates = { ...TEMPLATES, FEE_REMINDER_DUE: { id: 'tpl-due-v2', name: 'fee_due_v2', language: 'en' } };
    const sleep = async (ms: number) => {
      waits.push(ms);
    };
    expect(await service.sendForGym(gym.id, { now: NOW, templates, sleep })).toMatchObject({ cancelled: { TEMPLATE_CHANGED: 1 } });
    expect(sender.sent).toEqual([]);
    expect(log(f.id)).toMatchObject({ status: 'FAILED', errorCode: 'CANCELLED_TEMPLATE_CHANGED' });
    expect(usage()).toEqual({ sentCount: 0, failedCount: 0 });
  });

  it('cancels one member\'s reminder and still sends the others', async () => {
    const { sender, member, fee, queue, send, usage } = setup();
    const stays = member();
    const leaves = member();
    fee(stays.membership.id, TODAY);
    fee(leaves.membership.id, TODAY);
    await queue();
    leaves.membership.whatsappConsent = false; // withdrawn after queueing
    expect(await send()).toEqual({ sent: 1, failed: 0, unknown: 0, cancelled: { NO_CONSENT: 1 } });
    expect(sender.sent.map((m) => m.to)).toEqual([stays.user.phone]);
    expect(usage()).toEqual({ sentCount: 1, failedCount: 0 });
  });
});

describe('provider outcomes and retries', () => {
  it('retries a retryable rejection after 2 s and then 5 s, and records the success', async () => {
    const { sender, waits, member, fee, queue, send, usage, log } = setup();
    const f = fee(member().membership.id, TODAY);
    await queue();
    sender.script = [
      { outcome: 'REJECTED', errorCode: 'RATE_LIMITED', retryable: true },
      { outcome: 'REJECTED', errorCode: 'PROVIDER_5XX', retryable: true },
    ];
    expect(await send()).toEqual({ sent: 1, failed: 0, unknown: 0, cancelled: {} });
    expect(sender.sent).toHaveLength(3);
    expect(waits).toEqual([2_000, 5_000]);
    expect(log(f.id)).toMatchObject({ status: 'SENT', providerMessageId: 'prov-3' });
    expect(usage()).toEqual({ sentCount: 1, failedCount: 0 });
  });

  it('gives up after three retryable rejections: FAILED, allowance returned, one failure counted', async () => {
    const { sender, waits, member, fee, queue, send, usage, log } = setup();
    const f = fee(member().membership.id, TODAY);
    await queue();
    const busy: WhatsAppSendResult = { outcome: 'REJECTED', errorCode: 'RATE_LIMITED', retryable: true };
    sender.script = [busy, busy, busy];
    expect(await send()).toEqual({ sent: 0, failed: 1, unknown: 0, cancelled: {} });
    expect([sender.sent.length, waits]).toEqual([3, [2_000, 5_000]]);
    expect(log(f.id)).toMatchObject({ status: 'FAILED', errorCode: 'RATE_LIMITED', sentAt: null });
    expect(usage()).toEqual({ sentCount: 0, failedCount: 1 });
  });

  it('does not retry a rejection that is not retryable', async () => {
    const { sender, waits, member, fee, queue, send, usage, log } = setup();
    const f = fee(member().membership.id, TODAY);
    await queue();
    sender.script = [{ outcome: 'REJECTED', errorCode: 'INVALID_NUMBER', retryable: false }];
    expect(await send()).toEqual({ sent: 0, failed: 1, unknown: 0, cancelled: {} });
    expect([sender.sent.length, waits]).toEqual([1, []]);
    expect(log(f.id)).toMatchObject({ status: 'FAILED', errorCode: 'INVALID_NUMBER', sentAt: null });
    expect(usage()).toEqual({ sentCount: 0, failedCount: 1 });
  });

  it('never resends an UNKNOWN outcome, and keeps its allowance used', async () => {
    const { sender, waits, member, fee, queue, send, usage, log } = setup();
    const f = fee(member().membership.id, TODAY);
    await queue();
    sender.script = [{ outcome: 'UNKNOWN', errorCode: 'TIMEOUT' }];
    expect(await send()).toEqual({ sent: 0, failed: 0, unknown: 1, cancelled: {} });
    expect([sender.sent.length, waits]).toEqual([1, []]);
    expect(log(f.id)).toMatchObject({ status: 'FAILED', errorCode: 'UNKNOWN_OUTCOME', errorMessage: 'TIMEOUT', sentAt: null });
    expect(usage()).toEqual({ sentCount: 1, failedCount: 1 });
  });

  it('treats an exception from the sender as an unknown outcome', async () => {
    const { sender, member, fee, queue, send, usage, log } = setup();
    const f = fee(member().membership.id, TODAY);
    await queue();
    sender.script = [new Error('socket hang up')];
    expect(await send()).toEqual({ sent: 0, failed: 0, unknown: 1, cancelled: {} });
    expect(sender.sent).toHaveLength(1);
    expect(log(f.id)).toMatchObject({ status: 'FAILED', errorCode: 'UNKNOWN_OUTCOME', errorMessage: 'SENDER_EXCEPTION' });
    expect(usage()).toEqual({ sentCount: 1, failedCount: 1 });
  });
});

describe('claiming and finishing', () => {
  it('claims nothing and sends nothing when the guard refuses', async () => {
    const { db, gym, sender, member, fee, queue, service, log } = setup();
    const f = fee(member().membership.id, TODAY);
    await queue();
    const calls = db.control.rawCalls.length;
    const refused = service.sendForGym(gym.id, {
      now: NOW,
      templates: TEMPLATES,
      guard: async () => {
        throw new Error('lease lost');
      },
    });
    await expect(refused).rejects.toThrow('lease lost');
    expect([sender.sent.length, log(f.id)?.status, db.control.rawCalls.length]).toEqual([0, 'QUEUED', calls]);
  });

  it('runs the guard and takes the reminder lock in every claim, never the gyms row', async () => {
    const { db, gym, member, fee, queue, service } = setup();
    fee(member().membership.id, TODAY);
    fee(member().membership.id, TODAY);
    await queue();
    db.control.rawCalls.length = 0;
    let guards = 0;
    await service.sendForGym(gym.id, {
      now: NOW,
      templates: TEMPLATES,
      sleep: async () => undefined,
      guard: async () => {
        guards += 1;
      },
    });
    expect(guards).toBe(3); // two claims and the final empty look
    expect(db.control.rawCalls.filter((c) => c.includes('FROM "gym_reminder_settings"') && c.includes('FOR UPDATE'))).toHaveLength(3);
    expect(db.control.rawCalls.some((c) => c.includes('"gyms"'))).toBe(false);
  });

  it('changes nothing when the row is no longer SENDING when the outcome arrives', async () => {
    const { db, member, fee, queue, usage, log, gym } = setup();
    const f = fee(member().membership.id, TODAY);
    await queue();
    const row = log(f.id);
    if (!row) throw new Error('row expected');
    row.status = 'FAILED'; // e.g. already settled by recovery
    const result = await finish(db.models as never, gym.id, row.id, '2026-12', { outcome: 'REJECTED', errorCode: 'X', retryable: false });
    expect(result).toBe('ALREADY_FINISHED');
    expect(usage()).toEqual({ sentCount: 1, failedCount: 0 });
  });

  it('adjusts the month the allowance was reserved in, even when the outcome arrives in the next month', async () => {
    const { sender, member, fee, queue, service, gym, usage } = setup();
    fee(member().membership.id, '2026-12-31');
    const lastDay = new Date('2026-12-31T04:30:00.000Z'); // 10:00 IST, 31 December
    await queue(lastDay);
    sender.script = [{ outcome: 'REJECTED', errorCode: 'INVALID_NUMBER', retryable: false }];
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T18:45:00.000Z')); // the clock says 00:15 IST, 1 January
    try {
      await service.sendForGym(gym.id, { now: lastDay, templates: TEMPLATES, sleep: async () => undefined });
    } finally {
      vi.useRealTimers();
    }
    expect(usage('2026-12')).toEqual({ sentCount: 0, failedCount: 1 });
    expect(usage('2027-01')).toBeNull();
  });

  it('formats due dates with fixed English month names', () => {
    expect(['2026-12-04', '2027-01-31', '2028-02-29'].map(formatReminderDate)).toEqual(['4 Dec 2026', '31 Jan 2027', '29 Feb 2028']);
    expect(() => formatReminderDate('2026-02-30')).toThrow('Invalid date');
  });
});
