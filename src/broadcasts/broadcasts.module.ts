import { Module } from '@nestjs/common';
import { GymsModule } from '../gyms/gyms.module.js';
import { BroadcastsController } from './broadcasts.controller.js';
import { BroadcastsService } from './broadcasts.service.js';

// GymsModule exports GymAccessService. Memberships are only read here (to count recipients).
@Module({
  imports: [GymsModule],
  controllers: [BroadcastsController],
  providers: [BroadcastsService],
})
export class BroadcastsModule {}
