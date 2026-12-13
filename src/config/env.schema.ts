import { z } from 'zod';

const intWithDefault = (def: number, min: number, max: number) =>
  z.coerce.number().int().min(min).max(max).default(def);

// An optional setting left blank in the environment (NAME=) counts as not set.
const blankAsUnset = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), schema.optional()).optional();

const envObjectSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    DATABASE_URL: z
      .string()
      .min(1, 'DATABASE_URL is required')
      .refine((v) => /^postgres(ql)?:\/\//.test(v), 'DATABASE_URL must start with postgresql://'),

    // --- Authentication ---
    JWT_ACCESS_SECRET: z.string().min(32, 'JWT_ACCESS_SECRET must be at least 32 characters'),
    JWT_ACCESS_TTL_SECONDS: intWithDefault(900, 60, 3600),
    REFRESH_TTL_DAYS: intWithDefault(30, 1, 90),

    // --- OTP ---
    OTP_PEPPER: z.string().min(32, 'OTP_PEPPER must be at least 32 characters'),
    OTP_PROVIDER: z.enum(['console', 'msg91']).default('console'),
    MSG91_AUTH_KEY: blankAsUnset(z.string().trim().min(1)),
    MSG91_OTP_TEMPLATE_ID: blankAsUnset(z.string().trim().min(1)),
    OTP_DEV_FIXED_CODE: z
      .string()
      .regex(/^\d{6}$/, 'OTP_DEV_FIXED_CODE must be exactly 6 digits')
      .optional(),
    OTP_TTL_SECONDS: intWithDefault(300, 60, 900),
    OTP_MAX_ATTEMPTS: intWithDefault(5, 1, 10),
    OTP_RESEND_COOLDOWN_SECONDS: intWithDefault(30, 0, 600),
    OTP_MAX_SENDS_PER_PHONE_PER_HOUR: intWithDefault(5, 1, 50),
    OTP_MAX_SENDS_PER_IP_PER_HOUR: intWithDefault(20, 1, 500),

    // --- Pilot admin and push ---
    // Unset: the internal admin routes answer 404.
    ADMIN_API_KEY: blankAsUnset(z.string().min(32, 'ADMIN_API_KEY must be at least 32 characters')),
    // Unset: notifications are stored in-app only and nothing is pushed.
    EXPO_ACCESS_TOKEN: blankAsUnset(z.string().trim().min(1)),

    // --- WhatsApp ---
    // disabled: nothing is ever sent. console: development and tests only; logs one masked line instead of sending.
    // Real providers are added here when one is chosen.
    WHATSAPP_PROVIDER: z.enum(['disabled', 'console']).default('disabled'),
    // Turns the scheduled fee reminder job on. Only the exact lowercase words true or false are accepted,
    // because a loose conversion would read the text "false" as true.
    FEE_REMINDERS_JOB_ENABLED: z
      .enum(['true', 'false'], { message: 'FEE_REMINDERS_JOB_ENABLED must be true or false' })
      .default('false')
      .transform((v) => v === 'true'),
  })
  .refine((env) => !(env.NODE_ENV === 'production' && env.OTP_DEV_FIXED_CODE !== undefined), {
    message: 'OTP_DEV_FIXED_CODE must not be set when NODE_ENV=production',
    path: ['OTP_DEV_FIXED_CODE'],
  });

export const envSchema = envObjectSchema
  .refine((env) => !(env.NODE_ENV === 'production' && env.OTP_PROVIDER === 'console'), {
    message: 'OTP_PROVIDER=console is for development and test only; configure a real SMS provider for production',
    path: ['OTP_PROVIDER'],
  })
  .refine((env) => env.OTP_PROVIDER !== 'msg91' || !!env.MSG91_AUTH_KEY, {
    message: 'MSG91_AUTH_KEY is required when OTP_PROVIDER=msg91',
    path: ['MSG91_AUTH_KEY'],
  })
  .refine((env) => env.OTP_PROVIDER !== 'msg91' || !!env.MSG91_OTP_TEMPLATE_ID, {
    message: 'MSG91_OTP_TEMPLATE_ID is required when OTP_PROVIDER=msg91',
    path: ['MSG91_OTP_TEMPLATE_ID'],
  })
  .refine((env) => !(env.NODE_ENV === 'production' && env.WHATSAPP_PROVIDER === 'console'), {
    message: 'WHATSAPP_PROVIDER=console is for development only; use disabled or a real WhatsApp provider in production',
    path: ['WHATSAPP_PROVIDER'],
  });

export type Env = z.infer<typeof envSchema>;
