import { APP_GUARD, Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { AdminApiKeyGuard } from '../admin/admin-api-key.guard.js';
import { AdminController } from '../admin/admin.controller.js';
import { AppController } from '../app.controller.js';
import { HealthController } from '../health/health.controller.js';
import { AuthMeController } from './auth-me.controller.js';
import { GymsController } from '../gyms/gyms.controller.js';
import { FeesController } from '../fees/fees.controller.js';
import { PlansController } from '../fees/plans.controller.js';
import { InvitationController } from '../members/invitation.controller.js';
import { MembersController } from '../members/members.controller.js';
import { NotificationsController } from '../notifications/notifications.controller.js';
import { UsersController } from '../users/users.controller.js';
import { SessionController } from './session.controller.js';
import { AuthController } from './auth.controller.js';
import { AuthModule } from './auth.module.js';
import { JwtAuthGuard } from './jwt-auth.guard.js';
import { IS_PUBLIC_KEY } from './public.decorator.js';

// Safety net: the guard protects everything by default, so routes that MUST stay open
// are listed here. If one loses its @Public() sign, these tests fail before users are locked out.
const reflector = new Reflector();
const isPublic = (target: object): boolean => reflector.get(IS_PUBLIC_KEY, target) === true;

describe('public routes', () => {
  it('keeps the OTP endpoints public', () => {
    expect(isPublic(AuthController.prototype.requestOtp)).toBe(true);
    expect(isPublic(AuthController.prototype.verifyOtp)).toBe(true);
  });

  it('keeps the health check and the root route public', () => {
    expect(isPublic(HealthController)).toBe(true);
    expect(isPublic(AppController)).toBe(true);
  });

  it('keeps refresh and logout public, because they are used when the access token has expired', () => {
    expect(isPublic(SessionController.prototype.refresh)).toBe(true);
    expect(isPublic(SessionController.prototype.logout)).toBe(true);
  });

  it('keeps logout-all protected', () => {
    expect(isPublic(SessionController.prototype.logoutAll)).toBe(false);
    expect(isPublic(SessionController)).toBe(false);
  });

  it('keeps /auth/me protected', () => {
    expect(isPublic(AuthMeController)).toBe(false);
    expect(isPublic(AuthMeController.prototype.getMe)).toBe(false);
  });

  it('keeps every fees, plans and invitation route protected', () => {
    for (const controller of [PlansController, FeesController, InvitationController]) {
      expect(isPublic(controller)).toBe(false);
    }
    for (const name of ['list', 'create', 'update'] as const) {
      expect(isPublic(PlansController.prototype[name])).toBe(false);
    }
    for (const name of ['assignFee', 'listFees', 'getFee', 'recordPayment', 'reversePayment', 'waiveFee', 'myFees'] as const) {
      expect(isPublic(FeesController.prototype[name])).toBe(false);
    }
    expect(isPublic(InvitationController.prototype.accept)).toBe(false);
  });

  it('keeps every members route protected', () => {
    expect(isPublic(MembersController)).toBe(false);
    for (const name of ['list', 'summary', 'getMember', 'addMember', 'removeMember', 'setWhatsappConsent'] as const) {
      expect(isPublic(MembersController.prototype[name])).toBe(false);
    }
  });

  it('keeps every gym route protected', () => {
    expect(isPublic(GymsController)).toBe(false);
    for (const name of [
      'create', 'preview', 'join', 'getGym', 'updateGym', 'listJoinRequests',
      'approve', 'reject', 'listHolidays', 'addHoliday', 'removeHoliday',
    ] as const) {
      expect(isPublic(GymsController.prototype[name])).toBe(false);
    }
  });

  it('keeps notifications protected, and the admin routes behind the admin key instead of a user token', () => {
    expect(isPublic(NotificationsController)).toBe(false);
    for (const name of ['list', 'markRead', 'registerDevice', 'unregisterDevice'] as const) {
      expect(isPublic(NotificationsController.prototype[name])).toBe(false);
    }
    expect(isPublic(AdminController)).toBe(true);
    expect(Reflect.getMetadata('__guards__', AdminController)).toEqual([AdminApiKeyGuard]);
  });

  it('keeps every profile route protected', () => {
    expect(isPublic(UsersController)).toBe(false);
    for (const name of ['usernameAvailable', 'setupProfile', 'updateProfile', 'requestGuardian', 'verifyGuardian'] as const) {
      expect(isPublic(UsersController.prototype[name])).toBe(false);
    }
  });

  it('registers JwtAuthGuard globally from AuthModule', () => {
    const providers = Reflect.getMetadata('providers', AuthModule) as Array<{
      provide?: unknown;
      useClass?: unknown;
    }>;
    expect(providers.some((p) => p.provide === APP_GUARD && p.useClass === JwtAuthGuard)).toBe(true);
  });
});