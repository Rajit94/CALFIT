import { Injectable, Logger } from '@nestjs/common';
import type { OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.schema.js';
import type { NotificationType } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

// In-app notifications, and push through Expo when EXPO_ACCESS_TOKEN is set.
//
// Call this only after the primary write has committed. The in-app row is stored first; push then runs in the
// background, so neither a slow nor a failing provider can delay or fail a gym operation. Nothing here throws.
// Logs hold counts only: no tokens, names or message text.

export const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
export const EXPO_PUSH_TOKEN = /^(ExponentPushToken|ExpoPushToken)\[[^\]]+\]$/;
const EXPO_BATCH_SIZE = 100; // Expo's limit per request
const EXPO_TIMEOUT_MS = 8_000;
const PUSH_BODY_MAX = 240; // Expo refuses payloads over 4 KB; the app shows the full text

export interface NotificationInput {
  userId: string;
  type: NotificationType;
  title: string;
  body: string;
  gymId?: string;
  data?: Record<string, string>;
}

// The notifications row for one item.
export const toNotificationRow = (item: NotificationInput) => ({
  userId: item.userId,
  type: item.type,
  title: item.title,
  body: item.body,
  gymId: item.gymId ?? null,
  ...(item.data ? { data: item.data } : {}),
});

@Injectable()
export class NotificationsService implements OnModuleDestroy {
  private readonly logger = new Logger(NotificationsService.name);
  private readonly pending = new Set<Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  async onModuleDestroy(): Promise<void> {
    await this.flush();
  }

  // Stores the items in-app, then pushes them in the background.
  async dispatch(items: readonly NotificationInput[]): Promise<void> {
    if (items.length === 0) return;
    try {
      await this.prisma.notification.createMany({ data: items.map(toNotificationRow) });
    } catch (error) {
      this.logger.error(`Could not store ${items.length} notification(s): ${errorName(error)}`);
      return;
    }
    this.push(items);
  }

  // Push only, for callers that have stored the in-app rows in their own transaction.
  push(items: readonly NotificationInput[]): void {
    if (items.length === 0) return;
    const accessToken = this.config.get('EXPO_ACCESS_TOKEN', { infer: true });
    if (!accessToken) {
      this.logger.debug(`Push is not configured; ${items.length} notification(s) stay in-app only`);
      return;
    }
    const job: Promise<void> = this.send(items, accessToken)
      .catch((error: unknown) => {
        this.logger.warn(`Push delivery failed; notifications stay available in-app: ${errorName(error)}`);
      })
      .finally(() => this.pending.delete(job));
    this.pending.add(job);
  }

  // Waits for pushes already started (shutdown and tests).
  async flush(): Promise<void> {
    await Promise.all(this.pending);
  }

  private async send(items: readonly NotificationInput[], accessToken: string): Promise<void> {
    const devices = await this.prisma.deviceToken.findMany({
      where: { userId: { in: [...new Set(items.map((item) => item.userId))] } },
      select: { userId: true, token: true },
    });
    const messages = items.flatMap((item) =>
      devices
        .filter((device) => device.userId === item.userId && EXPO_PUSH_TOKEN.test(device.token))
        .map((device) => ({
          to: device.token,
          title: item.title,
          body: truncate(item.body),
          sound: 'default',
          data: { ...item.data, type: item.type },
        })),
    );

    const dead: string[] = [];
    for (let offset = 0; offset < messages.length; offset += EXPO_BATCH_SIZE) {
      const batch = messages.slice(offset, offset + EXPO_BATCH_SIZE);
      try {
        const response = await fetch(EXPO_PUSH_URL, {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${accessToken}` },
          body: JSON.stringify(batch),
          signal: AbortSignal.timeout(EXPO_TIMEOUT_MS),
        });
        if (!response.ok) {
          this.logger.warn(`Expo refused a push batch with HTTP ${response.status}`);
          continue;
        }
        // One ticket per message, in order. HTTP 200 can still carry per-device errors.
        const errors = ticketErrors(await response.json().catch(() => null));
        if (errors.size > 0) this.logger.warn(`Expo rejected ${errors.size} of ${batch.length} push message(s)`);
        for (const [index, code] of errors) {
          const token = batch[index]?.to;
          if (code === 'DeviceNotRegistered' && token) dead.push(token);
        }
      } catch (error) {
        this.logger.warn(`A push batch failed: ${errorName(error)}`); // the next batch is still tried
      }
    }
    // The app was uninstalled or its token replaced: Expo asks senders to stop using these.
    if (dead.length > 0) await this.prisma.deviceToken.deleteMany({ where: { token: { in: dead } } });
  }
}

// Message index -> error code, for the tickets that failed.
function ticketErrors(body: unknown): Map<number, string> {
  const errors = new Map<number, string>();
  const tickets = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(tickets)) return errors;
  tickets.forEach((ticket: { status?: unknown; details?: { error?: unknown } } | null, index) => {
    if (ticket?.status !== 'error') return;
    const code = ticket.details?.error;
    errors.set(index, typeof code === 'string' ? code : 'UNKNOWN');
  });
  return errors;
}

function truncate(text: string): string {
  const characters = Array.from(text); // whole code points, so an emoji is never cut in half
  return characters.length <= PUSH_BODY_MAX ? text : `${characters.slice(0, PUSH_BODY_MAX - 1).join('')}…`;
}

// The error's class name only: messages can carry data.
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'UnknownError';
}
