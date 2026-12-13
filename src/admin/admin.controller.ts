import { Body, Controller, Get, Param, Patch, Query, UseGuards } from '@nestjs/common';
import { ApiBody, ApiHeader, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { ClientInfo } from '../auth/client-info.decorator.js';
import type { ClientDetails } from '../auth/client-info.decorator.js';
import { Public } from '../auth/public.decorator.js';
import { parseWith } from '../common/validation/parse-with.js';
import { isUuid } from '../common/uuid.js';
import { AdminApiKeyGuard } from './admin-api-key.guard.js';
import { AdminGymsService } from './admin-gyms.service.js';
import { auditLogSchema, gymStatusSchema, listGymsSchema, subscriptionSchema } from './admin.schemas.js';
import { AdminService } from './admin.service.js';

@ApiTags('Internal admin')
@ApiHeader({ name: 'x-admin-api-key', required: true })
@Controller('internal/admin')
@Public()
@UseGuards(AdminApiKeyGuard)
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly gyms: AdminGymsService,
  ) {}

  @Get('gyms')
  @ApiOperation({ summary: 'List and search gyms, newest first', description: 'Owner phone numbers are masked.' })
  @ApiQuery({ name: 'q', required: false, description: 'Part of the name or city, or the exact join code' })
  @ApiQuery({ name: 'status', required: false, enum: ['ACTIVE', 'SUSPENDED'] })
  @ApiQuery({ name: 'subscriptionStatus', required: false, enum: ['TRIAL', 'ACTIVE', 'GRACE', 'READ_ONLY'] })
  @ApiQuery({ name: 'limit', required: false, description: '1-100, default 50' })
  @ApiQuery({ name: 'cursor', required: false, description: 'nextCursor of the previous page' })
  listGyms(@Query() query: unknown) {
    return this.gyms.list(parseWith(listGymsSchema, query));
  }

  @Get('gyms/:gymId')
  @ApiOperation({ summary: 'One gym, with member counts and its last check-in' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  getGym(@Param('gymId') gymId: string) {
    return this.gyms.get(gymId);
  }

  @Get('gyms/:gymId/audit-log')
  @ApiOperation({ summary: 'What was done in a gym, newest first', description: 'Entries made with the admin key have no actorId.' })
  @ApiQuery({ name: 'limit', required: false, description: '1-100, default 50' })
  @ApiQuery({ name: 'cursor', required: false, description: 'nextCursor of the previous page' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  auditLog(@Param('gymId') gymId: string, @Query() query: unknown) {
    return this.gyms.auditLog(gymId, parseWith(auditLogSchema, query));
  }

  @Patch('gyms/:gymId/status')
  @ApiOperation({ summary: 'Suspend or reactivate a gym', description: 'Nothing is deleted. The reason is kept in the audit log.' })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['status', 'reason'],
      properties: {
        status: { type: 'string', enum: ['ACTIVE', 'SUSPENDED'] },
        reason: { type: 'string', minLength: 3, maxLength: 200 },
      },
    },
  })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  setGymStatus(@Param('gymId') gymId: string, @Body() body: unknown, @ClientInfo() client: ClientDetails) {
    return this.gyms.setStatus(gymId, parseWith(gymStatusSchema, body), client.ip);
  }

  @Patch('gyms/:gymId/subscription')
  @ApiOperation({
    summary: 'Extend a trial or set a subscription status',
    description:
      'Answers 404 unless ADMIN_API_KEY is configured. A future trialEndsAt without a status puts a READ_ONLY gym back on TRIAL.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['TRIAL', 'ACTIVE', 'READ_ONLY'] },
        trialEndsAt: { type: 'string', format: 'date-time', example: '2027-02-28T18:30:00Z' },
      },
    },
  })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED or TRIAL_END_IN_PAST' })
  @ApiResponse({ status: 401, description: 'ADMIN_API_KEY_INVALID' })
  @ApiResponse({ status: 404, description: 'SUBSCRIPTION_NOT_FOUND' })
  async updateSubscription(@Param('gymId') gymId: string, @Body() body: unknown, @ClientInfo() client: ClientDetails) {
    if (!isUuid(gymId)) throw this.admin.subscriptionNotFound();
    const input = parseWith(subscriptionSchema, body);
    return this.admin.updateSubscription(gymId, {
      ...(input.status ? { status: input.status } : {}),
      ...(input.trialEndsAt ? { trialEndsAt: new Date(input.trialEndsAt) } : {}),
    }, client.ip);
  }
}
