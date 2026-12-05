import { Module } from '@nestjs/common';
import { GymsModule } from '../gyms/gyms.module.js';
import { WhatsAppModule } from '../whatsapp/whatsapp.module.js';
import { ReminderAvailabilityService } from './reminder-availability.service.js';
import { ReminderJobService } from './reminder-job.service.js';
import { ReminderQueueService } from './reminder-queue.service.js';
import { ReminderSendService } from './reminder-send.service.js';
import { ReminderSettingsController } from './reminder-settings.controller.js';
import { ReminderSettingsService } from './reminder-settings.service.js';

// WhatsApp fee reminders. GymsModule exports GymAccessService; WhatsAppModule exports the WhatsAppSender
// chosen by WHATSAPP_PROVIDER.
@Module({
  imports: [GymsModule, WhatsAppModule],
  controllers: [ReminderSettingsController],
  providers: [ReminderAvailabilityService, ReminderSettingsService, ReminderQueueService, ReminderSendService, ReminderJobService],
  exports: [ReminderQueueService, ReminderSendService],
})
export class FeeRemindersModule {}
