import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { distanceMetres } from './geo.js';
import { issueQr, qrWindow, signQrToken, verifyQrToken } from './qr-token.js';

const SECRET = 'qr-secret-for-tests-0123456789abcdefghijk';
const GYM = '11111111-1111-4111-8111-111111111111';
const OTHER_GYM = '22222222-2222-4222-8222-222222222222';
const NOW = Date.UTC(2026, 10, 4, 10, 0, 30); // 30 s into a window

describe('QR tokens', () => {
  it('issues a token for the current 60-second window, with the expiry and refresh time', () => {
    const qr = issueQr(SECRET, GYM, NOW);
    expect(qr.token).toMatch(/^v1\.\d+\.[A-Za-z0-9_-]{43}$/);
    expect(qr.issuedAt).toBe('2026-11-04T10:00:00.000Z');
    expect(qr.expiresAt).toBe('2026-11-04T10:01:00.000Z');
    expect(qr.refreshAfterSeconds).toBe(30);
    expect(qr.qrPayload).toBe(`calfit://check-in?gym=${GYM}&t=${encodeURIComponent(qr.token)}`);
  });

  it('signs "calfit:checkin:v1:<gymId>:<window>" with HMAC-SHA256', () => {
    const w = qrWindow(NOW);
    const mac = createHmac('sha256', SECRET).update(`calfit:checkin:v1:${GYM}:${w}`).digest('base64url');
    expect(signQrToken(SECRET, GYM, w)).toBe(`v1.${w}.${mac}`);
  });

  it('never contains the secret', () => {
    expect(JSON.stringify(issueQr(SECRET, GYM, NOW))).not.toContain(SECRET);
  });

  it('accepts the current and the previous window only', () => {
    const w = qrWindow(NOW);
    expect(verifyQrToken(SECRET, GYM, signQrToken(SECRET, GYM, w), NOW)).toBe('OK');
    expect(verifyQrToken(SECRET, GYM, signQrToken(SECRET, GYM, w - 1), NOW)).toBe('OK');
    expect(verifyQrToken(SECRET, GYM, signQrToken(SECRET, GYM, w - 2), NOW)).toBe('EXPIRED');
    expect(verifyQrToken(SECRET, GYM, signQrToken(SECRET, GYM, w + 1), NOW)).toBe('INVALID');
  });

  it('refuses a token from another gym, another secret, a tampered one or a malformed one', () => {
    const w = qrWindow(NOW);
    const good = signQrToken(SECRET, GYM, w);
    expect(verifyQrToken(SECRET, OTHER_GYM, good, NOW)).toBe('INVALID');
    expect(verifyQrToken('another-secret', GYM, good, NOW)).toBe('INVALID');
    const tampered = good.slice(0, -1) + (good.endsWith('A') ? 'B' : 'A');
    expect(verifyQrToken(SECRET, GYM, tampered, NOW)).toBe('INVALID');
    for (const bad of ['', 'v1', `v2.${w}.${good.split('.')[2]}`, `v1.${w}.short`, `${good}x`, 'x'.repeat(500), 42, null]) {
      expect(verifyQrToken(SECRET, GYM, bad, NOW)).toBe('INVALID');
    }
  });

  it('says EXPIRED only about a genuine token', () => {
    const old = signQrToken('another-secret', GYM, qrWindow(NOW) - 5);
    expect(verifyQrToken(SECRET, GYM, old, NOW)).toBe('INVALID');
  });
});

describe('distanceMetres', () => {
  it('is 0 for the same point and about 111 km per degree of latitude', () => {
    const gym = { latitude: 23.1815, longitude: 79.9864 };
    expect(distanceMetres(gym, gym)).toBe(0);
    expect(distanceMetres({ latitude: 0, longitude: 0 }, { latitude: 1, longitude: 0 })).toBe(111195);
  });

  it('measures short distances to the metre', () => {
    const gym = { latitude: 23.1815, longitude: 79.9864 };
    const north150 = { latitude: 23.1815 + 150 / 111195, longitude: 79.9864 };
    expect(distanceMetres(gym, north150)).toBe(150);
  });
});
