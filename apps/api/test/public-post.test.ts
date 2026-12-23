/**
 * lib/publicPost.ts against a local HTTPS server: what a Web Push endpoint, a
 * URL the subscriber chose, can and can't make the server do. What goes on
 * with the connection itself is in public-http.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { IncomingHttpHeaders } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';

const { guard, thisMachine } = vi.hoisted(() => ({
  guard: { real: false },
  thisMachine: { address: '127.0.0.1', family: 4 },
}));
// The test's server is on the loopback address, which the real check refuses:
// let it through except where the check itself is under test.
vi.mock('../src/services/embeds', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/services/embeds')>();
  const isPrivateIp = (ip: string) =>
    (guard.real || ip !== thisMachine.address) && real.isPrivateIp(ip);
  return { ...real, isPrivateIp };
});
// The tests' names, which no DNS server need know.
vi.mock('../src/lib/resolveHost', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/resolveHost')>();
  const names: Record<string, Array<{ address: string; family: number }>> = {
    localhost: [thisMachine],
    'mixed.test': [
      { address: '10.0.0.1', family: 4 },
      thisMachine,
      { address: 'fd00::1', family: 6 },
      { address: '169.254.169.254', family: 4 },
    ],
  };
  return { ...real, resolveHost: async (host: string) => names[host] ?? real.resolveHost(host) };
});
vi.mock('../src/lib/publicHttp', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/publicHttp')>();
  return { ...real, requestPublic: vi.fn(real.requestPublic) };
});

import { requestPublic } from '../src/lib/publicHttp';
import { postPublic } from '../src/lib/publicPost';
import { makeAuthority, makeCertificate } from './certificates';

describe('POST to an address someone else chose', () => {
  let server: Server;
  let origin = '';
  const hits: Array<{ url: string; body: string; socket: number; headers: IncomingHttpHeaders }> =
    [];
  const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;

  beforeAll(async () => {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    server = createServer(
      makeCertificate(makeAuthority('Test'), { dns: 'localhost' }),
      (req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const { url = '', headers, socket } = req;
          hits.push({ url, body, socket: socket.remotePort ?? 0, headers });
          if (url === '/moved') res.writeHead(307, { location: `${origin}/elsewhere` }).end();
          else if (url === '/silent') return;
          else if (url === '/trickle') {
            // A header now, then a byte at a time, for good.
            res.writeHead(201);
            const t = setInterval(() => res.write('.'), 50);
            res.on('close', () => clearInterval(t));
          } else if (url === '/long') res.writeHead(201).end(Buffer.alloc(1_000_000));
          else if (url === '/gone') res.writeHead(410).end();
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
  });

  const post = (url: string, timeoutMs = 2_000, headers: Record<string, string> = {}) =>
    postPublic(url, { headers, body: 'hello', timeoutMs });

  // First: a connection the other tests leave open is one made without the
  // check.
  it('connects to nothing but public addresses, by name or written out, and only over https', async () => {
    const port = new URL(origin).port;
    await expect(post(`http://localhost:${port}/ok`)).rejects.toThrow('not an https address');
    guard.real = true;
    await expect(post(`http://localhost:${port}/ok`)).rejects.toThrow('not an https address');
    for (const host of [
      'localhost',
      '127.0.0.1',
      '127.1',
      '2130706433', // 127.0.0.1 as one number
      '0x7f000001',
      '0177.0.0.1',
      '0.0.0.0',
      '[::1]',
      '[::]',
      '[::ffff:127.0.0.1]',
      '[::ffff:7f00:1]',
      '[::127.0.0.1]',
      '[64:ff9b::7f00:1]',
      '10.0.0.1',
      '172.16.0.1',
      '192.168.0.1',
      '169.254.169.254',
      '224.0.0.1',
      '255.255.255.255',
      '[fd00::1]',
      '[fe80::1]',
    ]) {
      const refused = expect(post(`https://${host}:${port}/latest/meta-data`), host).rejects;
      await refused.toThrow('no public address');
    }
    expect(hits).toEqual([]);
  });

  it('leaves out the addresses of a host that aren’t public', async () => {
    expect(await post(origin.replace('localhost', 'mixed.test'))).toBe(201);
    const { addresses } = vi.mocked(requestPublic).mock.lastCall![1];
    expect(await addresses('mixed.test')).toEqual([thisMachine]);
  });

  it('answers with the status, and reuses its connections to a host', async () => {
    expect(await post(`${origin}/ok`)).toBe(201);
    expect(await post(`${origin}/gone`)).toBe(410);
    expect(hits.map((h) => [h.url, h.body])).toEqual([
      ['/ok', 'hello'],
      ['/gone', 'hello'],
    ]);
    // The next one may come while the first connection is still being freed.
    for (let i = 0; i < 6; i++) expect(await post(`${origin}/ok`)).toBe(201);
    expect(new Set(hits.map((h) => h.socket)).size).toBeLessThanOrEqual(2);
  });

  it('says who it is, unless the caller does', async () => {
    await post(`${origin}/ok`);
    await post(`${origin}/ok`, 2_000, { 'User-Agent': 'Zekktris-BotEvents/1.0', TTL: '60' });
    const said = hits.map(({ headers }) => [headers['user-agent'], headers.accept, headers.ttl]);
    expect(said).toEqual([
      ['Zekktris/1.0', '*/*', undefined],
      ['Zekktris-BotEvents/1.0', '*/*', '60'],
    ]);
  });

  it('never follows a redirect', async () => {
    expect(await post(`${origin}/moved`)).toBe(307);
    expect(hits.map((h) => h.url)).toEqual(['/moved']);
  });

  it('is content with the status of a long answer', async () => {
    expect(await post(`${origin}/long`)).toBe(201);
  });

  it('gives up at the deadline on a server that never answers, and isn’t held by one that trickles', async () => {
    const started = performance.now();
    await expect(post(`${origin}/silent`, 300)).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(await post(`${origin}/trickle`, 300)).toBe(201);
    expect(performance.now() - started).toBeLessThan(1_500);
  });
});
