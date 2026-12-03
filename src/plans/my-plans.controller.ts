import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { parseWith } from '../common/validation/parse-with.js';
import { MyPlansService } from './my-plans.service.js';
import { myPlansQuerySchema } from './plans.schemas.js';

// The signed-in person's own plans, from every gym where they are an ACTIVE member.
@ApiTags('Plans')
@ApiBearerAuth()
@Controller('users/me/plans')
export class MyPlansController {
  constructor(private readonly myPlans: MyPlansService) {}

  @Get()
  @ApiOperation({ summary: 'My plans across my gyms', description: 'Default status ACTIVE, newest first.' })
  @ApiQuery({ name: 'status', required: false, enum: ['ACTIVE', 'ARCHIVED'] })
  @ApiQuery({ name: 'kind', required: false, enum: ['WORKOUT', 'DIET'] })
  @ApiQuery({ name: 'limit', required: false, example: 50 })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiResponse({ status: 200, description: '{ items: (AssignmentView & { gym })[], nextCursor }' })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED' })
  async list(
    @Query('status') status: string | undefined,
    @Query('kind') kind: string | undefined,
    @Query('limit') limit: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    return this.myPlans.list(user.id, parseWith(myPlansQuerySchema, { status, kind, limit, cursor }));
  }

  @Get(':assignmentId')
  @ApiOperation({ summary: 'One of my plans in full', description: 'Opening it the first time sets viewedAt.' })
  @ApiResponse({ status: 200, description: 'AssignmentView & { gym, plan }' })
  @ApiResponse({ status: 404, description: 'PLAN_NOT_FOUND' })
  async get(@Param('assignmentId') assignmentId: string, @CurrentUser() user: AuthUser) {
    return this.myPlans.get(user.id, assignmentId);
  }
}
