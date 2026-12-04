import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { IS_PUBLIC_KEY } from '../auth/public.decorator.js';
import { ReminderSettingsController } from './reminder-settings.controller.js';

describe('fee reminder routes', () => {
  it('are all protected by the token guard', () => {
    const reflector = new Reflector();
    expect(reflector.get(IS_PUBLIC_KEY, ReminderSettingsController)).toBeUndefined();
    for (const name of Object.getOwnPropertyNames(ReminderSettingsController.prototype).filter((n) => n !== 'constructor')) {
      const handler = (ReminderSettingsController.prototype as unknown as Record<string, unknown>)[name];
      expect([name, reflector.get(IS_PUBLIC_KEY, handler as never)]).toEqual([name, undefined]);
    }
  });

  it('pass the caller, gym, body and IP to the service', async () => {
    const calls: unknown[][] = [];
    const record = (name: string) => async (...args: unknown[]) => calls.push([name, ...args]);
    const controller = new ReminderSettingsController({
      get: record('get'), update: record('update'), enable: record('enable'), disable: record('disable'),
    } as never);
    const user = { id: 'u1' } as never;
    const client = { ip: '1.2.3.4', userAgent: undefined };
    await controller.get('g1', user);
    await controller.update('g1', { remindBeforeDays: 2 }, user, client);
    await controller.enable('g1', { confirm: true }, user, client);
    await controller.disable('g1', user, client);
    expect(calls).toEqual([
      ['get', 'u1', 'g1'],
      ['update', 'u1', 'g1', { remindBeforeDays: 2 }, '1.2.3.4'],
      ['enable', 'u1', 'g1', '1.2.3.4'],
      ['disable', 'u1', 'g1', '1.2.3.4'],
    ]);
  });
});
