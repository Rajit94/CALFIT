import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  QR_ACCEPTED_PAST_WINDOWS,
  QR_MAX_TOKEN_LENGTH,
  QR_PAYLOAD_PREFIX,
  QR_WINDOW_SECONDS,
} from './check-ins.constants.js';

// Check-in QR tokens: "v1.<window>.<mac>".
//   window = floor(server time in seconds / 60)
//   mac    = base64url(HMAC-SHA256(gym.qrSecret, "calfit:checkin:v1:<gymId>:<window>"))
// The gym id is part of the signed text, so a token from one gym never works at another. Only the server
// clock is used, both to issue and to check. The secret never leaves this file's callers.

const TOKEN = /^v1\.(\d{1,12})\.([A-Za-z0-9_-]{43})$/;

export type QrVerdict = 'OK' | 'INVALID' | 'EXPIRED';

export interface IssuedQr {
  token: string;
  qrPayload: string; // what the QR image encodes
  issuedAt: string; // ISO time the window began
  expiresAt: string; // ISO time the next token takes over
  refreshAfterSeconds: number;
}

export function qrWindow(nowMs: number): number {
  return Math.floor(nowMs / 1000 / QR_WINDOW_SECONDS);
}

function mac(secret: string, gymId: string, window: number): Buffer {
  return createHmac('sha256', secret).update(`calfit:checkin:v1:${gymId}:${window}`).digest();
}

export function signQrToken(secret: string, gymId: string, window: number): string {
  return `v1.${window}.${mac(secret, gymId, window).toString('base64url')}`;
}

export function issueQr(secret: string, gymId: string, nowMs: number): IssuedQr {
  const window = qrWindow(nowMs);
  const token = signQrToken(secret, gymId, window);
  const startMs = window * QR_WINDOW_SECONDS * 1000;
  const endMs = startMs + QR_WINDOW_SECONDS * 1000;
  return {
    token,
    qrPayload: `${QR_PAYLOAD_PREFIX}?gym=${gymId}&t=${encodeURIComponent(token)}`,
    issuedAt: new Date(startMs).toISOString(),
    expiresAt: new Date(endMs).toISOString(),
    refreshAfterSeconds: Math.max(1, Math.ceil((endMs - nowMs) / 1000)),
  };
}

// The signature is checked before the age, so EXPIRED is only ever said about a genuine token.
export function verifyQrToken(secret: string, gymId: string, token: unknown, nowMs: number): QrVerdict {
  if (typeof token !== 'string' || token.length > QR_MAX_TOKEN_LENGTH) return 'INVALID';
  const match = TOKEN.exec(token);
  if (!match) return 'INVALID';
  const window = Number(match[1]);
  const current = qrWindow(nowMs);
  if (window > current) return 'INVALID';

  // Compare the encoded text, not decoded bytes: base64url has spare bits in its last character, so comparing
  // bytes would accept several spellings of one token. Both strings are 43 ASCII characters here.
  const given = Buffer.from(match[2]!, 'ascii');
  const expected = Buffer.from(mac(secret, gymId, window).toString('base64url'), 'ascii');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return 'INVALID';

  return window < current - QR_ACCEPTED_PAST_WINDOWS ? 'EXPIRED' : 'OK';
}
