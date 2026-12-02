import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../prisma/prisma.service.js';
import { DEFAULT_REST_DAY, REST_DAY_CONFIG_KEY } from './check-ins.constants.js';
import type { RestDayConfig } from './streak-engine.js';

// allowed is 0 or 1 because streaks.lastRestDayUsedOn can hold only one rest day per window.
const configSchema = z.object({
  windowDays: z.number().int().min(1).max(30),
  allowed: z.union([z.literal(0), z.literal(1)]),
});

// The rest-day rule, read from app_config key "streak.rest_day". Falls back to { windowDays: 7, allowed: 1 }
// when the row is missing, invalid or unreadable (the same approach as ParentalConsentPolicy).
@Injectable()
export class StreakConfigService {
  private readonly logger = new Logger(StreakConfigService.name);

  constructor(private readonly prisma: PrismaService) {}

  async restDay(): Promise<RestDayConfig> {
    let row: { value: unknown } | null;
    try {
      row = await this.prisma.appConfig.findUnique({
        where: { key: REST_DAY_CONFIG_KEY },
        select: { value: true },
      });
    } catch (error) {
      this.logger.error(
        `Could not read "${REST_DAY_CONFIG_KEY}"; using the default`,
        error instanceof Error ? error.name : 'NonError',
      );
      return { ...DEFAULT_REST_DAY };
    }
    return parseRestDayConfig(row?.value, (message) => this.logger.warn(message));
  }
}

export function parseRestDayConfig(value: unknown, warn: (message: string) => void = () => undefined): RestDayConfig {
  if (value === undefined || value === null) return { ...DEFAULT_REST_DAY };
  const parsed = configSchema.safeParse(value);
  if (!parsed.success) {
    warn(`Invalid "${REST_DAY_CONFIG_KEY}" configuration; using the default`);
    return { ...DEFAULT_REST_DAY };
  }
  return parsed.data;
}
