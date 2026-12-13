import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { effectiveSubscriptionStatus } from '../gyms/trial.js';
import { PrismaService } from '../prisma/prisma.service.js';

export interface SubscriptionUpdate {
  status?: 'TRIAL' | 'ACTIVE' | 'READ_ONLY';
  trialEndsAt?: Date;
}

@Injectable()
export class AdminService {
  constructor(private readonly prisma: PrismaService) {}

  // Pilot control, in place of SQL edits. Giving a READ_ONLY gym a future trialEndsAt without a status puts it back on
  // TRIAL: the lifecycle job has usually stored READ_ONLY by then, and moving the date alone would change nothing.
  async updateSubscription(gymId: string, update: SubscriptionUpdate, ip?: string) {
    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      const current = await tx.gymSubscription.findUnique({ where: { gymId }, select: { status: true, trialEndsAt: true } });
      if (!current) throw this.subscriptionNotFound();

      const trialEndsAt = update.trialEndsAt ?? current.trialEndsAt;
      const extended = update.trialEndsAt !== undefined && update.trialEndsAt > now;
      const status = update.status ?? (extended && current.status === 'READ_ONLY' ? 'TRIAL' : current.status);
      if (update.status === 'TRIAL' && trialEndsAt <= now) {
        throw new BadRequestException({
          code: 'TRIAL_END_IN_PAST',
          message: 'The trial has already ended. Send a future trialEndsAt to put this gym on TRIAL.',
        });
      }

      const saved = await tx.gymSubscription.update({
        where: { gymId },
        data: { status, trialEndsAt },
        select: { gymId: true, status: true, trialStartsAt: true, trialEndsAt: true, currentPeriodEnd: true },
      });
      await tx.auditLog.create({
        data: {
          actorId: null, // the shared admin key, not a person
          gymId,
          action: 'subscription.admin_updated',
          entityType: 'gym_subscription',
          entityId: gymId,
          metadata: {
            fromStatus: current.status,
            toStatus: status,
            fromTrialEndsAt: current.trialEndsAt.toISOString(),
            toTrialEndsAt: trialEndsAt.toISOString(),
          },
          ip: ip ?? null,
        },
      });
      return { ...saved, status: effectiveSubscriptionStatus(saved, now) ?? saved.status };
    });
  }

  subscriptionNotFound(): NotFoundException {
    return new NotFoundException({ code: 'SUBSCRIPTION_NOT_FOUND', message: 'Gym subscription not found.' });
  }
}
