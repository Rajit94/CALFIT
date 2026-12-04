import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ConsoleWhatsAppSender,
  DisabledWhatsAppSender,
  createWhatsAppSender,
  readWhatsAppProvider,
} from './whatsapp-sender.js';

const config = (values: Record<string, unknown>) => ({ get: (key: string) => values[key] }) as never;
const message = {
  to: '+919876543210',
  templateName: 'fee_due_today',
  language: 'en',
  parameters: ['Asha', 'Iron Gym', '1,499.00', '04 Dec 2026'],
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('DisabledWhatsAppSender', () => {
  it('is never configured, refuses without retry and logs nothing', async () => {
    const logs = [vi.spyOn(Logger.prototype, 'warn'), vi.spyOn(Logger.prototype, 'log'), vi.spyOn(Logger.prototype, 'error')];
    const sender = new DisabledWhatsAppSender();
    expect([sender.provider, sender.isConfigured()]).toEqual(['disabled', false]);
    expect(await sender.send()).toEqual({ outcome: 'REJECTED', errorCode: 'PROVIDER_DISABLED', retryable: false });
    for (const spy of logs) expect(spy).not.toHaveBeenCalled();
  });
});

describe('ConsoleWhatsAppSender', () => {
  it('is configured in development and test only', () => {
    expect(new ConsoleWhatsAppSender(config({ NODE_ENV: 'development' })).isConfigured()).toBe(true);
    expect(new ConsoleWhatsAppSender(config({ NODE_ENV: 'test' })).isConfigured()).toBe(true);
    expect(new ConsoleWhatsAppSender(config({ NODE_ENV: 'production' })).isConfigured()).toBe(false);
  });

  it('logs the masked phone, template name and parameter count, never the full phone or parameter values', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const result = await new ConsoleWhatsAppSender(config({ NODE_ENV: 'development' })).send(message);
    expect(result.outcome).toBe('ACCEPTED');
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain('+91******3210');
    expect(line).toContain('fee_due_today');
    expect(line).toContain('4 parameter(s)');
    expect(line).not.toContain('+919876543210');
    for (const value of message.parameters) expect([value, line.includes(value)]).toEqual([value, false]);
  });

  it('returns a new console message id each time', async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const sender = new ConsoleWhatsAppSender(config({ NODE_ENV: 'test' }));
    const first = await sender.send(message);
    const second = await sender.send(message);
    if (first.outcome !== 'ACCEPTED' || second.outcome !== 'ACCEPTED') throw new Error('expected ACCEPTED');
    expect(first.providerMessageId).toMatch(/^console-[0-9a-f-]{36}$/);
    expect(first.providerMessageId).not.toBe(second.providerMessageId);
  });

  it('refuses in production without logging anything', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn');
    const result = await new ConsoleWhatsAppSender(config({ NODE_ENV: 'production' })).send(message);
    expect(result).toEqual({ outcome: 'REJECTED', errorCode: 'PROVIDER_NOT_ALLOWED', retryable: false });
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('choosing the sender', () => {
  it('uses the console sender only for exactly "console"', () => {
    expect(createWhatsAppSender(config({ WHATSAPP_PROVIDER: 'console', NODE_ENV: 'test' }))).toBeInstanceOf(ConsoleWhatsAppSender);
    for (const value of ['disabled', undefined, '', 'Console', 'meta']) {
      expect([value, readWhatsAppProvider(config({ WHATSAPP_PROVIDER: value }))]).toEqual([value, 'disabled']);
      expect(createWhatsAppSender(config({ WHATSAPP_PROVIDER: value }))).toBeInstanceOf(DisabledWhatsAppSender);
    }
  });
});
