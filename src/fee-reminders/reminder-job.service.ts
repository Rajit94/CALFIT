import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { istDateString } from '../common/profile/age.js';
import type { Env } from '../config/env.schema.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ReminderAvailabilityService } from './reminder-availability.service.js';
import type { RemindersUnavailableReason } from './reminder-constants.js';
import {
  FEE_REMINDERS_CRON,
  FEE_REMINDERS_FIRST_IST_HOUR,
  FEE_REMINDERS_LAST_IST_HOUR,
  FEE_REMINDERS_LEASE_NAME,
  FEE_REMINDERS_LEASE_TTL_MS,
  FEE_REMINDERS_TIME_ZONE,
  JOB_RETRY_DELAYS_MS,
  TRANSIENT_DB_ERROR_CODES,
} from './reminder-constants.js';
import { LeaseLostError, acquireLease, leaseGuard, releaseLease, renewLease } from './reminder-lease.js';
import { ReminderQueueService } from './reminder-queue.service.js';
import { recoverReminders } from './reminder-recovery.js';
import type { RecoveryResult } from './reminder-recovery.js';
import { ReminderSendService } from './reminder-send.service.js';

// Step 7: the only part of fee reminders that runs by itself. Every 15 minutes from 10:00 to 19:45 IST, one tick:
//   1. FEE_REMINDERS_JOB_ENABLED, read fresh: anything but true and the tick does nothing;
//   2. the job lease (job_locks): held by another instance, and the tick does nothing;
//   3. approved templates and a configured provider, checked once: unavailable, and nothing is queued or sent;
//   4. recovery: stale SENDING -> UNKNOWN_OUTCOME, earlier days' QUEUED -> EXPIRED;
//   5. every gym with reminders on, in id order: queue (once per IST day), then send, then renew the lease. One gym's
//      failure is logged and the next gym goes on; a lost lease stops the tick;
//   6. release the lease.
// The queue and the sender check the lease (FOR SHARE) first in every transaction. Logs hold counts, gym ids and
// error names only.

export type TickResult =
  | { status: 'DISABLED' | 'OUTSIDE_WINDOW' | 'LEASE_HELD' }
  | { status: 'UNAVAILABLE'; reason: RemindersUnavailableReason }
  | { status: 'DONE' | 'LEASE_LOST'; gyms: number; failedGyms: number; recovered: RecoveryResult };

export interface TickOptions {
  sleep?: (ms: number) => Promise<void>; // waits between attempts; tests pass an instant one
  clock?: () => Date; // the real time, for staleness; defaults to now
}

const IST_OFFSET_MS = 330 * 60_000;
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

@Injectable()
export class ReminderJobService {
  private readonly logger = new Logger(ReminderJobService.name);
  private readonly holder = randomUUID(); // this process

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly availability: ReminderAvailabilityService,
    private readonly queue: ReminderQueueService,
    private readonly sender: ReminderSendService,
  ) {}

  @Cron(FEE_REMINDERS_CRON, { name: 'fee-reminders', timeZone: FEE_REMINDERS_TIME_ZONE, waitForCompletion: true })
  async onSchedule(): Promise<void> {
    try {
      const result = await this.tick(new Date());
      if (result.status !== 'DISABLED') this.logger.log(`Fee reminder tick: ${JSON.stringify(result)}`);
    } catch (error) {
      this.logger.error(`Fee reminder tick failed: ${errorName(error)}`);
    }
  }

  async tick(now: Date, options: TickOptions = {}): Promise<TickResult> {
    if (!this.enabled()) return { status: 'DISABLED' };
    if (!withinWindow(now)) return { status: 'OUTSIDE_WINDOW' };
    const sleep = options.sleep ?? defaultSleep;
    const clock = options.clock ?? (() => new Date());

    const lease = await acquireLease(this.prisma, FEE_REMINDERS_LEASE_NAME, this.holder, FEE_REMINDERS_LEASE_TTL_MS);
    if (!lease) return { status: 'LEASE_HELD' };
    const guard = leaseGuard(lease);
    const today = istDateString(now);
    let gyms = 0;
    let failedGyms = 0;
    let recovered: RecoveryResult = { unknown: 0, expired: 0 };

    try {
      const availability = await this.availability.check();
      if (!availability.available) return { status: 'UNAVAILABLE', reason: availability.reason };
      const { templates } = availability;

      recovered = await withRetry(() => recoverReminders(this.prisma, { today, clock, guard }), sleep);

      const enabled = await this.prisma.gymReminderSettings.findMany({
        where: { whatsappEnabled: true },
        select: { gymId: true },
        orderBy: { gymId: 'asc' },
      });
      for (const { gymId } of enabled) {
        gyms += 1;
        try {
          await withRetry(() => this.queue.queueForGym(gymId, { now, templates, guard }), sleep);
          await withRetry(() => this.sender.sendForGym(gymId, { now, templates, guard, sleep }), sleep);
        } catch (error) {
          if (error instanceof LeaseLostError) throw error;
          failedGyms += 1;
          this.logger.warn(`Fee reminders failed for gym ${gymId}: ${errorName(error)}`);
        }
        if (!(await renewLease(this.prisma, lease, FEE_REMINDERS_LEASE_TTL_MS))) throw new LeaseLostError();
      }
      return { status: 'DONE', gyms, failedGyms, recovered };
    } catch (error) {
      if (!(error instanceof LeaseLostError)) throw error;
      this.logger.warn('Fee reminder lease lost; the tick stopped');
      return { status: 'LEASE_LOST', gyms, failedGyms, recovered };
    } finally {
      await releaseLease(this.prisma, lease);
    }
  }

  private enabled(): boolean {
    return this.config.get('FEE_REMINDERS_JOB_ENABLED', { infer: true }) === true;
  }
}

// 10:00 to 19:59 IST. The cron schedule already keeps to it; this also covers a tick started by hand.
export function withinWindow(now: Date): boolean {
  const hour = new Date(now.getTime() + IST_OFFSET_MS).getUTCHours();
  return hour >= FEE_REMINDERS_FIRST_IST_HOUR && hour <= FEE_REMINDERS_LAST_IST_HOUR;
}

export function isTransientDbError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  const { code } = error;
  return TRANSIENT_DB_ERROR_CODES.some((transient) => transient === code);
}

// Up to three attempts, for transient database errors only.
export async function withRetry<T>(step: () => Promise<T>, sleep: (ms: number) => Promise<void>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await step();
    } catch (error) {
      const delay = JOB_RETRY_DELAYS_MS[attempt];
      if (delay === undefined || !isTransientDbError(error)) throw error;
      await sleep(delay);
    }
  }
}

// The error's class name only: messages can carry data.
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError';
}
