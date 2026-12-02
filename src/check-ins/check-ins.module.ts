import { Module } from '@nestjs/common';
import { GymsModule } from '../gyms/gyms.module.js';
import { CheckInsController } from './check-ins.controller.js';
import { CheckInsService } from './check-ins.service.js';
import { MyStreakController } from './my-streak.controller.js';
import { StreakConfigService } from './streak-config.js';
import { StreakService } from './streak.service.js';

// GymsModule exports GymAccessService. Holidays and memberships are only read here.
@Module({
  imports: [GymsModule],
  controllers: [CheckInsController, MyStreakController],
  providers: [StreakConfigService, StreakService, CheckInsService],
})
export class CheckInsModule {}
