import { afterEach, expect, it, vi } from 'vitest';
import { RestClient } from '@zekktris/client';

/**
 * A session is over when our server says so of its refresh token: 401. A 403
 * comes from something on the way (a firewall, a proxy), and it once signed
 * people out for good.
 */
afterEach(() => vi.unstubAllGlobals());

async function renewal(status: number) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('', { status })),
  );
  vi.useFakeTimers();
  try {
    const onRefreshFailed = vi.fn();
    const client = new RestClient({
      baseUrl: 'https://example.test/api',
      getToken: () => 'old',
      onRefreshFailed,
    });
    const asked = client.renewToken();
    await vi.runAllTimersAsync();
    return { outcome: await asked, signedOut: onRefreshFailed.mock.calls.length };
  } finally {
    vi.useRealTimers();
  }
}

it.each([
  [401, 'over', 1],
  [403, 'later', 0],
  [409, 'later', 0],
  [502, 'later', 0],
])('a renewal answered with %i: %s', async (status, outcome, signedOut) => {
  expect(await renewal(status)).toEqual({ outcome, signedOut });
});
