import { Module } from '@nestjs/common';
import { GymsModule } from '../gyms/gyms.module.js';
import { DashboardController } from './dashboard.controller.js';
import { DashboardService } from './dashboard.service.js';

// GymsModule exports GymAccessService. Everything here is read only.
@Module({
  imports: [GymsModule],
  controllers: [DashboardController],
  providers: [DashboardService],
})
export class DashboardModule {}
