import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '../auth/auth.types.js';
import { ClientInfo } from '../auth/client-info.decorator.js';
import type { ClientDetails } from '../auth/client-info.decorator.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { parseWith } from '../common/validation/parse-with.js';
import { PlanSendingService } from './plan-sending.service.js';
import { historyQuerySchema, sendPlanSchema } from './plans.schemas.js';
import type { SendPlanDto } from './plans.schemas.js';

// Every route is protected (no @Public()).
@ApiTags('Plans')
@ApiBearerAuth()
@Controller('gyms/:gymId')
export class PlanAssignmentsController {
  constructor(private readonly sending: PlanSendingService) {}

  @Post('members/:memberId/plans')
  @ApiOperation({
    summary: 'Send plans to a member (owner, or an assigned trainer)',
    description:
      'Each chosen template is copied, so later template changes never affect what the member received. One ' +
      "assignment per kind; the member's previous ACTIVE plan of that kind is archived.",
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        workoutTemplateId: { type: 'string', format: 'uuid' },
        dietTemplateId: { type: 'string', format: 'uuid' },
        note: { type: 'string' },
        startDate: { type: 'string', example: '2026-12-07' },
        endDate: { type: 'string', example: '2027-01-07' },
      },
    },
  })
  @ApiResponse({ status: 201, description: '{ assignments: AssignmentView[] }' })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED' })
  @ApiResponse({ status: 403, description: 'MEMBER_NOT_ASSIGNED, GYM_FORBIDDEN, GYM_READ_ONLY or GYM_SUSPENDED' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND, MEMBER_NOT_FOUND or TEMPLATE_NOT_FOUND' })
  @ApiResponse({ status: 409, description: 'MEMBER_NOT_ACTIVE' })
  async send(
    @Param('gymId') gymId: string,
    @Param('memberId') memberId: string,
    @Body({ schema: sendPlanSchema }) body: SendPlanDto,
    @CurrentUser() user: AuthUser,
    @ClientInfo() client: ClientDetails,
  ) {
    return this.sending.send(user.id, gymId, memberId, body, client.ip);
  }

  @Get('members/:memberId/plans')
  @ApiOperation({ summary: "A member's plan history (owner, or an assigned trainer)", description: 'Summaries, newest first.' })
  @ApiQuery({ name: 'status', required: false, enum: ['ACTIVE', 'ARCHIVED'] })
  @ApiQuery({ name: 'kind', required: false, enum: ['WORKOUT', 'DIET'] })
  @ApiQuery({ name: 'limit', required: false, example: 50 })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiResponse({ status: 200, description: '{ items: AssignmentView[], nextCursor }' })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED' })
  @ApiResponse({ status: 403, description: 'MEMBER_NOT_ASSIGNED or GYM_FORBIDDEN' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND or MEMBER_NOT_FOUND' })
  async history(
    @Param('gymId') gymId: string,
    @Param('memberId') memberId: string,
    @Query('status') status: string | undefined,
    @Query('kind') kind: string | undefined,
    @Query('limit') limit: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    return this.sending.history(user.id, gymId, memberId, parseWith(historyQuerySchema, { status, kind, limit, cursor }));
  }

  @Post('plan-assignments/:assignmentId/archive')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Archive a sent plan (owner, or the trainer who sent it)' })
  @ApiResponse({ status: 200, description: 'AssignmentView' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN, GYM_READ_ONLY or GYM_SUSPENDED' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND or ASSIGNMENT_NOT_FOUND' })
  @ApiResponse({ status: 409, description: 'ASSIGNMENT_ALREADY_ARCHIVED' })
  async archive(
    @Param('gymId') gymId: string,
    @Param('assignmentId') assignmentId: string,
    @CurrentUser() user: AuthUser,
    @ClientInfo() client: ClientDetails,
  ) {
    return this.sending.archive(user.id, gymId, assignmentId, client.ip);
  }
}
