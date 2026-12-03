import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '../auth/auth.types.js';
import { ClientInfo } from '../auth/client-info.decorator.js';
import type { ClientDetails } from '../auth/client-info.decorator.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { parseWith } from '../common/validation/parse-with.js';
import { createBroadcastSchema, listBroadcastsQuerySchema } from './broadcasts.schemas.js';
import type { CreateBroadcastDto } from './broadcasts.schemas.js';
import { BroadcastsService } from './broadcasts.service.js';

// Every route is protected (no @Public()). Broadcasts are in-app only: no push or WhatsApp is sent.
// Owner writes are refused in read-only and suspended gyms. There is no edit route.
@ApiTags('Broadcasts')
@ApiBearerAuth()
@Controller('gyms/:gymId/broadcasts')
export class BroadcastsController {
  constructor(private readonly broadcasts: BroadcastsService) {}

  @Post()
  @ApiOperation({
    summary: 'Send a broadcast to the gym noticeboard (owner)',
    description:
      'In-app only. At most 10 per gym per IST day; deleting a broadcast does not give its slot back. ' +
      'With pin true the broadcast is pinned for pinDays IST calendar days (default 7, 1-30; today is day 1) and ' +
      'stops being pinned at the IST midnight after the last day. At most 3 pinned at a time. pinDays is only ' +
      'allowed with pin true. recipientsCount is the number of people in the gym (any active role) at send time.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['title', 'body'],
      properties: {
        title: { type: 'string', example: 'Gym closed on Sunday' },
        body: { type: 'string', example: 'We are closed this Sunday for maintenance.\nSee you on Monday!' },
        pin: { type: 'boolean', example: true },
        pinDays: { type: 'integer', example: 7 },
      },
    },
  })
  @ApiResponse({ status: 201, description: 'BroadcastView' })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN, GYM_READ_ONLY or GYM_SUSPENDED' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  @ApiResponse({ status: 409, description: 'BROADCAST_DAILY_LIMIT_REACHED or BROADCAST_PIN_LIMIT_REACHED' })
  async create(
    @Param('gymId') gymId: string,
    @Body({ schema: createBroadcastSchema }) body: CreateBroadcastDto,
    @CurrentUser() user: AuthUser,
    @ClientInfo() client: ClientDetails,
  ) {
    return this.broadcasts.create(user.id, gymId, body, client.ip);
  }

  @Get()
  @ApiOperation({
    summary: 'The gym noticeboard (anyone active in the gym)',
    description:
      'Newest first. pinned=true returns only the current pins (at most 3, never paged); pinned=false returns ' +
      'the rest, paged; no filter returns everything, paged. The app shows the pinned broadcasts in a separate ' +
      'section above the regular noticeboard. Page with nextCursor.',
  })
  @ApiQuery({ name: 'pinned', required: false, enum: ['true', 'false'] })
  @ApiQuery({ name: 'limit', required: false, example: 50 })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiResponse({ status: 200, description: '{ items: BroadcastView[], nextCursor }' })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  async list(
    @Param('gymId') gymId: string,
    @Query('pinned') pinned: string | undefined,
    @Query('limit') limit: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    return this.broadcasts.list(user.id, gymId, parseWith(listBroadcastsQuerySchema, { pinned, limit, cursor }));
  }

  @Post(':broadcastId/unpin')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Unpin a broadcast (owner)', description: 'No request body. The broadcast stays on the noticeboard.' })
  @ApiResponse({ status: 200, description: 'BroadcastView' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN, GYM_READ_ONLY or GYM_SUSPENDED' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND or BROADCAST_NOT_FOUND' })
  @ApiResponse({ status: 409, description: 'BROADCAST_NOT_PINNED' })
  async unpin(
    @Param('gymId') gymId: string,
    @Param('broadcastId') broadcastId: string,
    @CurrentUser() user: AuthUser,
    @ClientInfo() client: ClientDetails,
  ) {
    return this.broadcasts.unpin(user.id, gymId, broadcastId, client.ip);
  }

  @Delete(':broadcastId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Delete a broadcast (owner)',
    description: "Removes it from everyone's noticeboard. Does not change today's broadcast limit.",
  })
  @ApiResponse({ status: 204, description: 'Deleted' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN, GYM_READ_ONLY or GYM_SUSPENDED' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND or BROADCAST_NOT_FOUND' })
  async remove(
    @Param('gymId') gymId: string,
    @Param('broadcastId') broadcastId: string,
    @CurrentUser() user: AuthUser,
    @ClientInfo() client: ClientDetails,
  ): Promise<void> {
    await this.broadcasts.remove(user.id, gymId, broadcastId, client.ip);
  }
}
