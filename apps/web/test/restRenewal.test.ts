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

it('says what it is with each request, and with a renewal', async () => {
  const said: (string | null)[] = [];
  let asked = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    said.push(`${url.split('/').pop()} ${new Headers(init.headers).get('x-zekktris-app')}`);
    if (url.endsWith('/auth/refresh')) return Response.json({ accessToken: 'new' });
    return asked++ ? Response.json({ sessions: [] }) : new Response('{}', { status: 401 });
  });
  const client = new RestClient({ baseUrl: 'https://example.test/api', app: 'web/20270102.0135', getToken: () => 'old' });
  await client.listSessions();
  expect(said).toEqual(['sessions web/20270102.0135', 'refresh web/20270102.0135', 'sessions web/20270102.0135']);
});

it('hears from a renewal that it is too old for the server', async () => {
  vi.stubGlobal('fetch', async () =>
    Response.json({ error: { code: 'UPDATE_REQUIRED', message: 'Please load this page again.' } }, { status: 426 }),
  );
  vi.useFakeTimers();
  try {
    const client = new RestClient({ baseUrl: 'https://example.test/api', getToken: () => 'old' });
    const said: unknown[] = [];
    client.onRefusal((refusal) => said.push(refusal));
    const asked = client.renewToken();
    await vi.runAllTimersAsync();
    expect(await asked).toBe('later');
    expect(said[0]).toMatchObject({ status: 426, code: 'UPDATE_REQUIRED', message: 'Please load this page again.' });
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  [401, 'over', 1],
  [403, 'later', 0],
  [409, 'later', 0],
  [502, 'later', 0],
])('a renewal answered with %i: %s', async (status, outcome, signedOut) => {
  expect(await renewal(status)).toEqual({ outcome, signedOut });
});
