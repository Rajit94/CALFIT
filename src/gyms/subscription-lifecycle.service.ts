import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service.js';

// Status transition is persisted for operational visibility; GymAccessService also applies the same
// expiry rule lazily, so scheduler delays cannot leave an expired TRIAL writable.
@Injectable()
export class SubscriptionLifecycleService {
  private readonly logger = new Logger(SubscriptionLifecycleService.name);

  constructor(private readonly prisma: PrismaService) {}

  @Cron('0 */15 * * * *', { name: 'subscription-trial-expiry', timeZone: 'Asia/Kolkata', waitForCompletion: true })
  async onSchedule(): Promise<void> {
    const count = await this.expireTrials(new Date());
    if (count > 0) this.logger.log(`Moved ${count} expired trial gym(s) to READ_ONLY`);
  }

  async expireTrials(now: Date): Promise<number> {
    const result = await this.prisma.gymSubscription.updateMany({
      where: { status: 'TRIAL', trialEndsAt: { lte: now } },
      data: { status: 'READ_ONLY' },
    });
    return result.count;
  }
}
