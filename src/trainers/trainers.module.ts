import { Module } from '@nestjs/common';
import { GymsModule } from '../gyms/gyms.module.js';
import { TrainersController } from './trainers.controller.js';
import { TrainersService } from './trainers.service.js';

// GymsModule exports GymAccessService.
@Module({
  imports: [GymsModule],
  controllers: [TrainersController],
  providers: [TrainersService],
})
export class TrainersModule {}
