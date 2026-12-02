import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { parseWith } from '../common/validation/parse-with.js';
import { myCheckInsQuerySchema } from './check-ins.schemas.js';
import { CheckInsService } from './check-ins.service.js';

// The signed-in person's own streak and check-ins (one streak per person, across all gyms).
@ApiTags('Check-ins')
@ApiBearerAuth()
@Controller('users/me')
export class MyStreakController {
  constructor(private readonly checkIns: CheckInsService) {}

  @Get('streak')
  @ApiOperation({
    summary: 'My streak and badges',
    description:
      'status: NONE, CHECKED_IN_TODAY, ALIVE (keeps going with a check-in today) or BROKEN (currentStreak 0). ' +
      'The streak counts check-in days. A day when every gym of yours is on holiday is skipped, and one missed day ' +
      'per 7 days is forgiven (restDay.pending is true while one is being relied on).',
  })
  @ApiResponse({
    status: 200,
    description:
      '{ status, currentStreak, longestStreak, totalCheckIns, lastCheckInDate, streakStartDate, checkedInToday, restDay, badges, nextBadge }',
  })
  async streak(@CurrentUser() user: AuthUser) {
    return this.checkIns.myStreak(user.id);
  }

  @Get('check-ins')
  @ApiOperation({ summary: 'My check-ins at every gym, newest first' })
  @ApiQuery({ name: 'limit', required: false, example: 50 })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiResponse({ status: 200, description: '{ items: [{ checkInId, gymId, gymName, date, checkedInAt, source, voided }], nextCursor }' })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED' })
  async myCheckIns(
    @Query('limit') limit: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    return this.checkIns.myCheckIns(user.id, parseWith(myCheckInsQuerySchema, { limit, cursor }));
  }
}
