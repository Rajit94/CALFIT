import { Module } from '@nestjs/common';
import { GymsModule } from '../gyms/gyms.module.js';
import { MyPlansController } from './my-plans.controller.js';
import { MyPlansService } from './my-plans.service.js';
import { PlanAssignmentsController } from './plan-assignments.controller.js';
import { PlanSendingService } from './plan-sending.service.js';
import { StaffAccessService } from './staff-access.js';
import { TemplatesController } from './templates.controller.js';
import { TemplatesService } from './templates.service.js';

// GymsModule exports GymAccessService. Trainer rows and assignments are only read here.
@Module({
  imports: [GymsModule],
  controllers: [TemplatesController, PlanAssignmentsController, MyPlansController],
  providers: [StaffAccessService, TemplatesService, PlanSendingService, MyPlansService],
})
export class PlansModule {}
