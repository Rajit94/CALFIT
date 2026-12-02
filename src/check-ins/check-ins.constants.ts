// Fixed values for check-ins and streaks.

// QR tokens: a new one every 60 seconds; the previous one is still accepted, so a token lives at most ~2 minutes.
export const QR_WINDOW_SECONDS = 60;
export const QR_ACCEPTED_PAST_WINDOWS = 1;
export const QR_MAX_TOKEN_LENGTH = 100;
export const QR_PAYLOAD_PREFIX = 'calfit://check-in';

// Location: the reported GPS accuracy must be this good or better, and the person within the gym's radius.
export const MAX_GPS_ACCURACY_M = 100;

// Owner actions, in IST calendar days.
export const VOID_WINDOW_DAYS = 7; // today and the 7 days before
export const ATTENDANCE_MAX_DAYS_BACK = 90;

// The rest-day rule lives in app_config so it can be tuned without a deploy.
export const REST_DAY_CONFIG_KEY = 'streak.rest_day';
export const DEFAULT_REST_DAY = { windowDays: 7, allowed: 1 } as const;

// One interactive transaction per streak change, run again on a lost race.
export const STREAK_TX_OPTIONS = { maxWait: 5_000, timeout: 15_000 };
export const STREAK_TX_ATTEMPTS = 3;

export const PAGE_DEFAULT_LIMIT = 50;
export const PAGE_MAX_LIMIT = 100;
