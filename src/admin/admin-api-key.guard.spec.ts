import type { HttpException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import { AdminApiKeyGuard } from './admin-api-key.guard.js';

const KEY = 'k'.repeat(32);
const check = (configured: string | undefined, header?: string | string[]) => {
  const guard = new AdminApiKeyGuard({ get: () => configured } as never);
  const request = { headers: { 'x-admin-api-key': header } };
  try {
    return guard.canActivate({ switchToHttp: () => ({ getRequest: () => request }) } as never);
  } catch (error) {
    return (error as HttpException).getStatus();
  }
};

describe('AdminApiKeyGuard', () => {
  it('hides the route when no key is configured, whatever is sent', () => {
    expect([check(undefined), check(undefined, KEY), check(undefined, '')]).toEqual([404, 404, 404]);
  });

  it('lets only the exact key through', () => {
    expect(check(KEY, KEY)).toBe(true);
    for (const wrong of [undefined, '', 'short', `${KEY}k`, 'x'.repeat(32), [KEY, KEY]]) expect([wrong, check(KEY, wrong)]).toEqual([wrong, 401]);
  });
});
