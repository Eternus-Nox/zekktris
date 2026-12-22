/**
 * Per-IP rate limits count an IPv6 client per /64.
 *
 * One IPv6 host holds a whole /64 (a VPS, a tunnel-broker /48 holds 65,536 of
 * them), so a limit keyed on the full address let it take a fresh budget for
 * every request: unthrottled login guessing, signups and reset mails, gateway
 * connects. The limiter now collapses any IPv6 key to its /64, which covers
 * every per-IP limiter (auth's included) in one place, while user-id, email
 * and id-pair keys stay as they are.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

// Small gateway budget so the shared-/64 case needs three connects, not 121.
// Set before src/env is imported, which reads it once.
vi.hoisted(() => {
  process.env.GATEWAY_CONNECTS_PER_MINUTE_PER_IP = '2';
});

import { ipRateLimitKey } from '../src/lib/request';
import { rateLimitKey } from '../src/routes/mediaProxy';
import { RateLimiter, __setRateLimitRedis, type RateLimitRedis } from '../src/lib/rateLimit';
import { consumeGatewayConnect } from '../src/gateway/limits';

/** The fixed-window script, in memory (as in rate-limit.test.ts), keeping the
 *  keys it was called with. */
function fakeRedis(): RateLimitRedis & { store: Map<string, { count: number; expireAt: number }> } {
  const store = new Map<string, { count: number; expireAt: number }>();
  return {
    store,
    async eval(_script: string, _numKeys: number, ...args: (string | number)[]) {
      const key = String(args[0]);
      const windowMs = Number(args[1]);
      const now = Date.now();
      let e = store.get(key);
      if (!e || e.expireAt <= now) {
        e = { count: 0, expireAt: now + windowMs };
        store.set(key, e);
      }
      e.count++;
      return [e.count, Math.max(0, e.expireAt - now)];
    },
    async del(...keys: string[]) {
      let n = 0;
      for (const k of keys) if (store.delete(k)) n++;
      return n;
    },
  };
}

describe('ipRateLimitKey', () => {
  it('maps every spelling of an address in one /64 to the same key', () => {
    for (const ip of [
      '2001:db8:1:2::1',
      '2001:db8:1:2:aaaa:bbbb:cccc:dddd',
      '2001:0DB8:0001:0002:FFFF:FFFF:FFFF:FFFF',
      '2001:db8:1:2::',
    ]) {
      expect(ipRateLimitKey(ip)).toBe('2001:db8:1:2::/64');
    }
    expect(ipRateLimitKey('2001:db8::5')).toBe('2001:db8:0:0::/64');
    expect(ipRateLimitKey('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64');
  });

  it('keeps IPv4, IPv4-mapped IPv6 and a missing address as they were', () => {
    expect(ipRateLimitKey('203.0.113.7')).toBe('203.0.113.7');
    expect(ipRateLimitKey('::ffff:203.0.113.7')).toBe('::ffff:203.0.113.7');
    // The same mapping written in hex is still one IPv4 client, not a /64
    // that every IPv4 client would share.
    expect(ipRateLimitKey('::ffff:cb00:7107')).toBe('::ffff:cb00:7107');
    expect(ipRateLimitKey('0:0:0:0:0:ffff:cb00:7108')).toBe('0:0:0:0:0:ffff:cb00:7108');
    expect(ipRateLimitKey('::1')).toBe('0:0:0:0::/64');
    expect(ipRateLimitKey(null)).toBe('unknown');
  });

  it('is the helper media-proxy has always used', () => {
    expect(rateLimitKey).toBe(ipRateLimitKey);
  });
});

describe('RateLimiter — IPv6 keys count per /64', () => {
  afterEach(() => __setRateLimitRedis(undefined));

  it('in memory: rotating addresses inside one /64 shares one budget', async () => {
    __setRateLimitRedis(null);
    const rl = new RateLimiter(2, 60_000, 't-ipv6-mem');
    expect((await rl.consume('2001:db8:1:2::1')).ok).toBe(true);
    expect((await rl.consume('2001:db8:1:2::2')).ok).toBe(true);
    // A third address, same /64: over the limit.
    const blocked = await rl.consume('2001:db8:1:2:dead:beef:0:1');
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.retryAfterMs).toBeGreaterThan(0);
    // The next /64 over is someone else.
    expect((await rl.consume('2001:db8:1:3::1')).ok).toBe(true);
    // IPv4 is still per address.
    expect((await rl.consume('203.0.113.7')).ok).toBe(true);
    expect((await rl.consume('203.0.113.7')).ok).toBe(true);
    expect((await rl.consume('203.0.113.7')).ok).toBe(false);
    expect((await rl.consume('203.0.113.8')).ok).toBe(true);
  });

  it('reset through any address in the /64 clears the shared window', async () => {
    __setRateLimitRedis(null);
    const rl = new RateLimiter(1, 60_000, 't-ipv6-reset');
    expect((await rl.consume('2001:db8:9:9::1')).ok).toBe(true);
    expect((await rl.consume('2001:db8:9:9::2')).ok).toBe(false);
    await rl.reset('2001:db8:9:9::3');
    expect((await rl.consume('2001:db8:9:9::4')).ok).toBe(true);
  });

  it('on Redis: IPv6 keys are stored per /64, every other key exactly as given', async () => {
    const redis = fakeRedis();
    __setRateLimitRedis(redis);
    const rl = new RateLimiter(10, 60_000, 'keys');
    const keys = [
      '2001:db8:1:2::1',
      '2001:DB8:1:2:ffff::9',
      '203.0.113.7',
      '::ffff:203.0.113.7',
      'unknown',
      '123456789012345678', // a user id
      'someone@example.com', // the per-email login limit
      '123456789012345678:987654321098765432', // userId:target pairs
      '1:2', // short ids in a pair are no address either
    ];
    for (const k of keys) await rl.consume(k);
    expect([...redis.store.keys()].sort()).toEqual(
      [
        'zekktris:ratelimit:keys:2001:db8:1:2::/64',
        'zekktris:ratelimit:keys:203.0.113.7',
        'zekktris:ratelimit:keys:::ffff:203.0.113.7',
        'zekktris:ratelimit:keys:unknown',
        'zekktris:ratelimit:keys:123456789012345678',
        'zekktris:ratelimit:keys:someone@example.com',
        'zekktris:ratelimit:keys:123456789012345678:987654321098765432',
        'zekktris:ratelimit:keys:1:2',
      ].sort(),
    );
    expect(redis.store.get('zekktris:ratelimit:keys:2001:db8:1:2::/64')?.count).toBe(2);
  });
});

describe('gateway connect limit', () => {
  afterEach(() => __setRateLimitRedis(undefined));

  it('counts an IPv6 client per /64', async () => {
    __setRateLimitRedis(null);
    expect(await consumeGatewayConnect('2001:db8:aa:bb::1')).toBeNull();
    expect(await consumeGatewayConnect('2001:db8:aa:bb::2')).toBeNull();
    const retryAfter = await consumeGatewayConnect('2001:db8:aa:bb:1:2:3:4');
    expect(retryAfter).toBeGreaterThan(0);
    // Another /64 and an IPv4 client have their own budgets.
    expect(await consumeGatewayConnect('2001:db8:aa:bc::1')).toBeNull();
    expect(await consumeGatewayConnect('198.51.100.1')).toBeNull();
  });
});
