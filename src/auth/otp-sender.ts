import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.schema.js';
import { maskPhone } from './validation.js';

// Contract for anything that can deliver an OTP (SMS provider, WhatsApp, ...).
export abstract class OtpSender {
  abstract send(phone: string, code: string): Promise<void>;
}

// Development only: prints the code to the server log. The env schema refuses
// OTP_PROVIDER=console in production, and this class refuses as well.
@Injectable()
export class ConsoleOtpSender extends OtpSender {
  private readonly logger = new Logger(ConsoleOtpSender.name);

  constructor(private readonly config: ConfigService<Env, true>) {
    super();
  }

  async send(phone: string, code: string): Promise<void> {
    if (this.config.get('NODE_ENV', { infer: true }) === 'production') {
      throw new Error('ConsoleOtpSender cannot be used in production');
    }
    this.logger.warn(`DEV OTP for ${maskPhone(phone)}: ${code}`);
  }
}

// MSG91's OTP endpoint accepts a caller-generated code and sends it through an approved OTP template.
// The token/code is never placed in logs; provider errors are reduced to a generic failure upstream.
@Injectable()
export class Msg91OtpSender extends OtpSender {
  private readonly logger = new Logger(Msg91OtpSender.name);
  private readonly endpoint = 'https://control.msg91.com/api/v5/otp';

  constructor(private readonly config: ConfigService<Env, true>) {
    super();
  }

  async send(phone: string, code: string): Promise<void> {
    const authKey = this.config.get('MSG91_AUTH_KEY', { infer: true });
    const templateId = this.config.get('MSG91_OTP_TEMPLATE_ID', { infer: true });
    if (!authKey || !templateId) throw new Error('MSG91 OTP provider is not configured');
    if (this.config.get('NODE_ENV', { infer: true }) === 'production' && !/^\+91[6-9]\d{9}$/.test(phone)) {
      throw new Error('MSG91 pilot OTP delivery only supports Indian mobile numbers');
    }

    const mobile = phone.startsWith('+') ? phone.slice(1) : phone;
    const url = new URL(this.endpoint);
    url.searchParams.set('template_id', templateId);
    url.searchParams.set('mobile', mobile);
    url.searchParams.set('otp', code);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8_000);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { authkey: authKey, 'content-type': 'application/json', accept: 'application/json' },
        body: '{}',
        signal: controller.signal,
      });
      const result: unknown = await response.json().catch(() => null);
      if (!response.ok || !isMsg91Success(result)) {
        this.logger.warn(`MSG91 OTP delivery failed with HTTP ${response.status}`);
        throw new ServiceUnavailableException('OTP provider rejected the request');
      }
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      this.logger.warn('MSG91 OTP delivery request failed');
      throw new ServiceUnavailableException('OTP provider request failed');
    } finally {
      clearTimeout(timeout);
    }
  }
}

function isMsg91Success(value: unknown): boolean {
  return !!value && typeof value === 'object' && 'type' in value && value.type === 'success';
}

export function createOtpSender(config: ConfigService<Env, true>): OtpSender {
  return config.get('OTP_PROVIDER', { infer: true }) === 'msg91'
    ? new Msg91OtpSender(config)
    : new ConsoleOtpSender(config);
}
