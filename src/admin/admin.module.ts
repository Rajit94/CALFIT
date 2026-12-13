import { Module } from '@nestjs/common';
import { AdminApiKeyGuard } from './admin-api-key.guard.js';
import { AdminGymsService } from './admin-gyms.service.js';
import { AdminController } from './admin.controller.js';
import { AdminService } from './admin.service.js';

@Module({ controllers: [AdminController], providers: [AdminApiKeyGuard, AdminGymsService, AdminService] })
export class AdminModule {}
