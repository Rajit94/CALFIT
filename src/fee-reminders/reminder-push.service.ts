import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { istDayStart } from '../common/ist-boundaries.js';
import { istDateString } from '../common/profile/age.js';
import type { Env } from '../config/env.schema.js';
import { NotificationsService, toNotificationRow } from '../notifications/notifications.service.js';
import type { NotificationInput } from '../notifications/notifications.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  FEE_REMINDERS_CRON,
  FEE_REMINDERS_LEASE_TTL_MS,
  FEE_REMINDERS_TIME_ZONE,
  FEE_REMINDER_PUSH_LEASE_NAME,
  REMINDER_SUBSCRIPTION_STATUSES,
} from './reminder-constants.js';
import type { FeeReminderType } from './reminder-constants.js';
import { feeNeedsReminder } from './reminder-eligibility.js';
import { withinWindow, withRetry } from './reminder-job.service.js';
import { LeaseLostError, acquireLease, leaseGuard, releaseLease, renewLease } from './reminder-lease.js';
import type { LeaseDb } from './reminder-lease.js';
import { TYPE_RANK } from './reminder-planner.js';
import { REMINDER_QUEUE_TX_OPTIONS, readPlanInput } from './reminder-queue.service.js';
import { reminderSlotFor } from './reminder-schedule.js';
import { formatReminderDate } from './reminder-send.service.js';
import { REMINDER_SETTING_DEFAULTS } from './reminder-settings.service.js';

// In-app and push fee reminders. They do not depend on WhatsApp in any way: not on a provider, approved templates,
// the gym's WhatsApp switch, the member's WhatsApp consent or the monthly allowance. They share the gym's reminder
// schedule (days before, due date, overdue repeats), the 10:00-19:45 IST window and FEE_REMINDERS_JOB_ENABLED.
//
// One reminder per person, gym and IST day: overdue first, then due today, then due soon. Today's FEE_REMINDER
// notifications are the record of what was sent, so later ticks add only what has become due since. The job lease,
// checked inside every gym's transaction, keeps two app instances from both sending.

export type PushTickResult =
  | { status: 'DISABLED' | 'OUTSIDE_WINDOW' | 'LEASE_HELD' }
  | { status: 'DONE' | 'LEASE_LOST'; notified: number; failedGyms: number };

const TITLES: Record<FeeReminderType, string> = {
  FEE_REMINDER_BEFORE: 'Fee due soon',
  FEE_REMINDER_DUE: 'Fee due today',
  FEE_REMINDER_OVERDUE: 'Fee overdue',
};

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

@Injectable()
export class ReminderPushService {
  private readonly logger = new Logger(ReminderPushService.name);
  private readonly holder = randomUUID(); // this process

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly notifications: NotificationsService,
  ) {}

  @Cron(FEE_REMINDERS_CRON, { name: 'fee-reminder-push', timeZone: FEE_REMINDERS_TIME_ZONE, waitForCompletion: true })
  async onSchedule(): Promise<void> {
    try {
      const result = await this.tick(new Date());
      if (result.status !== 'DISABLED') this.logger.log(`Fee reminder push tick: ${JSON.stringify(result)}`);
    } catch (error) {
      this.logger.error(`Fee reminder push tick failed: ${errorName(error)}`);
    }
  }

  async tick(now: Date): Promise<PushTickResult> {
    if (this.config.get('FEE_REMINDERS_JOB_ENABLED', { infer: true }) !== true) return { status: 'DISABLED' };
    if (!withinWindow(now)) return { status: 'OUTSIDE_WINDOW' };
    const lease = await acquireLease(this.prisma, FEE_REMINDER_PUSH_LEASE_NAME, this.holder, FEE_REMINDERS_LEASE_TTL_MS);
    if (!lease) return { status: 'LEASE_HELD' };

    const guard = leaseGuard(lease);
    let notified = 0;
    let failedGyms = 0;
    try {
      const gyms = await this.prisma.gym.findMany({ where: { status: 'ACTIVE' }, select: { id: true }, orderBy: { id: 'asc' } });
      for (const { id } of gyms) {
        try {
          notified += await withRetry(() => this.notifyGym(id, now, guard), defaultSleep);
        } catch (error) {
          if (error instanceof LeaseLostError) throw error;
          failedGyms += 1;
          this.logger.warn(`Fee reminder push failed for gym ${id}: ${errorName(error)}`);
        }
        if (!(await renewLease(this.prisma, lease, FEE_REMINDERS_LEASE_TTL_MS))) throw new LeaseLostError();
      }
      return { status: 'DONE', notified, failedGyms };
    } catch (error) {
      if (!(error instanceof LeaseLostError)) throw error;
      this.logger.warn('Fee reminder push lease lost; the tick stopped');
      return { status: 'LEASE_LOST', notified, failedGyms };
    } finally {
      await releaseLease(this.prisma, lease);
    }
  }

  // Stores today's reminders for one gym, then pushes them once the rows are committed. Returns how many.
  async notifyGym(gymId: string, now: Date, guard?: (tx: LeaseDb) => Promise<void>): Promise<number> {
    const today = istDateString(now);
    const items = await this.prisma.$transaction(async (tx): Promise<NotificationInput[]> => {
      if (guard) await guard(tx);
      const { input } = await readPlanInput(tx, gymId, today, REMINDER_SETTING_DEFAULTS, now);
      const allowed = REMINDER_SUBSCRIPTION_STATUSES.some((status) => status === input.gym.subscriptionStatus);
      if (input.gym.status !== 'ACTIVE' || !allowed) return [];

      const due = input.fees
        .flatMap(({ fee, membership, account }) => {
          const slot = feeNeedsReminder(fee, today) ? reminderSlotFor(input.settings, fee.dueDate, today) : null;
          const { userId } = membership;
          if (!slot || userId === null || account?.status !== 'ACTIVE' || account.deletedAt !== null) return [];
          return [{ userId, feeId: fee.id, dueDate: fee.dueDate, type: slot.type }];
        })
        .sort((a, b) => TYPE_RANK[a.type] - TYPE_RANK[b.type] || a.dueDate.localeCompare(b.dueDate) || a.feeId.localeCompare(b.feeId));
      if (due.length === 0) return [];

      const already = await tx.notification.findMany({
        where: { gymId, type: 'FEE_REMINDER', createdAt: { gte: istDayStart(today) }, userId: { in: due.map((d) => d.userId) } },
        select: { userId: true },
      });
      const done = new Set(already.map((row) => row.userId));
      const { name } = await tx.gym.findUniqueOrThrow({ where: { id: gymId }, select: { name: true } });
      const chosen: NotificationInput[] = [];
      for (const { userId, feeId, dueDate, type } of due) {
        if (done.has(userId)) continue;
        done.add(userId);
        const verb = type === 'FEE_REMINDER_OVERDUE' ? 'was' : 'is';
        chosen.push({
          userId,
          gymId,
          type: 'FEE_REMINDER',
          title: TITLES[type],
          // No amount: a push can show on a locked screen.
          body: `Your fee at ${name} ${verb} due on ${formatReminderDate(dueDate)}.`,
          data: { gymId, feeId },
        });
      }
      if (chosen.length > 0) {
        await tx.notification.createMany({ data: chosen.map((item) => ({ ...toNotificationRow(item), createdAt: now })) });
      }
      return chosen;
    }, REMINDER_QUEUE_TX_OPTIONS);

    this.notifications.push(items);
    return items.length;
  }
}

// The error's class name only: messages can carry data.
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError';
}
