import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { maskPhone } from '../auth/validation.js';
import type { Env } from '../config/env.schema.js';

// Provider-independent WhatsApp sending. Business-initiated messages are always pre-approved templates.

export type WhatsAppProviderName = 'disabled' | 'console';

export interface WhatsAppTemplateMessage {
  to: string; // E.164, the member's verified account phone
  templateName: string;
  language: string;
  parameters: string[]; // template placeholders {{1}}..{{n}}, in order
}

// ACCEPTED: the provider took the message. REJECTED: it definitely did not (the caller returns the allowance;
// it may retry only when retryable). UNKNOWN: we cannot tell, e.g. a timeout (the caller keeps the allowance and
// never resends). errorCode is always a short code of our own, never provider text, which can echo phone numbers.
export type WhatsAppSendResult =
  | { outcome: 'ACCEPTED'; providerMessageId: string }
  | { outcome: 'REJECTED'; errorCode: string; retryable: boolean }
  | { outcome: 'UNKNOWN'; errorCode: string };

// Senders report provider outcomes as results and do not throw for them.
export abstract class WhatsAppSender {
  abstract readonly provider: WhatsAppProviderName;
  abstract isConfigured(): boolean;
  abstract send(message: WhatsAppTemplateMessage): Promise<WhatsAppSendResult>;
}

// The default. Never configured, never contacts anything, never logs.
export class DisabledWhatsAppSender extends WhatsAppSender {
  readonly provider = 'disabled' as const;

  isConfigured(): boolean {
    return false;
  }

  async send(): Promise<WhatsAppSendResult> {
    return { outcome: 'REJECTED', errorCode: 'PROVIDER_DISABLED', retryable: false };
  }
}

// Development and tests only: logs one line instead of sending. The line holds the masked phone, the template
// name and the number of parameters, never the parameter values (they carry the member's name and amount owed).
// The env schema refuses WHATSAPP_PROVIDER=console in production; this class refuses as well.
@Injectable()
export class ConsoleWhatsAppSender extends WhatsAppSender {
  readonly provider = 'console' as const;
  private readonly logger = new Logger(ConsoleWhatsAppSender.name);

  constructor(private readonly config: ConfigService<Env, true>) {
    super();
  }

  isConfigured(): boolean {
    return !this.inProduction();
  }

  async send(message: WhatsAppTemplateMessage): Promise<WhatsAppSendResult> {
    if (this.inProduction()) return { outcome: 'REJECTED', errorCode: 'PROVIDER_NOT_ALLOWED', retryable: false };
    this.logger.warn(
      `DEV WhatsApp template "${message.templateName}" (${message.language}) to ${maskPhone(message.to)} ` +
        `with ${message.parameters.length} parameter(s)`,
    );
    return { outcome: 'ACCEPTED', providerMessageId: `console-${randomUUID()}` };
  }

  private inProduction(): boolean {
    return this.config.get('NODE_ENV', { infer: true }) === 'production';
  }
}

// Fail safe: anything other than exactly "console" (including a missing value) means disabled.
export function readWhatsAppProvider(config: ConfigService<Env, true>): WhatsAppProviderName {
  const value: unknown = config.get('WHATSAPP_PROVIDER', { infer: true });
  return value === 'console' ? 'console' : 'disabled';
}

export function createWhatsAppSender(config: ConfigService<Env, true>): WhatsAppSender {
  return readWhatsAppProvider(config) === 'console' ? new ConsoleWhatsAppSender(config) : new DisabledWhatsAppSender();
}
