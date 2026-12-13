import { Module } from '@nestjs/common';
import { GymsModule } from '../gyms/gyms.module.js';
import { WhatsAppModule } from '../whatsapp/whatsapp.module.js';
import { ReminderActivityController } from './reminder-activity.controller.js';
import { ReminderAvailabilityService } from './reminder-availability.service.js';
import { ReminderHistoryService } from './reminder-history.service.js';
import { ReminderJobService } from './reminder-job.service.js';
import { ReminderPreviewService } from './reminder-preview.service.js';
import { ReminderPushService } from './reminder-push.service.js';
import { ReminderQueueService } from './reminder-queue.service.js';
import { ReminderSendService } from './reminder-send.service.js';
import { ReminderSettingsController } from './reminder-settings.controller.js';
import { ReminderSettingsService } from './reminder-settings.service.js';

// WhatsApp fee reminders. GymsModule exports GymAccessService; WhatsAppModule exports the WhatsAppSender
// chosen by WHATSAPP_PROVIDER. ReminderPushService sends in-app and push reminders whether or not WhatsApp is available.
@Module({
  imports: [GymsModule, WhatsAppModule],
  controllers: [ReminderSettingsController, ReminderActivityController],
  providers: [
    ReminderAvailabilityService,
    ReminderSettingsService,
    ReminderQueueService,
    ReminderSendService,
    ReminderJobService,
    ReminderPushService,
    ReminderHistoryService,
    ReminderPreviewService,
  ],
  exports: [ReminderQueueService, ReminderSendService],
})
export class FeeRemindersModule {}
