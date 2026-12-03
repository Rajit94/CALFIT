import { Controller, Get, Header, Param, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { parseWith } from '../common/validation/parse-with.js';
import { quietMembersQuerySchema, trendsQuerySchema } from './dashboard.schemas.js';
import { DashboardService } from './dashboard.service.js';

// Every route is protected (no @Public()). Owner only. Reads only: they work in read-only and suspended gyms
// and are not audited. Days and months are IST calendar days and months; money is in rupees.
@ApiTags('Dashboard')
@ApiBearerAuth()
@Controller('gyms/:gymId/dashboard')
export class DashboardController {
  constructor(private readonly dashboard: DashboardService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: "The gym's figures for today and this month (owner)",
    description:
      'Members counts are MEMBER rows only. Attendance counts valid check-ins at this gym. Fees include fees of ' +
      'members who have since left; a fee is owed only for max(0, amount - amountPaid). Overdue: not PAID or ' +
      'WAIVED, due before today and still owed. dueNext7Days: due today to today + 6 and still owed. ' +
      'collectedThisMonth is net of reversals. Quiet members use a 7-day threshold.',
  })
  @ApiResponse({
    status: 200,
    description: '{ gymId, date, month, members, attendance, quietMembers, fees, team, subscription }',
  })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  async snapshot(@Param('gymId') gymId: string, @CurrentUser() user: AuthUser) {
    return this.dashboard.snapshot(user.id, gymId);
  }

  @Get('quiet-members')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Active members who have not checked in for a while (owner)',
    description:
      'Quiet when the last valid check-in at this gym, or the join date if they never checked in here, is at least ' +
      '`days` days ago. Holidays are not skipped. Members with no join date and no check-in are listed first with ' +
      'daysSince null. Longest quiet first. Includes the full phone number so the owner can call. Page with nextCursor.',
  })
  @ApiQuery({ name: 'days', required: false, enum: [7, 14, 30], example: 7 })
  @ApiQuery({ name: 'limit', required: false, example: 50 })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiResponse({ status: 200, description: '{ days, items, nextCursor }' })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  async quietMembers(
    @Param('gymId') gymId: string,
    @Query('days') days: string | undefined,
    @Query('limit') limit: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    return this.dashboard.quietMembers(user.id, gymId, parseWith(quietMembersQuerySchema, { days, limit, cursor }));
  }

  @Get('trends')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Members joined and left, and fees collected, per month (owner)',
    description: 'Oldest month first, ending with the current month. collected is net of reversals.',
  })
  @ApiQuery({ name: 'months', required: false, enum: [6, 12], example: 6 })
  @ApiResponse({ status: 200, description: '{ months: [{ month, joined, left, collected }] }' })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  async trends(
    @Param('gymId') gymId: string,
    @Query('months') months: string | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    return this.dashboard.trends(user.id, gymId, parseWith(trendsQuerySchema, { months }));
  }
}
