import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { errorHandler } from '../src/middleware';
import { unfurlRouter } from '../src/routes/unfurl';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { __setResolveOverride } from '../src/services/embeds';
import { createUser, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping unfurl-hostile-html tests — no database reachable');
}

// GET /unfurl used to run backtracking regexes over the fetched page on the
// event loop: '<meta content="x" ' repeated with no '>' took 3 s at 20 KB and
// hours at 200 KB, stalling REST and the gateway for everyone.

const app = new Hono();
app.onError(errorHandler);
app.route('/api/v1/unfurl', unfurlRouter);

/** Repeat `unit` until the result is `chars` long. */
function fill(unit: string, chars: number): string {
  return unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars);
}

const PAGES: Record<string, string> = {
  '/cubic-200k': '<html><head>' + fill('<meta content="x" ', 200_000),
  // Just under the 2 MB body cap, so all of it is read.
  '/cubic-2m': '<html><head>' + fill('<meta content="x" ', 2 * 1024 * 1024 - 100),
  '/meta-then-junk':
    '<html><head><title>Fallback</title><meta property="og:title" content="Still read">' +
    fill('<meta content="x" property="og:description" ', 500_000),
};
// The old code would not come back for hours; this is ample on a slow machine.
const QUICK_MS = 3_000;

let upstream: Server;
let port = 0;

beforeAll(async () => {
  upstream = createServer((req, res) => {
    const page = PAGES[new URL(req.url ?? '/', 'http://x').pathname];
    if (page === undefined) res.writeHead(404).end();
    else res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page);
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  port = (upstream.address() as AddressInfo).port;
  // Reach the local server as hostile.test; the real SSRF check refuses 127.0.0.1.
  __setResolveOverride((host) => (host.endsWith('.test') ? { ip: '127.0.0.1', family: 4 } : undefined));
});

afterAll(async () => {
  __setResolveOverride(null);
  await new Promise((r) => upstream.close(r));
});

async function tokenFor(userId: bigint): Promise<string> {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  return signAccessToken({ userId, sessionId: session.id });
}

describe.runIf(dbReady)('GET /unfurl on hostile markup (integration)', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  async function unfurl(path: string) {
    const user = await createUser();
    // A fresh query string per call, as an attacker would use to miss the cache.
    const url = `http://hostile.test:${port}${path}?n=${randomUUID()}`;
    const started = Date.now();
    const res = await app.request(`/api/v1/unfurl?url=${encodeURIComponent(url)}`, {
      headers: { authorization: `Bearer ${await tokenFor(user)}` },
    });
    const ms = Date.now() - started;
    const body = (await res.json()) as { embed: Record<string, unknown> | null };
    return { status: res.status, embed: body.embed, ms };
  }

  it('answers at once for the page from the report (200 KB, no closing >)', async () => {
    const r = await unfurl('/cubic-200k');
    expect(r.ms).toBeLessThan(QUICK_MS);
    expect(r).toMatchObject({ status: 200, embed: null });
  });

  it('answers at once for the same page at the full 2 MB body cap', async () => {
    const r = await unfurl('/cubic-2m');
    expect(r.ms).toBeLessThan(QUICK_MS);
    expect(r).toMatchObject({ status: 200, embed: null });
  });

  it('still reads the metadata that comes before the junk', async () => {
    const r = await unfurl('/meta-then-junk');
    expect(r.ms).toBeLessThan(QUICK_MS);
    expect(r.status).toBe(200);
    expect(r.embed).toMatchObject({ kind: 'link', title: 'Still read', description: null });
  });
});
