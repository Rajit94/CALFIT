import { Module } from '@nestjs/common';
import { FeesModule } from '../fees/fees.module.js';
import { GymsModule } from '../gyms/gyms.module.js';
import { MembersModule } from '../members/members.module.js';
import { MemberImportsController } from './member-imports.controller.js';
import { MemberImportsService } from './member-imports.service.js';

// GymsModule exports GymAccessService; MembersModule and FeesModule export the services whose rules the import reuses.
@Module({
  imports: [GymsModule, MembersModule, FeesModule],
  controllers: [MemberImportsController],
  providers: [MemberImportsService],
})
export class MemberImportsModule {}
