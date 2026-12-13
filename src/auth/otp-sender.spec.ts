import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConsoleOtpSender, createOtpSender, Msg91OtpSender } from './otp-sender.js';

const config = (env: string) => ({ get: () => env }) as never;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Msg91OtpSender', () => {
  const config = {
    get: (key: string) => ({
      NODE_ENV: 'production',
      MSG91_AUTH_KEY: 'test-auth-key',
      MSG91_OTP_TEMPLATE_ID: 'approved-template',
    })[key],
  } as never;

  it('sends CALFIT generated OTP with the approved template without logging the code', async () => {
    const fetchMock = vi.fn(async (_url: URL, _init: RequestInit) => new Response(JSON.stringify({ type: 'success', message: 'queued' }), { status: 200 }));
    const warned = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', fetchMock);
    await new Msg91OtpSender(config).send('+919876543210', '123456');
    const [input, init] = fetchMock.mock.calls[0]!;
    const url = new URL(String(input));
    expect(url.pathname).toBe('/api/v5/otp');
    expect(url.searchParams.get('template_id')).toBe('approved-template');
    expect(url.searchParams.get('mobile')).toBe('919876543210');
    expect(url.searchParams.get('otp')).toBe('123456');
    expect(new Headers(init.headers).get('authkey')).toBe('test-auth-key');
    expect(url.href).not.toContain('test-auth-key');
    expect(warned).not.toHaveBeenCalled();
  });

  it('rejects provider errors without exposing response data', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ type: 'error', message: '+919876543210' }), { status: 200 })));
    const warned = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const error = await new Msg91OtpSender(config).send('+919876543210', '123456').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(`${String(error)} ${JSON.stringify(warned.mock.calls)}`).not.toMatch(/9876543210|123456/);
  });

  it('hides network errors, whose text could contain the request URL and so the code', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('connect failed https://x/?otp=123456'); }));
    const warned = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const error = await new Msg91OtpSender(config).send('+919876543210', '123456').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(`${String(error)} ${JSON.stringify(warned.mock.calls)}`).not.toContain('123456');
  });

  it('is chosen by OTP_PROVIDER', () => {
    const provider = (value: string) => createOtpSender({ get: () => value } as never);
    expect(provider('msg91')).toBeInstanceOf(Msg91OtpSender);
    expect(provider('console')).toBeInstanceOf(ConsoleOtpSender);
  });
});

describe('ConsoleOtpSender', () => {
  it('logs the code in development without printing the full phone number', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await new ConsoleOtpSender(config('development')).send('+919876543210', '123456');
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain('123456');
    expect(line).toContain('+91******3210');
    expect(line).not.toContain('+919876543210');
  });

  it('refuses to run in production', async () => {
    await expect(
      new ConsoleOtpSender(config('production')).send('+919876543210', '123456'),
    ).rejects.toThrow();
  });
});
