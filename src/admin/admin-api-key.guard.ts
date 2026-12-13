import { Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Env } from '../config/env.schema.js';

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

@Injectable()
export class AdminApiKeyGuard implements CanActivate {
  constructor(private readonly config: ConfigService<Env, true>) {}

  canActivate(context: ExecutionContext): boolean {
    const configured = this.config.get('ADMIN_API_KEY', { infer: true });
    if (!configured) throw new NotFoundException();
    const request = context.switchToHttp().getRequest<{ headers: Record<string, string | string[] | undefined> }>();
    const supplied = request.headers['x-admin-api-key'];
    // Equal-length digests, so the comparison reveals nothing about the key, not even its length.
    if (typeof supplied !== 'string' || !timingSafeEqual(digest(supplied), digest(configured))) {
      throw new UnauthorizedException({ code: 'ADMIN_API_KEY_INVALID', message: 'Invalid admin API key.' });
    }
    return true;
  }
}
