/**
 * lib/publicPost.ts against a local HTTPS server: what a Web Push endpoint, a
 * URL the subscriber chose, can and can't make the server do.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createServer, type Server } from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

// The test's server is on the loopback address, which the real check refuses:
// let it through except where the check itself is under test.
const guard = vi.hoisted(() => ({ real: false }));
vi.mock('../src/services/embeds', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/services/embeds')>();
  return { ...real, isPrivateIp: (ip: string) => (guard.real ? real.isPrivateIp(ip) : false) };
});
// The tests' name for this machine, which no DNS server need know.
vi.mock('../src/lib/resolveHost', () => ({
  resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
}));

import { AGENTS_MAX, keptAgents, postPublic } from '../src/lib/publicPost';

function hasOpenssl(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe.runIf(hasOpenssl())('POST to an address someone else chose', () => {
  let server: Server;
  let origin = '';
  let dir = '';
  const hits: Array<{ url: string; body: string; socket: number }> = [];
  const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'zk-public-post-'));
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
      '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
    ], { stdio: 'ignore' });
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    server = createServer(
      { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'cert.pem')) },
      (req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          hits.push({ url: req.url ?? '', body, socket: req.socket.remotePort ?? 0 });
          if (req.url === '/moved') res.writeHead(307, { location: `${origin}/elsewhere` }).end();
          else if (req.url === '/silent') return;
          // Without the hint of how long it keeps the connection.
          else if (req.url === '/no-word') res.writeHead(201, { connection: 'keep-alive' }).end();
          else if (req.url === '/trickle') {
            // A header now, then a byte at a time, for good.
            res.writeHead(201);
            const t = setInterval(() => res.write('.'), 50);
            res.on('close', () => clearInterval(t));
          } else if (req.url === '/gone') res.writeHead(410).end();
          else res.writeHead(201).end();
        });
      },
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `https://localhost:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    guard.real = false;
    hits.length = 0;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    rmSync(dir, { recursive: true, force: true });
  });

  const post = (url: string, timeoutMs = 2_000) =>
    postPublic(url, { headers: { 'x-test': '1' }, body: 'hello', timeoutMs });

  // First: a connection the other tests leave open is one made without the
  // check.
  it('connects to nothing but public addresses, by name or written out, and only over https', async () => {
    guard.real = true;
    const port = new URL(origin).port;
    await expect(post(`http://localhost:${port}/ok`)).rejects.toThrow('not an https address');
    guard.real = false;
    await expect(post(`http://localhost:${port}/ok`)).rejects.toThrow('not an https address');
    guard.real = true;
    for (const url of [
      `${origin}/ok`, // localhost resolves to a loopback address
      `https://127.0.0.1:${port}/ok`,
      `https://[::1]:${port}/ok`,
      `https://[::ffff:127.0.0.1]:${port}/ok`,
      `https://2130706433:${port}/ok`, // 127.0.0.1 as one number
      'https://169.254.169.254/latest/meta-data',
    ]) {
      await expect(post(url)).rejects.toThrow();
    }
    expect(hits).toEqual([]);
  });

  it('answers with the status, and reuses its connections to a host', async () => {
    expect(await post(`${origin}/ok`)).toBe(201);
    expect(await post(`${origin}/gone`)).toBe(410);
    expect(hits.map((h) => [h.url, h.body])).toEqual([['/ok', 'hello'], ['/gone', 'hello']]);
    // The pool may open one more while the first is still being freed.
    for (let i = 0; i < 6; i++) expect(await post(`${origin}/ok`)).toBe(201);
    expect(new Set(hits.map((h) => h.socket)).size).toBeLessThanOrEqual(2);
  });

  // Many servers close a connection after two idle seconds without saying so
  // before, and what is sent into that is lost.
  it('doesn’t use a connection again that has been idle for a while', async () => {
    await post(`${origin}/no-word`);
    const before = new Set(hits.map((h) => h.socket));
    await new Promise((r) => setTimeout(r, 1_900));
    await post(`${origin}/no-word`);
    expect(before.has(hits.at(-1)!.socket)).toBe(false);
  });

  it('forgets the hosts it hasn’t used for longest', async () => {
    guard.real = true; // refused at once, but the host counts as used
    await post(`${origin}/ok`).catch(() => undefined);
    for (let i = 0; i < AGENTS_MAX + 20; i++) {
      await expect(post(`https://host-${i}.example/`)).rejects.toThrow();
      if (i % 10 === 0) await post(`${origin}/ok`).catch(() => undefined);
    }
    const kept = keptAgents();
    expect(kept).toHaveLength(AGENTS_MAX);
    expect(kept).toContain(origin);
    expect(kept).toContain(`https://host-${AGENTS_MAX + 19}.example`);
    expect(kept).not.toContain('https://host-1.example');
  });

  it('never follows a redirect', async () => {
    expect(await post(`${origin}/moved`)).toBe(307);
    expect(hits.map((h) => h.url)).toEqual(['/moved']);
  });

  it('gives up at the deadline on a server that never answers, and isn’t held by one that trickles', async () => {
    const started = performance.now();
    await expect(post(`${origin}/silent`, 300)).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(await post(`${origin}/trickle`, 300)).toBe(201);
    expect(performance.now() - started).toBeLessThan(1_500);
  });
});
