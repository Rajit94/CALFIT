import { Injectable } from '@nestjs/common';
import { addDays } from '../common/date-only.js';
import { istDayStart } from '../common/ist-boundaries.js';
import { istDateString } from '../common/profile/age.js';
import { GymAccessService } from '../gyms/gym-access.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ReminderAvailabilityService } from './reminder-availability.service.js';
import { REMINDER_SKIP_REASONS } from './reminder-constants.js';
import type { FeeReminderType, ReminderSkipReason, RemindersUnavailableReason } from './reminder-constants.js';
import { planReminders } from './reminder-planner.js';
import { FEE_REMINDERS_QUEUED_ACTION, readPlanInput } from './reminder-queue.service.js';
import { REMINDER_SETTING_DEFAULTS } from './reminder-settings.service.js';

// What today's (IST) reminder run would do for a gym, as counts only: the same reads and the same planner as the
// queue, without its lock and without writing anything (a missing settings row reads as the defaults and is not
// created). While reminders are off it plans as if they were on, so the owner can see what turning them on would do;
// whatsappEnabled says whether they are. Allowed in read-only and suspended gyms, like every other owner read.

export interface ReminderPreview {
  date: string;
  whatsappEnabled: boolean;
  available: boolean;
  unavailableReason: RemindersUnavailableReason | null;
  queuedToday: boolean; // today's run has already queued this gym's reminders
  wouldQueue: number;
  byType: Record<FeeReminderType, number>;
  skipped: Partial<Record<ReminderSkipReason, number>>;
  usage: { month: string; limit: number; used: number; remaining: number };
}

@Injectable()
export class ReminderPreviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: GymAccessService,
    private readonly availability: ReminderAvailabilityService,
  ) {}

  async preview(ownerId: string, gymId: string): Promise<ReminderPreview> {
    await this.access.requireOwner(ownerId, gymId);
    const today = istDateString();

    const { input, limit, used } = await readPlanInput(this.prisma, gymId, today, REMINDER_SETTING_DEFAULTS);
    const plan = planReminders({ ...input, gym: { ...input.gym, whatsappEnabled: true } });
    const availability = await this.availability.check();
    const queued = await this.prisma.auditLog.findFirst({
      where: {
        gymId,
        action: FEE_REMINDERS_QUEUED_ACTION,
        createdAt: { gte: istDayStart(today), lt: istDayStart(addDays(today, 1)) },
      },
      select: { id: true },
    });

    const byType: Record<FeeReminderType, number> = { FEE_REMINDER_BEFORE: 0, FEE_REMINDER_DUE: 0, FEE_REMINDER_OVERDUE: 0 };
    for (const reminder of plan.toQueue) byType[reminder.type] += 1;
    const skipped: Partial<Record<ReminderSkipReason, number>> = {};
    for (const reason of REMINDER_SKIP_REASONS) if (plan.skipped[reason] > 0) skipped[reason] = plan.skipped[reason];

    return {
      date: today,
      whatsappEnabled: input.gym.whatsappEnabled,
      available: availability.available,
      unavailableReason: availability.available ? null : availability.reason,
      queuedToday: queued !== null,
      wouldQueue: plan.toQueue.length,
      byType,
      skipped,
      usage: { month: today.slice(0, 7), limit, used, remaining: Math.max(0, limit - used) },
    };
  }
}
