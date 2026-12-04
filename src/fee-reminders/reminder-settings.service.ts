import { Injectable } from '@nestjs/common';
import { istDateString } from '../common/profile/age.js';
import { GymAccessService } from '../gyms/gym-access.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ReminderAvailabilityService } from './reminder-availability.service.js';
import type { RemindersUnavailableReason } from './reminder-constants.js';
import { remindersUnavailable } from './reminder-errors.js';
import type { UpdateReminderSettingsDto } from './reminder-settings.schemas.js';

// The owner's WhatsApp fee reminder settings. Reads work in read-only and suspended gyms, and so does turning
// reminders off; changing the schedule and turning reminders on need a writable gym. Every write holds the gym
// row lock (as broadcasts and the reminder queue do), so a reminder run sees the settings wholly before or after a
// change, and its audit row records exactly what changed: setting names and new values, never personal data.

export interface ReminderSettings {
  whatsappEnabled: boolean;
  remindBeforeDays: number;
  remindOnDueDate: boolean;
  remindWhenOverdue: boolean;
  overdueRepeatEveryDays: number;
  maxOverdueReminders: number;
}

export interface ReminderSettingsView extends ReminderSettings {
  available: boolean;
  unavailableReason: RemindersUnavailableReason | null;
  usage: { month: string; limit: number; used: number; failed: number; remaining: number };
}

// The database defaults, used when a gym has no settings row (every gym gets one when it is created).
export const REMINDER_SETTING_DEFAULTS: ReminderSettings = {
  whatsappEnabled: false,
  remindBeforeDays: 3,
  remindOnDueDate: true,
  remindWhenOverdue: true,
  overdueRepeatEveryDays: 3,
  maxOverdueReminders: 3,
};

const SETTINGS_SELECT = {
  whatsappEnabled: true,
  remindBeforeDays: true,
  remindOnDueDate: true,
  remindWhenOverdue: true,
  overdueRepeatEveryDays: true,
  maxOverdueReminders: true,
} as const;

// What the helpers below need; a transaction client fits it (the same pattern as StreakDb).
export type ReminderSettingsDb = Pick<PrismaService, 'gymReminderSettings' | 'auditLog' | '$queryRaw'>;

@Injectable()
export class ReminderSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: GymAccessService,
    private readonly availability: ReminderAvailabilityService,
  ) {}

  async get(ownerId: string, gymId: string): Promise<ReminderSettingsView> {
    await this.access.requireOwner(ownerId, gymId);
    return this.view(gymId);
  }

  async update(ownerId: string, gymId: string, dto: UpdateReminderSettingsDto, ip?: string | null): Promise<ReminderSettingsView> {
    this.access.assertWritable(await this.access.requireOwner(ownerId, gymId));
    await this.prisma.$transaction(async (tx) => {
      await lockGym(tx, gymId);
      const current = await currentSettings(tx, gymId);
      const changes = changedSettings(current, dto);
      if (Object.keys(changes).length === 0) return; // nothing changed: nothing written, nothing audited
      await tx.gymReminderSettings.upsert({ where: { gymId }, create: { gymId, ...changes }, update: changes });
      await audit(tx, ownerId, gymId, 'reminder_settings.updated', { changes }, ip);
    });
    return this.view(gymId);
  }

  // Needs a writable gym, a configured provider and approved templates, checked fresh every time.
  async enable(ownerId: string, gymId: string, ip?: string | null): Promise<ReminderSettingsView> {
    this.access.assertWritable(await this.access.requireOwner(ownerId, gymId));
    const availability = await this.availability.check();
    if (!availability.available) throw remindersUnavailable(availability.reason);
    await this.setEnabled(ownerId, gymId, true, ip);
    return this.view(gymId);
  }

  // Always allowed for the owner, like withdrawing consent, including in read-only and suspended gyms.
  async disable(ownerId: string, gymId: string, ip?: string | null): Promise<ReminderSettingsView> {
    await this.access.requireOwner(ownerId, gymId);
    await this.setEnabled(ownerId, gymId, false, ip);
    return this.view(gymId);
  }

  // ---------------------------------------------------------------- internals

  private async setEnabled(ownerId: string, gymId: string, enabled: boolean, ip?: string | null): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lockGym(tx, gymId);
      const current = await currentSettings(tx, gymId);
      if (current.whatsappEnabled === enabled) return; // already so: nothing written, nothing audited
      await tx.gymReminderSettings.upsert({
        where: { gymId },
        create: { gymId, whatsappEnabled: enabled },
        update: { whatsappEnabled: enabled },
      });
      await audit(tx, ownerId, gymId, enabled ? 'reminder_settings.enabled' : 'reminder_settings.disabled', {}, ip);
    });
  }

  private async view(gymId: string): Promise<ReminderSettingsView> {
    const month = istDateString().slice(0, 7);
    const [settings, subscription, usage, availability] = await Promise.all([
      currentSettings(this.prisma, gymId),
      this.prisma.gymSubscription.findUnique({ where: { gymId }, select: { monthlyMessageLimit: true } }),
      this.prisma.gymMessageUsage.findUnique({
        where: { gymId_period: { gymId, period: month } },
        select: { sentCount: true, failedCount: true },
      }),
      this.availability.check(),
    ]);
    const limit = subscription?.monthlyMessageLimit ?? 0;
    const used = usage?.sentCount ?? 0;
    return {
      whatsappEnabled: settings.whatsappEnabled,
      remindBeforeDays: settings.remindBeforeDays,
      remindOnDueDate: settings.remindOnDueDate,
      remindWhenOverdue: settings.remindWhenOverdue,
      overdueRepeatEveryDays: settings.overdueRepeatEveryDays,
      maxOverdueReminders: settings.maxOverdueReminders,
      available: availability.available,
      unavailableReason: availability.available ? null : availability.reason,
      usage: { month, limit, used, failed: usage?.failedCount ?? 0, remaining: Math.max(0, limit - used) },
    };
  }
}

async function lockGym(tx: ReminderSettingsDb, gymId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "gyms" WHERE "id" = ${gymId}::uuid FOR UPDATE`;
}

async function currentSettings(db: Pick<PrismaService, 'gymReminderSettings'>, gymId: string): Promise<ReminderSettings> {
  const row = await db.gymReminderSettings.findUnique({ where: { gymId }, select: SETTINGS_SELECT });
  return row ?? REMINDER_SETTING_DEFAULTS;
}

// Only the fields whose value actually changes.
export function changedSettings(current: ReminderSettings, dto: UpdateReminderSettingsDto): UpdateReminderSettingsDto {
  const changes: UpdateReminderSettingsDto = {};
  if (dto.remindBeforeDays !== undefined && dto.remindBeforeDays !== current.remindBeforeDays) changes.remindBeforeDays = dto.remindBeforeDays;
  if (dto.remindOnDueDate !== undefined && dto.remindOnDueDate !== current.remindOnDueDate) changes.remindOnDueDate = dto.remindOnDueDate;
  if (dto.remindWhenOverdue !== undefined && dto.remindWhenOverdue !== current.remindWhenOverdue) changes.remindWhenOverdue = dto.remindWhenOverdue;
  if (dto.overdueRepeatEveryDays !== undefined && dto.overdueRepeatEveryDays !== current.overdueRepeatEveryDays) {
    changes.overdueRepeatEveryDays = dto.overdueRepeatEveryDays;
  }
  if (dto.maxOverdueReminders !== undefined && dto.maxOverdueReminders !== current.maxOverdueReminders) {
    changes.maxOverdueReminders = dto.maxOverdueReminders;
  }
  return changes;
}

// Metadata is setting names and values only, or nothing.
type AuditMetadata = { changes: UpdateReminderSettingsDto } | Record<string, never>;

async function audit(
  tx: ReminderSettingsDb,
  actorId: string,
  gymId: string,
  action: 'reminder_settings.updated' | 'reminder_settings.enabled' | 'reminder_settings.disabled',
  metadata: AuditMetadata,
  ip?: string | null,
): Promise<void> {
  await tx.auditLog.create({
    data: { actorId, gymId, action, entityType: 'reminder_settings', entityId: gymId, metadata, ip: ip ?? null },
  });
}
