import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { parseWith } from '../common/validation/parse-with.js';
import { dietTemplateSchema, templateListQuerySchema, workoutTemplateSchema } from './plans.schemas.js';
import type { DietTemplateDto, WorkoutTemplateDto } from './plans.schemas.js';
import { TemplatesService } from './templates.service.js';

const READ = 'Staff (the owner or an active trainer). Works in read-only and suspended gyms.';
const WRITE = 'Staff; refused with GYM_READ_ONLY or GYM_SUSPENDED when the gym cannot accept changes.';
const EDIT = 'The creator or the owner (TEMPLATE_NOT_EDITABLE otherwise). ' + WRITE;

// Every route is protected (no @Public()).
@ApiTags('Plan templates')
@ApiBearerAuth()
@Controller('gyms/:gymId')
export class TemplatesController {
  constructor(private readonly templates: TemplatesService) {}

  // ---------------------------------------------------------------- workout

  @Post('workout-templates')
  @ApiOperation({ summary: 'Create a workout template', description: `At most 200 per gym. ${WRITE}` })
  @ApiResponse({ status: 201, description: 'TemplateDetail' })
  @ApiResponse({ status: 409, description: 'TEMPLATE_LIMIT_REACHED' })
  async createWorkout(
    @Param('gymId') gymId: string,
    @Body({ schema: workoutTemplateSchema }) body: WorkoutTemplateDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.templates.create(user.id, gymId, 'WORKOUT', body);
  }

  @Get('workout-templates')
  @ApiOperation({ summary: 'List workout templates, most recently changed first', description: READ })
  @ApiQuery({ name: 'limit', required: false, example: 50 })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiResponse({ status: 200, description: '{ items: TemplateSummary[], nextCursor }' })
  async listWorkout(
    @Param('gymId') gymId: string,
    @Query('limit') limit: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    return this.templates.list(user.id, gymId, 'WORKOUT', parseWith(templateListQuerySchema, { limit, cursor }));
  }

  @Get('workout-templates/:templateId')
  @ApiOperation({ summary: 'One workout template with its exercises', description: READ })
  @ApiResponse({ status: 200, description: 'TemplateDetail' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND or TEMPLATE_NOT_FOUND' })
  async getWorkout(@Param('gymId') gymId: string, @Param('templateId') templateId: string, @CurrentUser() user: AuthUser) {
    return this.templates.get(user.id, gymId, 'WORKOUT', templateId);
  }

  @Put('workout-templates/:templateId')
  @ApiOperation({ summary: 'Replace a workout template (title, description and every exercise)', description: EDIT })
  @ApiResponse({ status: 200, description: 'TemplateDetail' })
  @ApiResponse({ status: 403, description: 'TEMPLATE_NOT_EDITABLE, GYM_FORBIDDEN, GYM_READ_ONLY or GYM_SUSPENDED' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND or TEMPLATE_NOT_FOUND' })
  async replaceWorkout(
    @Param('gymId') gymId: string,
    @Param('templateId') templateId: string,
    @Body({ schema: workoutTemplateSchema }) body: WorkoutTemplateDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.templates.replace(user.id, gymId, 'WORKOUT', templateId, body);
  }

  @Delete('workout-templates/:templateId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete a workout template', description: `Plans already sent are not affected. ${EDIT}` })
  @ApiResponse({ status: 204, description: 'Deleted' })
  @ApiResponse({ status: 403, description: 'TEMPLATE_NOT_EDITABLE, GYM_FORBIDDEN, GYM_READ_ONLY or GYM_SUSPENDED' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND or TEMPLATE_NOT_FOUND' })
  async deleteWorkout(@Param('gymId') gymId: string, @Param('templateId') templateId: string, @CurrentUser() user: AuthUser): Promise<void> {
    await this.templates.remove(user.id, gymId, 'WORKOUT', templateId);
  }

  // ---------------------------------------------------------------- diet

  @Post('diet-templates')
  @ApiOperation({ summary: 'Create a diet template', description: `At most 200 per gym. ${WRITE}` })
  @ApiResponse({ status: 201, description: 'TemplateDetail' })
  @ApiResponse({ status: 409, description: 'TEMPLATE_LIMIT_REACHED' })
  async createDiet(
    @Param('gymId') gymId: string,
    @Body({ schema: dietTemplateSchema }) body: DietTemplateDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.templates.create(user.id, gymId, 'DIET', body);
  }

  @Get('diet-templates')
  @ApiOperation({ summary: 'List diet templates, most recently changed first', description: READ })
  @ApiQuery({ name: 'limit', required: false, example: 50 })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiResponse({ status: 200, description: '{ items: TemplateSummary[], nextCursor }' })
  async listDiet(
    @Param('gymId') gymId: string,
    @Query('limit') limit: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    return this.templates.list(user.id, gymId, 'DIET', parseWith(templateListQuerySchema, { limit, cursor }));
  }

  @Get('diet-templates/:templateId')
  @ApiOperation({ summary: 'One diet template with its meals', description: READ })
  @ApiResponse({ status: 200, description: 'TemplateDetail' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND or TEMPLATE_NOT_FOUND' })
  async getDiet(@Param('gymId') gymId: string, @Param('templateId') templateId: string, @CurrentUser() user: AuthUser) {
    return this.templates.get(user.id, gymId, 'DIET', templateId);
  }

  @Put('diet-templates/:templateId')
  @ApiOperation({ summary: 'Replace a diet template (title, description, target and every meal)', description: EDIT })
  @ApiResponse({ status: 200, description: 'TemplateDetail' })
  @ApiResponse({ status: 403, description: 'TEMPLATE_NOT_EDITABLE, GYM_FORBIDDEN, GYM_READ_ONLY or GYM_SUSPENDED' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND or TEMPLATE_NOT_FOUND' })
  async replaceDiet(
    @Param('gymId') gymId: string,
    @Param('templateId') templateId: string,
    @Body({ schema: dietTemplateSchema }) body: DietTemplateDto,
    @CurrentUser() user: AuthUser,
  ) {
    return this.templates.replace(user.id, gymId, 'DIET', templateId, body);
  }

  @Delete('diet-templates/:templateId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete a diet template', description: `Plans already sent are not affected. ${EDIT}` })
  @ApiResponse({ status: 204, description: 'Deleted' })
  @ApiResponse({ status: 403, description: 'TEMPLATE_NOT_EDITABLE, GYM_FORBIDDEN, GYM_READ_ONLY or GYM_SUSPENDED' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND or TEMPLATE_NOT_FOUND' })
  async deleteDiet(@Param('gymId') gymId: string, @Param('templateId') templateId: string, @CurrentUser() user: AuthUser): Promise<void> {
    await this.templates.remove(user.id, gymId, 'DIET', templateId);
  }
}
