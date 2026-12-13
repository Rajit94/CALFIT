import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { isUuid } from '../common/uuid.js';
import { parseWith } from '../common/validation/parse-with.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { EXPO_PUSH_TOKEN } from './notifications.service.js';

const deviceSchema = z.object({
  token: z.string().trim().min(20).max(512).regex(EXPO_PUSH_TOKEN, 'token must be an Expo push token'),
  platform: z.enum(['ios', 'android']),
});
const listSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.uuid().optional(), // the id of the last item already shown
});

@ApiTags('Notifications')
@ApiBearerAuth()
@Controller('users/me')
export class NotificationsController {
  constructor(private readonly prisma: PrismaService) {}

  @Get('notifications')
  async list(@CurrentUser() user: AuthUser, @Query() query: unknown) {
    const { limit, cursor } = parseWith(listSchema, query);
    const rows = await this.prisma.notification.findMany({
      where: { userId: user.id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1, // one more, to know whether there is a next page
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, type: true, title: true, body: true, data: true, gymId: true, readAt: true, createdAt: true },
    });
    const items = rows.slice(0, limit);
    return { items, nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null };
  }

  @Patch('notifications/:notificationId/read')
  async markRead(@CurrentUser() user: AuthUser, @Param('notificationId') notificationId: string) {
    if (!isUuid(notificationId)) return { updated: false };
    const result = await this.prisma.notification.updateMany({
      where: { id: notificationId, userId: user.id, readAt: null },
      data: { readAt: new Date() },
    });
    return { updated: result.count === 1 };
  }

  @Post('device-tokens')
  async registerDevice(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const input = parseWith(deviceSchema, body);
    await this.prisma.deviceToken.upsert({
      where: { token: input.token },
      create: { userId: user.id, token: input.token, platform: input.platform },
      update: { userId: user.id, platform: input.platform, lastUsedAt: new Date() },
    });
    return { registered: true };
  }

  @Delete('device-tokens')
  async unregisterDevice(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const input = parseWith(deviceSchema.pick({ token: true }), body);
    const result = await this.prisma.deviceToken.deleteMany({ where: { userId: user.id, token: input.token } });
    return { removed: result.count === 1 };
  }
}
