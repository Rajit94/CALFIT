import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { IS_PUBLIC_KEY } from '../auth/public.decorator.js';
import { DashboardController } from '../dashboard/dashboard.controller.js';
import { BroadcastsController } from './broadcasts.controller.js';

describe('dashboard and broadcast routes', () => {
  it('are all protected by the token guard', () => {
    const reflector = new Reflector();
    for (const controller of [DashboardController, BroadcastsController]) {
      expect([controller.name, reflector.get(IS_PUBLIC_KEY, controller)]).toEqual([controller.name, undefined]);
      for (const name of Object.getOwnPropertyNames(controller.prototype).filter((n) => n !== 'constructor')) {
        const handler = (controller.prototype as Record<string, unknown>)[name];
        expect([controller.name, name, reflector.get(IS_PUBLIC_KEY, handler as never)]).toEqual([controller.name, name, undefined]);
      }
    }
  });

  it('pass parsed queries and the caller to the services', async () => {
    const calls: unknown[][] = [];
    const record = (name: string) => async (...args: unknown[]) => calls.push([name, ...args]);
    const dashboard = new DashboardController({ snapshot: record('snapshot'), quietMembers: record('quiet'), trends: record('trends') } as never);
    const broadcasts = new BroadcastsController({ create: record('create'), list: record('list'), unpin: record('unpin'), remove: record('remove') } as never);
    const user = { id: 'u1' } as never;
    const client = { ip: '1.2.3.4', userAgent: undefined };
    await dashboard.snapshot('g1', user);
    await dashboard.quietMembers('g1', '14', undefined, undefined, user);
    await dashboard.trends('g1', undefined, user);
    await broadcasts.list('g1', 'true', '5', undefined, user);
    await broadcasts.unpin('g1', 'b1', user, client);
    await broadcasts.remove('g1', 'b1', user, client);
    expect(calls).toEqual([
      ['snapshot', 'u1', 'g1'],
      ['quiet', 'u1', 'g1', { days: 14, limit: 50 }],
      ['trends', 'u1', 'g1', { months: 6 }],
      ['list', 'u1', 'g1', { pinned: 'true', limit: 5 }],
      ['unpin', 'u1', 'g1', 'b1', '1.2.3.4'],
      ['remove', 'u1', 'g1', 'b1', '1.2.3.4'],
    ]);
    let status = 0;
    try {
      await broadcasts.list('g1', 'yes', undefined, undefined, user);
    } catch (e) {
      status = (e as { getStatus(): number }).getStatus();
    }
    expect(status).toBe(400);
  });
});
