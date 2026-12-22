/**
 * The auth routes' per-IP limits, through the real createApp() stack: an IPv6
 * client gets one budget per /64, not one per address.
 *
 * Behind Cloudflare the API sees each client's full IPv6 address, and one
 * host holds a whole /64, so per-address budgets were unlimited budgets. The
 * route used here is passkey login options (50 per 15 minutes per IP), which
 * needs no database; the per-IP limits on login, register, forgot-password,
 * reset, verify-email, quick and device login are the same RateLimiter.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

vi.hoisted(() => {
  // Trust X-Real-IP as it comes from Caddy, so each request can name its
  // client address.
  process.env.TRUST_PROXY = 'true';
  // In-memory limiter and passkey challenge store.
  process.env.REDIS_URL = '';
});

import { createApp } from '../src/server';
import { __setRateLimitRedis } from '../src/lib/rateLimit';

const app = createApp();

const loginOptions = (ip: string) =>
  app.request('/api/v1/auth/passkey/login/options', {
    method: 'POST',
    headers: { 'x-real-ip': ip },
  });

describe('per-IP auth limits through createApp()', () => {
  afterEach(() => __setRateLimitRedis(undefined));

  it('one /64 shares one budget however many of its addresses it uses', async () => {
    __setRateLimitRedis(null);
    for (let i = 1; i <= 50; i++) {
      const res = await loginOptions(`2001:db8:feed:1::${i.toString(16)}`);
      expect(res.status).toBe(200);
      if (i === 1) expect(res.headers.get('cache-control')).toBe('no-store');
    }

    const blocked = await loginOptions('2001:db8:feed:1:ffff:ffff:ffff:ffff');
    expect(blocked.status).toBe(429);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe('RATE_LIMITED');

    // The next /64, and IPv4 clients, are other clients.
    expect((await loginOptions('2001:db8:feed:2::1')).status).toBe(200);
    expect((await loginOptions('198.51.100.20')).status).toBe(200);
  });
});
