import { Body, Controller, Get, Header, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '../auth/auth.types.js';
import { ClientInfo } from '../auth/client-info.decorator.js';
import type { ClientDetails } from '../auth/client-info.decorator.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { parseWith } from '../common/validation/parse-with.js';
import { reasonBodySchema } from '../fees/fees.schemas.js';
import type { ReasonBodyDto } from '../fees/fees.schemas.js';
import { attendanceQuerySchema, checkInSchema } from './check-ins.schemas.js';
import type { CheckInDto } from './check-ins.schemas.js';
import { CheckInsService } from './check-ins.service.js';

// Every route is protected (no @Public()). Days are IST calendar days.
@ApiTags('Check-ins')
@ApiBearerAuth()
@Controller('gyms/:gymId')
export class CheckInsController {
  constructor(private readonly checkIns: CheckInsService) {}

  @Get('check-in-qr')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'The current check-in QR for the gym screen (owner)',
    description:
      'A new token every 60 seconds; the previous one is still accepted, so a token works for about 2 minutes. ' +
      'Encode qrPayload in the QR image and fetch again after refreshAfterSeconds. Works in read-only gyms.',
  })
  @ApiResponse({ status: 200, description: '{ gymId, token, qrPayload, issuedAt, expiresAt, refreshAfterSeconds }' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN or GYM_SUSPENDED' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  async qr(@Param('gymId') gymId: string, @CurrentUser() user: AuthUser) {
    return this.checkIns.qr(user.id, gymId);
  }

  @Post('check-ins')
  @ApiOperation({
    summary: 'Check in by scanning the gym QR (member)',
    description:
      'Needs the scanned token and the phone location: accuracyM must be 100 m or better and the person within the ' +
      "gym's check-in radius. One valid check-in per person per day, across all gyms. Works in read-only gyms. " +
      'Coordinates are not stored; only the distance is kept.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['token', 'latitude', 'longitude', 'accuracyM'],
      properties: {
        token: { type: 'string' },
        latitude: { type: 'number', example: 23.1815 },
        longitude: { type: 'number', example: 79.9864 },
        accuracyM: { type: 'number', example: 12 },
      },
    },
  })
  @ApiResponse({ status: 201, description: '{ checkIn, streak, newBadges }' })
  @ApiResponse({
    status: 400,
    description: 'VALIDATION_FAILED, CHECKIN_TOKEN_INVALID, CHECKIN_TOKEN_EXPIRED, CHECKIN_LOCATION_INACCURATE or CHECKIN_TOO_FAR',
  })
  @ApiResponse({ status: 403, description: 'GYM_SUSPENDED' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND or MEMBERSHIP_NOT_FOUND' })
  @ApiResponse({ status: 409, description: 'ALREADY_CHECKED_IN_TODAY, PROFILE_NOT_COMPLETED or CHECKIN_RETRY' })
  async checkIn(
    @Param('gymId') gymId: string,
    @Body({ schema: checkInSchema }) body: CheckInDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.checkIns.checkIn(user.id, gymId, body);
  }

  @Post('members/:memberId/check-ins')
  @ApiOperation({
    summary: 'Mark a member present today (owner)',
    description: 'For ACTIVE members, today (IST) only. No request body.',
  })
  @ApiResponse({ status: 201, description: '{ checkIn, streak, newBadges }' })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN, GYM_READ_ONLY or GYM_SUSPENDED' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND or MEMBER_NOT_FOUND' })
  @ApiResponse({ status: 409, description: 'MEMBER_NOT_ACTIVE, ALREADY_CHECKED_IN_TODAY or CHECKIN_RETRY' })
  async markPresent(
    @Param('gymId') gymId: string,
    @Param('memberId') memberId: string,
    @CurrentUser() user: AuthUser,
    @ClientInfo() client: ClientDetails,
  ) {
    return this.checkIns.markPresent(user.id, gymId, memberId, client.ip);
  }

  @Post('check-ins/:checkInId/void')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Void a check-in (owner)',
    description:
      "For today and the previous 7 days, with a reason. The member's streak is recalculated and badges above the " +
      'new longest streak are removed. The check-in row is kept, marked as voided.',
  })
  @ApiBody({ schema: { type: 'object', required: ['reason'], properties: { reason: { type: 'string', example: 'Scanned from outside the gym' } } } })
  @ApiResponse({ status: 200, description: '{ checkIn, streak }' })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN, GYM_READ_ONLY or GYM_SUSPENDED' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND or CHECKIN_NOT_FOUND' })
  @ApiResponse({ status: 409, description: 'CHECKIN_ALREADY_VOIDED, CHECKIN_VOID_WINDOW_PASSED or CHECKIN_RETRY' })
  async voidCheckIn(
    @Param('gymId') gymId: string,
    @Param('checkInId') checkInId: string,
    @Body({ schema: reasonBodySchema }) body: ReasonBodyDto,
    @CurrentUser() user: AuthUser,
    @ClientInfo() client: ClientDetails,
  ) {
    return this.checkIns.voidCheckIn(user.id, gymId, checkInId, body.reason, client.ip);
  }

  @Get('check-ins')
  @ApiOperation({
    summary: 'Attendance for one day (owner)',
    description: 'Defaults to today; up to 90 days back. Names only: no phone numbers or locations. Page with nextCursor.',
  })
  @ApiQuery({ name: 'date', required: false, example: '2026-12-01' })
  @ApiQuery({ name: 'limit', required: false, example: 50 })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiResponse({ status: 200, description: '{ date, items, nextCursor }' })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  async attendance(
    @Param('gymId') gymId: string,
    @Query('date') date: string | undefined,
    @Query('limit') limit: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    return this.checkIns.attendance(user.id, gymId, parseWith(attendanceQuerySchema, { date, limit, cursor }));
  }
}
