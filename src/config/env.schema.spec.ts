import { describe, expect, it } from 'vitest';
import { envSchema } from './env.schema.js';

describe('envSchema', () => {
  const base = {
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/calfit',
    JWT_ACCESS_SECRET: 'a'.repeat(32),
    OTP_PEPPER: 'b'.repeat(32),
  };

  it('applies defaults', () => {
    const env = envSchema.parse(base);
    expect(env.PORT).toBe(3000);
    expect(env.NODE_ENV).toBe('development');
  });

  it('coerces PORT to a number', () => {
    expect(envSchema.parse({ ...base, PORT: '4000' }).PORT).toBe(4000);
  });

  it('rejects a missing DATABASE_URL', () => {
    const { DATABASE_URL: _omit, ...rest } = base;
    expect(envSchema.safeParse(rest).success).toBe(false);
  });

  it('rejects a non-postgres DATABASE_URL', () => {
    expect(envSchema.safeParse({ ...base, DATABASE_URL: 'mysql://x/y' }).success).toBe(false);
  });

  it('requires a JWT secret of at least 32 characters', () => {
    expect(envSchema.safeParse({ ...base, JWT_ACCESS_SECRET: 'short' }).success).toBe(false);
    const { JWT_ACCESS_SECRET: _omit, ...rest } = base;
    expect(envSchema.safeParse(rest).success).toBe(false);
  });

  it('requires an OTP pepper of at least 32 characters', () => {
    expect(envSchema.safeParse({ ...base, OTP_PEPPER: 'short' }).success).toBe(false);
    const { OTP_PEPPER: _omit, ...rest } = base;
    expect(envSchema.safeParse(rest).success).toBe(false);
  });

  it('applies the auth and OTP defaults', () => {
    const env = envSchema.parse(base);
    expect(env.JWT_ACCESS_TTL_SECONDS).toBe(900);
    expect(env.REFRESH_TTL_DAYS).toBe(30);
    expect(env.OTP_TTL_SECONDS).toBe(300);
    expect(env.OTP_MAX_ATTEMPTS).toBe(5);
    expect(env.OTP_RESEND_COOLDOWN_SECONDS).toBe(30);
    expect(env.OTP_MAX_SENDS_PER_PHONE_PER_HOUR).toBe(5);
    expect(env.OTP_MAX_SENDS_PER_IP_PER_HOUR).toBe(20);
    expect(env.OTP_PROVIDER).toBe('console');
  });

  it('rejects the dev OTP code in production', () => {
    const result = envSchema.safeParse({
      ...base,
      NODE_ENV: 'production',
      OTP_DEV_FIXED_CODE: '123456',
    });
    expect(result.success).toBe(false);
  });

  it('allows the dev OTP code in development', () => {
    const result = envSchema.safeParse({
      ...base,
      NODE_ENV: 'development',
      OTP_DEV_FIXED_CODE: '123456',
    });
    expect(result.success).toBe(true);
  });

  it('rejects OTP_PROVIDER=console in production', () => {
    const result = envSchema.safeParse({ ...base, NODE_ENV: 'production', OTP_PROVIDER: 'console' });
    expect(result.success).toBe(false);
  });

  it('allows production with MSG91 and rejects missing MSG91 credentials', () => {
    const production = { ...base, NODE_ENV: 'production', OTP_PROVIDER: 'msg91' };
    expect(envSchema.safeParse(production).success).toBe(false);
    expect(envSchema.safeParse({
      ...production,
      MSG91_AUTH_KEY: 'msg91-secret',
      MSG91_OTP_TEMPLATE_ID: 'approved-template',
    }).success).toBe(true);
    expect(envSchema.safeParse({
      ...production,
      MSG91_AUTH_KEY: 'msg91-secret',
    }).success).toBe(false);
  });

  it('refuses the fixed development code in production even with a real provider', () => {
    const production = {
      ...base, NODE_ENV: 'production', OTP_PROVIDER: 'msg91', MSG91_AUTH_KEY: 'msg91-secret', MSG91_OTP_TEMPLATE_ID: 'approved-template',
    };
    expect(envSchema.safeParse(production).success).toBe(true);
    expect(envSchema.safeParse({ ...production, OTP_DEV_FIXED_CODE: '123456' }).success).toBe(false);
    expect(envSchema.safeParse({ ...production, MSG91_AUTH_KEY: '  ' }).success).toBe(false);
  });

  it('treats blank optional secrets as unset, and refuses a short admin key', () => {
    const blank = envSchema.parse({ ...base, ADMIN_API_KEY: '', EXPO_ACCESS_TOKEN: ' ' });
    expect([blank.ADMIN_API_KEY, blank.EXPO_ACCESS_TOKEN]).toEqual([undefined, undefined]);
    expect(envSchema.safeParse({ ...base, ADMIN_API_KEY: 'short' }).success).toBe(false);
    expect(envSchema.parse({ ...base, ADMIN_API_KEY: 'k'.repeat(32) }).ADMIN_API_KEY).toBe('k'.repeat(32));
  });

  it('rejects a malformed dev OTP code', () => {
    expect(envSchema.safeParse({ ...base, OTP_DEV_FIXED_CODE: '12345' }).success).toBe(false);
  });

  it('defaults WhatsApp to disabled and the fee reminder job to off', () => {
    const env = envSchema.parse(base);
    expect(env.WHATSAPP_PROVIDER).toBe('disabled');
    expect(env.FEE_REMINDERS_JOB_ENABLED).toBe(false);
  });

  it('allows WHATSAPP_PROVIDER=console in development and test', () => {
    for (const NODE_ENV of ['development', 'test']) {
      expect(envSchema.parse({ ...base, NODE_ENV, WHATSAPP_PROVIDER: 'console' }).WHATSAPP_PROVIDER).toBe('console');
    }
  });

  it('rejects WHATSAPP_PROVIDER=console in production', () => {
    // OTP_PROVIDER also defaults to console, which production refuses too, so look at which field is refused.
    const refused = (env: Record<string, string>) => {
      const result = envSchema.safeParse({ ...base, NODE_ENV: 'production', ...env });
      return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
    };
    expect(refused({ WHATSAPP_PROVIDER: 'console' })).toContain('WHATSAPP_PROVIDER');
    expect(refused({ WHATSAPP_PROVIDER: 'disabled' })).not.toContain('WHATSAPP_PROVIDER');
    expect(refused({})).not.toContain('WHATSAPP_PROVIDER');
  });

  it('rejects an unknown WhatsApp provider', () => {
    for (const WHATSAPP_PROVIDER of ['meta', 'Console', '']) {
      expect(envSchema.safeParse({ ...base, WHATSAPP_PROVIDER }).success).toBe(false);
    }
  });

  it('accepts only lowercase true or false for FEE_REMINDERS_JOB_ENABLED', () => {
    expect(envSchema.parse({ ...base, FEE_REMINDERS_JOB_ENABLED: 'true' }).FEE_REMINDERS_JOB_ENABLED).toBe(true);
    expect(envSchema.parse({ ...base, FEE_REMINDERS_JOB_ENABLED: 'false' }).FEE_REMINDERS_JOB_ENABLED).toBe(false);
    for (const value of ['TRUE', 'True', '1', '0', 'yes', 'no', 'on', '']) {
      expect([value, envSchema.safeParse({ ...base, FEE_REMINDERS_JOB_ENABLED: value }).success]).toEqual([value, false]);
    }
  });
});
