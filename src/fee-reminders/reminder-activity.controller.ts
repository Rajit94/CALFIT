import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { AuthUser } from '../auth/auth.types.js';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { parseWith } from '../common/validation/parse-with.js';
import { reminderHistoryQuerySchema } from './reminder-activity.schemas.js';
import { ReminderHistoryService } from './reminder-history.service.js';
import { ReminderPreviewService } from './reminder-preview.service.js';

const HISTORY_ITEM =
  '{ id, type, status, reminderDate, queuedAt, sentAt, failedAt, outcome, member: { id, name } | null, ' +
  'fee: { id, dueDate } | null }';
const PREVIEW =
  '{ date, whatsappEnabled, available, unavailableReason, queuedToday, wouldQueue, ' +
  'byType: { FEE_REMINDER_BEFORE, FEE_REMINDER_DUE, FEE_REMINDER_OVERDUE }, skipped: { <reason>: count }, ' +
  'usage: { month, limit, used, remaining } }';

// Read-only views of WhatsApp fee reminders for the gym owner. Every route is protected (no @Public()). Nothing here
// writes or sends anything.
@ApiTags('Fee reminders')
@ApiBearerAuth()
@Controller('gyms/:gymId/reminders')
export class ReminderActivityController {
  constructor(
    private readonly history: ReminderHistoryService,
    private readonly previews: ReminderPreviewService,
  ) {}

  @Get('history')
  @ApiOperation({
    summary: 'Fee reminder messages, newest first (owner)',
    description:
      'from and to filter on the IST date the reminder was for (YYYY-MM-DD, at most 92 days apart). status is QUEUED, ' +
      'SENDING, SENT or FAILED. outcome is CANCELLED_<reason> (no longer due, consent withdrawn...), EXPIRED, ' +
      'UNKNOWN_OUTCOME or the provider\'s error code. Phone numbers are never returned. Works in read-only and ' +
      'suspended gyms. Use nextCursor for the next page and keep the filters unchanged.',
  })
  @ApiQuery({ name: 'from', required: false, example: '2026-12-01' })
  @ApiQuery({ name: 'to', required: false, example: '2026-12-31' })
  @ApiQuery({ name: 'status', required: false, example: 'FAILED' })
  @ApiQuery({ name: 'memberId', required: false })
  @ApiQuery({ name: 'limit', required: false, example: 50 })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiResponse({ status: 200, description: `{ items: ${HISTORY_ITEM}[], nextCursor: string | null }` })
  @ApiResponse({ status: 400, description: 'VALIDATION_FAILED' })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  async list(
    @Param('gymId') gymId: string,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @Query('status') status: string | undefined,
    @Query('memberId') memberId: string | undefined,
    @Query('limit') limit: string | undefined,
    @Query('cursor') cursor: string | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    const query = parseWith(reminderHistoryQuerySchema, { from, to, status, memberId, limit, cursor });
    return this.history.list(user.id, gymId, query);
  }

  @Get('preview')
  @ApiOperation({
    summary: 'What today\'s reminder run would do, as counts (owner)',
    description:
      'For today (IST). Counts only, no names or numbers. While reminders are off it shows what turning them on would ' +
      'do (whatsappEnabled is false). queuedToday is true once today\'s run has queued this gym\'s reminders; the ' +
      'counts then show them as already sent. Works in read-only and suspended gyms.',
  })
  @ApiResponse({ status: 200, description: PREVIEW })
  @ApiResponse({ status: 403, description: 'GYM_FORBIDDEN' })
  @ApiResponse({ status: 404, description: 'GYM_NOT_FOUND' })
  async preview(@Param('gymId') gymId: string, @CurrentUser() user: AuthUser) {
    return this.previews.preview(user.id, gymId);
  }
}
