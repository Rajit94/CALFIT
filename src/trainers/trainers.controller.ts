import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Put, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import type { AuthUser } from '../auth/auth.types.js';
import { ClientInfo } from '../auth/client-info.decorator.js';
import type { ClientDetails } from '../auth/client-info.decorator.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { parseWith } from '../common/validation/parse-with.js';
import { assignedMembersQuerySchema, inviteTrainerSchema, listTrainersQuerySchema } from './trainers.schemas.js';
import type { InviteTrainerDto } from './trainers.schemas.js';
import { TrainersService } from './trainers.service.js';

// Every route is protected (no @Public()). Staff writes are refused in read-only and suspended gyms.
@ApiTags('Trainers')
@ApiBearerAuth()
@Controller('gyms/:gymId')
export class TrainersController {
  constructor(private readonly trainers: TrainersService) {}

  @Post('trainers')
  @ApiOperation({
    summary: 'Invite a trainer (owner)',
    description: "Same rules as adding a member. A removed trainer's row is reused. The person accepts in the app.",
  })
  @ApiBody({ schema: { type: 'object', required: ['name', 'phone'], properties: { name: { type: 'string' }, phone: { type: 'string', example: '+919876543210' } } } })
  @ApiResponse({ status: 201, description: 'TrainerItem' })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN, GYM_READ_ONLY or GYM_SUSPENDED' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  @ApiResponse({ status: 409, description: 'TRAINER_EXISTS or TRAINER_IS_OWNER' })
  async invite(
    @Param('gymId') gymId: string,
    @Body({ schema: inviteTrainerSchema }) body: InviteTrainerDto,
    @CurrentUser() user: AuthUser,
    @ClientInfo() client: ClientDetails,
  ) {
    return this.trainers.invite(user.id, gymId, body, client.ip);
  }

  @Get('trainers')
  @ApiOperation({ summary: 'List trainers (owner)', description: 'Default: ACTIVE and INVITED, by name. Page with nextCursor.' })
  @ApiQuery({ name: 'status', required: false, enum: ['ACTIVE', 'INVITED', 'REMOVED'] })
  @ApiQuery({ name: 'limit', required: false, example: 50 })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiResponse({ status: 200, description: '{ items: TrainerItem[], nextCursor }' })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  async list(
    @Param('gymId') gymId: string,
    @Query('status') status: string | undefined,
    @Query('limit') limit: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    return this.trainers.list(user.id, gymId, parseWith(listTrainersQuerySchema, { status, limit, cursor }));
  }

  @Delete('trainers/:trainerId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Remove a trainer (owner)',
    description: "Their member assignments are deleted. Templates they wrote and plans they sent are kept.",
  })
  @ApiResponse({ status: 204, description: 'Removed' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN, GYM_READ_ONLY or GYM_SUSPENDED' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND or TRAINER_NOT_FOUND' })
  @ApiResponse({ status: 409, description: 'TRAINER_NOT_REMOVABLE' })
  async remove(
    @Param('gymId') gymId: string,
    @Param('trainerId') trainerId: string,
    @CurrentUser() user: AuthUser,
    @ClientInfo() client: ClientDetails,
  ): Promise<void> {
    await this.trainers.remove(user.id, gymId, trainerId, client.ip);
  }

  @Post('trainer-invitation/accept')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Accept a trainer invitation (the invited person)',
    description: 'Refused with GYM_READ_ONLY or GYM_SUSPENDED when the gym cannot accept changes.',
  })
  @ApiResponse({ status: 200, description: '{ gymId, gymName, status: "ACTIVE" }' })
  @ApiResponse({ status: 403, description: 'GYM_READ_ONLY or GYM_SUSPENDED' })
  @ApiResponse({ status: 404, description: 'INVITATION_NOT_FOUND' })
  @ApiResponse({ status: 409, description: 'ALREADY_TRAINER' })
  async accept(@Param('gymId') gymId: string, @CurrentUser() user: AuthUser, @ClientInfo() client: ClientDetails) {
    return this.trainers.accept(user.id, gymId, client.ip);
  }

  @Put('trainers/:trainerId/members/:memberId')
  @ApiOperation({
    summary: 'Assign a member to a trainer (owner)',
    description: 'Both must be ACTIVE. 201 when assigned now; 200 with created: false when already assigned.',
  })
  @ApiResponse({ status: 201, description: '{ trainerId, memberId, assignedAt, created: true }' })
  @ApiResponse({ status: 200, description: '{ trainerId, memberId, assignedAt, created: false }' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN, GYM_READ_ONLY or GYM_SUSPENDED' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND, TRAINER_NOT_FOUND or MEMBER_NOT_FOUND' })
  @ApiResponse({ status: 409, description: 'TRAINER_NOT_ACTIVE or MEMBER_NOT_ACTIVE' })
  async assign(
    @Param('gymId') gymId: string,
    @Param('trainerId') trainerId: string,
    @Param('memberId') memberId: string,
    @CurrentUser() user: AuthUser,
    @ClientInfo() client: ClientDetails,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.trainers.assign(user.id, gymId, trainerId, memberId, client.ip);
    res.status(result.created ? HttpStatus.CREATED : HttpStatus.OK);
    return result;
  }

  @Delete('trainers/:trainerId/members/:memberId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Unassign a member from a trainer (owner)' })
  @ApiResponse({ status: 204, description: 'Unassigned' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN, GYM_READ_ONLY or GYM_SUSPENDED' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND, TRAINER_NOT_FOUND or TRAINER_ASSIGNMENT_NOT_FOUND' })
  async unassign(
    @Param('gymId') gymId: string,
    @Param('trainerId') trainerId: string,
    @Param('memberId') memberId: string,
    @CurrentUser() user: AuthUser,
    @ClientInfo() client: ClientDetails,
  ): Promise<void> {
    await this.trainers.unassign(user.id, gymId, trainerId, memberId, client.ip);
  }

  @Get('trainers/:trainerId/members')
  @ApiOperation({
    summary: "A trainer's assigned members (owner, or that trainer)",
    description: 'A trainer uses "me" as trainerId. Only ACTIVE members, by name. No phone numbers.',
  })
  @ApiParam({ name: 'trainerId', description: 'A trainer id, or "me"' })
  @ApiQuery({ name: 'limit', required: false, example: 50 })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiResponse({ status: 200, description: '{ items: [{ memberId, userId, name, username, avatarUrl, assignedAt }], nextCursor }' })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND or TRAINER_NOT_FOUND' })
  async assignedMembers(
    @Param('gymId') gymId: string,
    @Param('trainerId') trainerId: string,
    @Query('limit') limit: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    return this.trainers.assignedMembers(user.id, gymId, trainerId, parseWith(assignedMembersQuerySchema, { limit, cursor }));
  }
}
