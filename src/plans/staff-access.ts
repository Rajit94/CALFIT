import { Injectable } from '@nestjs/common';
import { GymAccessService } from '../gyms/gym-access.service.js';
import type { GymAccess } from '../gyms/gym-access.service.js';
import { gymForbidden } from '../gyms/gym-errors.js';
import { PrismaService } from '../prisma/prisma.service.js';

export interface Staff {
  access: GymAccess;
  userId: string;
  isOwner: boolean;
  trainerRowId: string | null; // the caller's ACTIVE TRAINER row, if any
}

// "Staff" = the owner or an ACTIVE trainer of the gym. Everyone else active in the gym gets GYM_FORBIDDEN,
// and people who are not active in the gym get GYM_NOT_FOUND (from requireMember).
@Injectable()
export class StaffAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: GymAccessService,
  ) {}

  async requireStaff(userId: string, gymId: string): Promise<Staff> {
    const access = await this.access.requireMember(userId, gymId);
    const isOwner = access.roles.includes('OWNER');
    let trainerRowId: string | null = null;
    if (access.roles.includes('TRAINER')) {
      const row = await this.prisma.gymMember.findFirst({
        where: { gymId, userId, role: 'TRAINER', status: 'ACTIVE' },
        select: { id: true },
      });
      trainerRowId = row?.id ?? null;
    }
    if (!isOwner && trainerRowId === null) throw gymForbidden();
    return { access, userId, isOwner, trainerRowId };
  }

  assertWritable(staff: Staff): void {
    this.access.assertWritable(staff.access);
  }
}
