import { Body, Controller, Get, HttpCode, HttpStatus, Param, Patch, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '../auth/auth.types.js';
import { ClientInfo } from '../auth/client-info.decorator.js';
import type { ClientDetails } from '../auth/client-info.decorator.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { enableRemindersSchema, updateReminderSettingsSchema } from './reminder-settings.schemas.js';
import type { EnableRemindersDto, UpdateReminderSettingsDto } from './reminder-settings.schemas.js';
import { ReminderSettingsService } from './reminder-settings.service.js';

const VIEW =
  '{ whatsappEnabled, remindBeforeDays, remindOnDueDate, remindWhenOverdue, overdueRepeatEveryDays, maxOverdueReminders, ' +
  'available, unavailableReason, usage: { month, limit, used, failed, remaining } }';

// Every route is protected (no @Public()) and for the gym owner only. Nothing here sends a message.
@ApiTags('Fee reminders')
@ApiBearerAuth()
@Controller('gyms/:gymId/reminders')
export class ReminderSettingsController {
  constructor(private readonly settings: ReminderSettingsService) {}

  @Get('settings')
  @ApiOperation({
    summary: 'WhatsApp fee reminder settings and this month\'s message usage (owner)',
    description:
      'Works in read-only and suspended gyms. available is false, with unavailableReason PROVIDER_UNAVAILABLE, ' +
      'TEMPLATES_NOT_APPROVED or TEMPLATES_AMBIGUOUS, while reminders cannot be sent from this server. usage is for ' +
      'the current IST month; used counts messages sent or reserved.',
  })
  @ApiResponse({ status: 200, description: VIEW })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  async get(@Param('gymId') gymId: string, @CurrentUser() user: AuthUser) {
    return this.settings.get(user.id, gymId);
  }

  @Patch('settings')
  @ApiOperation({
    summary: 'Change the reminder schedule (owner)',
    description:
      'Send only the fields to change. remindBeforeDays 0-7 (0 = off), overdueRepeatEveryDays 1-14, ' +
      'maxOverdueReminders 0-5 (0 = off). Unknown fields are refused, including whatsappEnabled (use enable and ' +
      'disable). Refused when the gym is read-only or suspended.',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        remindBeforeDays: { type: 'integer', example: 3 },
        remindOnDueDate: { type: 'boolean', example: true },
        remindWhenOverdue: { type: 'boolean', example: true },
        overdueRepeatEveryDays: { type: 'integer', example: 3 },
        maxOverdueReminders: { type: 'integer', example: 3 },
      },
    },
  })
  @ApiResponse({ status: 200, description: VIEW })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN, GYM_READ_ONLY or GYM_SUSPENDED' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  async update(
    @Param('gymId') gymId: string,
    @Body({ schema: updateReminderSettingsSchema }) body: UpdateReminderSettingsDto,
    @CurrentUser() user: AuthUser,
    @ClientInfo() client: ClientDetails,
  ) {
    return this.settings.update(user.id, gymId, body, client.ip);
  }

  @Post('enable')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Turn WhatsApp fee reminders on (owner)',
    description:
      'Needs { "confirm": true }, a writable gym, a configured WhatsApp provider and approved reminder templates. ' +
      'Already on: nothing changes.',
  })
  @ApiBody({ schema: { type: 'object', required: ['confirm'], properties: { confirm: { type: 'boolean', example: true } } } })
  @ApiResponse({ status: 200, description: VIEW })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN, GYM_READ_ONLY or GYM_SUSPENDED' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  @ApiResponse({
    status: 409,
    description: 'WHATSAPP_PROVIDER_UNAVAILABLE, WHATSAPP_TEMPLATES_NOT_APPROVED or WHATSAPP_TEMPLATES_AMBIGUOUS',
  })
  async enable(
    @Param('gymId') gymId: string,
    @Body({ schema: enableRemindersSchema }) _body: EnableRemindersDto,
    @CurrentUser() user: AuthUser,
    @ClientInfo() client: ClientDetails,
  ) {
    return this.settings.enable(user.id, gymId, client.ip);
  }

  @Post('disable')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Turn WhatsApp fee reminders off (owner)',
    description: 'No request body. Always allowed, including in read-only and suspended gyms. Already off: nothing changes.',
  })
  @ApiResponse({ status: 200, description: VIEW })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  async disable(@Param('gymId') gymId: string, @CurrentUser() user: AuthUser, @ClientInfo() client: ClientDetails) {
    return this.settings.disable(user.id, gymId, client.ip);
  }
}
