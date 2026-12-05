import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { IS_PUBLIC_KEY } from '../auth/public.decorator.js';
import { ReminderActivityController } from './reminder-activity.controller.js';
import { ReminderSettingsController } from './reminder-settings.controller.js';

describe('fee reminder routes', () => {
  it('are all protected by the token guard', () => {
    const reflector = new Reflector();
    for (const controller of [ReminderSettingsController, ReminderActivityController]) {
      expect(reflector.get(IS_PUBLIC_KEY, controller)).toBeUndefined();
      for (const name of Object.getOwnPropertyNames(controller.prototype).filter((n) => n !== 'constructor')) {
        const handler = (controller.prototype as unknown as Record<string, unknown>)[name];
        expect([controller.name, name, reflector.get(IS_PUBLIC_KEY, handler as never)]).toEqual([controller.name, name, undefined]);
      }
    }
  });

  it('pass the caller, gym and parsed query to the history and preview services', async () => {
    const calls: unknown[][] = [];
    const record = (name: string) => async (...args: unknown[]) => calls.push([name, ...args]);
    const controller = new ReminderActivityController({ list: record('list') } as never, { preview: record('preview') } as never);
    const user = { id: 'u1' } as never;
    await controller.list('g1', '2026-12-01', undefined, 'sent', undefined, '10', undefined, user);
    await controller.preview('g1', user);
    expect(calls).toEqual([
      ['list', 'u1', 'g1', { from: '2026-12-01', status: 'SENT', limit: 10 }],
      ['preview', 'u1', 'g1'],
    ]);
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
