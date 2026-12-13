import { Logger } from '@nestjs/common';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotificationsService } from './notifications.service.js';
import type { NotificationInput } from './notifications.service.js';

const item = (over: Partial<NotificationInput> = {}): NotificationInput => ({
  userId: 'u1', type: 'JOIN_APPROVED', title: 'Approved', body: 'Welcome', gymId: 'g1', data: { gymId: 'g1' }, ...over,
});
const tokenOf = (n: number | string) => `ExponentPushToken[${n}]`;

function setup(devices: Array<{ userId: string; token: string }> = [], accessToken: string | undefined = 'expo-secret') {
  const createMany = vi.fn(async (_args: { data: unknown[] }) => ({ count: 1 }));
  const findMany = vi.fn(async () => devices);
  const deleteMany = vi.fn(async () => ({ count: 1 }));
  const prisma = { notification: { createMany }, deviceToken: { findMany, deleteMany } };
  const service = new NotificationsService(prisma as never, { get: () => accessToken } as never);
  return { service, createMany, findMany, deleteMany };
}

function stubExpo(reply: (messages: Array<Record<string, unknown>>) => Response | Promise<Response>) {
  const batches: Array<Array<Record<string, unknown>>> = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
    const batch = JSON.parse(init.body) as Array<Record<string, unknown>>;
    batches.push(batch);
    return reply(batch);
  }));
  return batches;
}
const ok = (messages: unknown[]) => Response.json({ data: messages.map(() => ({ status: 'ok' })) });

let logs: unknown[][];
beforeEach(() => {
  logs = [];
  for (const level of ['debug', 'warn', 'error'] as const) {
    vi.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => void logs.push(args));
  }
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('NotificationsService', () => {
  it('stores in-app only when Expo is not configured', async () => {
    const batches = stubExpo(ok);
    const { service, createMany, findMany } = setup([{ userId: 'u1', token: tokenOf(1) }], '');
    await service.dispatch([item()]);
    await service.flush();
    expect(createMany).toHaveBeenCalledWith({
      data: [{ userId: 'u1', type: 'JOIN_APPROVED', title: 'Approved', body: 'Welcome', gymId: 'g1', data: { gymId: 'g1' } }],
    });
    expect(findMany).not.toHaveBeenCalled();
    expect(batches).toEqual([]);
  });

  it('pushes every item to each device of its own user, in batches of 100', async () => {
    const devices = Array.from({ length: 150 }, (_, i) => ({ userId: 'u1', token: tokenOf(i) }));
    const batches = stubExpo(ok);
    const { service } = setup([...devices, { userId: 'u2', token: tokenOf('b') }, { userId: 'u2', token: 'not-expo' }]);
    await service.dispatch([item(), item({ userId: 'u2', title: 'One' }), item({ userId: 'u2', title: 'Two' })]);
    await service.flush();
    expect(batches.map((b) => b.length)).toEqual([100, 52]);
    const toSecond = batches.flat().filter((m) => m.to === tokenOf('b'));
    expect(toSecond.map((m) => m.title)).toEqual(['One', 'Two']);
    expect(toSecond[0]!.data).toEqual({ gymId: 'g1', type: 'JOIN_APPROVED' });
  });

  it('does not make the caller wait for a slow provider', async () => {
    let answer: (r: Response) => void = () => undefined;
    stubExpo(() => new Promise<Response>((resolve) => (answer = resolve)));
    const { service } = setup([{ userId: 'u1', token: tokenOf(1) }]);
    await service.dispatch([item()]); // resolves although Expo has not answered
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    answer(ok([1]));
    await service.flush();
  });

  it('never throws: storage, network and HTTP failures are logged without tokens or text', async () => {
    const broken = setup();
    broken.createMany.mockRejectedValueOnce(new Error('db down for u1'));
    await expect(broken.service.dispatch([item()])).resolves.toBeUndefined();
    expect(broken.findMany).not.toHaveBeenCalled(); // nothing stored, nothing pushed

    for (const reply of [() => Promise.reject(new Error(tokenOf(1))), () => new Response('no', { status: 500 })]) {
      stubExpo(reply);
      const { service } = setup([{ userId: 'u1', token: tokenOf(1) }]);
      await service.dispatch([item()]);
      await expect(service.flush()).resolves.toBeUndefined();
    }
    expect(logs).toHaveLength(3);
    expect(JSON.stringify(logs)).not.toMatch(/PushToken|expo-secret|Welcome|db down/);
  });

  it('forgets devices Expo reports as unregistered, and keeps the others', async () => {
    stubExpo(() => Response.json({
      data: [{ status: 'ok' }, { status: 'error', details: { error: 'DeviceNotRegistered' } }, { status: 'error', details: { error: 'MessageRateExceeded' } }],
    }));
    const { service, deleteMany } = setup([1, 2, 3].map((n) => ({ userId: 'u1', token: tokenOf(n) })));
    await service.dispatch([item()]);
    await service.flush();
    expect(deleteMany).toHaveBeenCalledWith({ where: { token: { in: [tokenOf(2)] } } });
  });

  it('shortens long texts for push only, without cutting an emoji in half', async () => {
    const batches = stubExpo(ok);
    const { service, createMany } = setup([{ userId: 'u1', token: tokenOf(1) }]);
    const body = '💪'.repeat(1000);
    await service.dispatch([item({ body })]);
    await service.flush();
    expect(batches[0]![0]!.body).toBe(`${'💪'.repeat(239)}…`);
    expect(createMany.mock.calls[0]![0].data[0]).toMatchObject({ body });
  });
});
