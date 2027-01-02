/**
 * Request helpers
 * ---------------
 * Pull IP and User-Agent off the request consistently. Honors TRUST_PROXY:
 * when true, trust our reverse proxy's forwarding headers; when false, only
 * the connection IP is used.
 *
 * Why bother: the api will run behind Caddy in production. Without proxy
 * trust we'd log Caddy's IP (e.g. 172.x.x.x on the docker network) in every
 * session row, which is useless for the user's sessions UI.
 *
 * SPOOFING: the LEFTMOST X-Forwarded-For entry is fully client-controlled —
 * a client sends `X-Forwarded-For: 1.2.3.4` and Caddy simply appends the real
 * peer to the right (`1.2.3.4, <realIP>`). Trusting the leftmost lets anyone
 * forge their source IP, poisoning rate-limit keys, ban checks, audit logs and
 * the sessions UI. With a single trusted hop (Caddy directly facing clients)
 * the trustworthy signals are, in order:
 *   1. X-Real-IP — Caddy sets this to the actual TCP peer and OVERWRITES any
 *      client-supplied value, so it can't be forged.
 *   2. the RIGHTMOST X-Forwarded-For entry — the one our own proxy appended,
 *      i.e. the peer that actually connected to Caddy.
 * We never trust the leftmost.
 */

import type { IncomingMessage } from 'node:http';
import { isIPv6 } from 'node:net';
import type { Context } from 'hono';
import { getConnInfo } from '@hono/node-server/conninfo';
import { env } from '../env';

/** The resolution order above, over any request shape: a header reader plus
 *  the TCP peer address (the fallback, and the only source without proxy
 *  trust). */
function resolveClientIp(
  header: (name: string) => string | undefined,
  peerAddress: () => string | null,
  trusted = env.TRUST_PROXY,
): string | null {
  if (trusted) {
    // X-Real-IP first: Caddy sets it to the real peer and strips any inbound
    // copy, so it is not client-spoofable.
    const xri = header('x-real-ip');
    if (xri) {
      const v = xri.trim();
      if (v) return v;
    }
    // Fall back to the RIGHTMOST X-Forwarded-For entry (appended by our own
    // trusted proxy). Never the leftmost — that half is attacker-controlled.
    const xff = header('x-forwarded-for');
    if (xff) {
      const parts = xff.split(',');
      const last = parts[parts.length - 1]?.trim();
      if (last) return last;
    }
  }
  return peerAddress();
}

export function getClientIp(c: Context): string | null {
  return resolveClientIp(
    (name) => c.req.header(name),
    () => {
      try {
        return getConnInfo(c).remote.address ?? null;
      } catch {
        return null;
      }
    },
    // zk-server says whose request it passes on. Set in index.ts, for the port
    // that only zk-server can reach.
    env.TRUST_PROXY || (c.env as { fromZkServer?: boolean } | undefined)?.fromZkServer === true,
  );
}

/** getClientIp for a raw Node request — the gateway's WebSocket upgrade,
 *  which runs at the http.Server level before Hono sees it. */
export function getIncomingClientIp(req: IncomingMessage): string | null {
  return resolveClientIp(
    (name) => {
      const v = req.headers[name];
      return Array.isArray(v) ? v.join(', ') : v;
    },
    () => req.socket.remoteAddress ?? null,
  );
}

/**
 * The rate-limit key for a client address: an IPv6 address's /64, else the
 * address itself. One IPv6 subscriber holds a whole /64 (often far more), so a
 * limit keyed on the full address gives every such host endless fresh budgets.
 * IPv4 and IPv4-mapped IPv6 stay per address. Keys only: session rows, logs
 * and the device-login screen keep the full address.
 */
export function ipRateLimitKey(ip: string | null): string {
  if (!ip) return 'unknown';
  if (!isIPv6(ip) || ip.includes('.')) return ip; // v4, or v4-mapped v6
  const [head = '', tail = ''] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = ip.includes('::') && tail ? tail.split(':') : [];
  const groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  // An IPv4 client however it is spelled (::ffff:cb00:7107): per address, or
  // every such client would share one bucket.
  if (groups.slice(0, 5).every((g) => /^0+$/.test(g)) && /^0*ffff$/.test(groups[5] ?? '')) return ip;
  return groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':') + '::/64';
}

/**
 * What the app says it is: its name and version, "iphone/6.0.18". (A browser can't
 * change its User-Agent, and an updated app keeps its session.) Only its own
 * word, so nothing may be allowed for it. A newer app may say more behind it;
 * what doesn't begin like this counts as nothing.
 */
export function getApp(c: Context): string | null {
  const said = c.req.header('x-zekktris-app') ?? '';
  return /^[a-z]{2,16}\/[0-9A-Za-z][ -~]{0,79}$/.test(said) ? said : null;
}

export function getUserAgent(c: Context): string | null {
  const ua = c.req.header('user-agent');
  if (!ua) return null;
  // Cap pathological lengths.
  return ua.slice(0, 512);
}
