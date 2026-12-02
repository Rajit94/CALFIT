import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { IS_PUBLIC_KEY } from '../auth/public.decorator.js';
import { CheckInsController } from './check-ins.controller.js';
import { MyStreakController } from './my-streak.controller.js';
import { parseRestDayConfig } from './streak-config.js';

describe('check-in routes', () => {
  it('are all protected by the token guard', () => {
    const reflector = new Reflector();
    expect(reflector.get(IS_PUBLIC_KEY, CheckInsController)).toBeUndefined();
    expect(reflector.get(IS_PUBLIC_KEY, MyStreakController)).toBeUndefined();
    for (const name of ['qr', 'checkIn', 'markPresent', 'voidCheckIn', 'attendance'] as const) {
      expect(reflector.get(IS_PUBLIC_KEY, CheckInsController.prototype[name])).toBeUndefined();
    }
    for (const name of ['streak', 'myCheckIns'] as const) {
      expect(reflector.get(IS_PUBLIC_KEY, MyStreakController.prototype[name])).toBeUndefined();
    }
  });
});

describe('parseRestDayConfig', () => {
  it('reads a valid value', () => {
    expect(parseRestDayConfig({ windowDays: 5, allowed: 0 })).toEqual({ windowDays: 5, allowed: 0 });
  });

  it('falls back to 1 rest day per 7 days when missing or invalid, warning about invalid values', () => {
    const warnings: string[] = [];
    const warn = (m: string) => warnings.push(m);
    expect(parseRestDayConfig(undefined, warn)).toEqual({ windowDays: 7, allowed: 1 });
    for (const bad of [{ windowDays: 7, allowed: 2 }, { windowDays: 0, allowed: 1 }, { windowDays: 31, allowed: 1 }, 'x', {}]) {
      expect(parseRestDayConfig(bad, warn)).toEqual({ windowDays: 7, allowed: 1 });
    }
    expect(warnings).toHaveLength(5);
  });
});
