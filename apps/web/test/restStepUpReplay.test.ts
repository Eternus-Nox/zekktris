import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, RestClient } from '@zekktris/client';

/**
 * A 401 normally means the access token expired: the client refreshes and
 * replays the request once. A step-up route's wrong password is a 401 too
 * (INVALID_CREDENTIALS), but the token was fine, and replaying would spend a
 * second of the account's few step-up tries on the same wrong answer.
 */

let calls: string[];
let answers: Array<{ status: number; body: unknown }>;

beforeEach(() => {
  calls = [];
  answers = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const path = new URL(url).pathname.replace(/^\/api/, '');
      calls.push(path);
      if (path === '/auth/refresh') {
        return new Response(JSON.stringify({ accessToken: 'fresh' }), { status: 200 });
      }
      const next = answers.shift() ?? { status: 200, body: { ok: true, email: 'x@example.test' } };
      return new Response(JSON.stringify(next.body), { status: next.status });
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function client() {
  let current = 'old';
  return new RestClient({
    baseUrl: 'https://example.test/api',
    getToken: () => current,
    onTokenRefreshed: (t) => {
      current = t;
    },
  });
}

const change = { email: 'new@example.test', currentPassword: 'wrong-password' };

describe('a 401 from a step-up route', () => {
  it('a wrong password (INVALID_CREDENTIALS) is not refreshed or replayed', async () => {
    answers.push({
      status: 401,
      body: { error: { code: 'INVALID_CREDENTIALS', message: 'Email or password is incorrect' } },
    });
    const err = await client().changeUnverifiedEmail(change).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 401, code: 'INVALID_CREDENTIALS' });
    expect(calls).toEqual(['/auth/change-unverified-email']);
  });

  it('an expired token is still refreshed and the request replayed once', async () => {
    answers.push({ status: 401, body: { error: { code: 'UNAUTHORIZED', message: 'expired' } } });
    await expect(client().changeUnverifiedEmail(change)).resolves.toEqual({
      ok: true,
      email: 'x@example.test',
    });
    expect(calls).toEqual([
      '/auth/change-unverified-email',
      '/auth/refresh',
      '/auth/change-unverified-email',
    ]);
  });
});
