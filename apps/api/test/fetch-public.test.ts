/**
 * fetchPublic (services/embeds.ts) against a local server: what a link in a
 * message can and can't make the server do. What goes on with the connection
 * itself is in public-http.test.ts, what becomes of the images in
 * media-proxy.integration.test.ts.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { log } from '../src/log';
import { __setResolveOverride, fetchPublic, type PublicFetchOptions } from '../src/services/embeds';

const PAGE: PublicFetchOptions = {
  accept: 'text/html',
  maxBytes: 1_000_000,
  acceptContentType: (type) => type.includes('html'),
  allowPartial: true,
};
const IMAGE: PublicFetchOptions = {
  accept: 'image/png',
  maxBytes: 1_000_000,
  acceptContentType: (type) => !type.includes('html'),
  allowPartial: false,
};
/** More than allowed, and more than fits into the buffers on the way. */
const LONG = Buffer.alloc(8_000_000, 'hello');

/** Time stands still in here, so that no deadline tidies up after a mistake. */
async function rounds(count: number): Promise<void> {
  for (let i = 0; i < count; i++) await new Promise((resolve) => setImmediate(resolve));
}
async function until(what: () => boolean): Promise<void> {
  for (let i = 0; !what(); i++) {
    if (i > 100_000) throw new Error('it never came to that');
    await rounds(1);
  }
}

describe('fetching a link someone else chose', () => {
  let server: Server;
  let port = 0;
  let asked: string[] = [];
  let waiting: ServerResponse[] = [];
  let sockets: Socket[] = [];
  const at = (path: string, host = 'name.test'): string => `http://${host}:${port}${path}`;
  const get = async (url: string, options: PublicFetchOptions) => {
    let got: Awaited<ReturnType<typeof fetchPublic>> | undefined;
    void fetchPublic(url, options).then((result) => (got = result));
    await until(() => got !== undefined);
    return got!;
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = req.url!;
      asked.push(`${req.headers.host!.replace(/:.*/, '')}${url}`);
      const [, what, more = ''] = /^\/(\w+)\??(.*)/.exec(url)!;
      const type = more || 'text/html; charset=UTF-8';
      if (what === 'wait') waiting.push(res);
      else if (what === 'to') res.writeHead(302, { location: Buffer.from(decodeURIComponent(more)).toString('latin1') }).end(LONG);
      else if (what === 'hop') {
        const left = Number(more) - 1;
        res
          .writeHead(301, { location: left ? at(`/hop?${left}`, `hop-${left}.test`) : '/page' })
          .end();
      } else if (what === 'missing') res.writeHead(404, { 'content-type': type }).end(LONG);
      else if (what === 'cut') {
        res.writeHead(200, { 'content-type': type, 'content-length': 9 }).write('hello');
        setImmediate(() => res.destroy());
      } else if (what === 'promised') {
        res.writeHead(200, { 'content-type': type, 'content-length': LONG.length }).flushHeaders();
      } else if (what === 'long') res.writeHead(200, { 'content-type': type }).end(LONG);
      else res.writeHead(200, { 'content-type': type }).end('<title>hello</title>');
    });
    server.on('connection', (socket) => sockets.push(socket));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    __setResolveOverride((host) => {
      if (!host.endsWith('.test')) return undefined;
      return host === 'inside.test' ? null : { ip: '127.0.0.1', family: 4 };
    });
  });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    [asked, waiting, sockets] = [[], [], []];
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    // Whatever became of it, no connection is left behind.
    await until(() => sockets.every((one) => one.destroyed)).finally(() => {
      server.closeAllConnections();
      vi.useRealTimers();
    });
  });
  afterAll(async () => {
    __setResolveOverride(null);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('gets a page, and says where it was in the end', async () => {
    expect(await get(at('/hop?3'), PAGE)).toEqual({
      body: Buffer.from('<title>hello</title>'),
      finalUrl: new URL(at('/page', 'hop-1.test')),
      contentType: 'text/html; charset=utf-8',
    });
    expect(asked).toEqual([
      'name.test/hop?3',
      'hop-2.test/hop?2',
      'hop-1.test/hop?1',
      'hop-1.test/page',
    ]);
  });

  it('follows a redirect with more than ASCII in it', async () => {
    expect((await get(at(`/to?${encodeURIComponent('/page?text/html;ü')}`), PAGE))?.finalUrl.href).toBe(at('/page?text/html;%C3%BC'));
  });

  it('gives up after three redirects', async () => {
    expect(await get(at('/hop?4'), PAGE)).toBe(null);
    expect(asked).toHaveLength(4);
  });

  it('goes to nothing but public web addresses, first or later', async () => {
    const targets = [
      at('/page', '127.0.0.1'),
      at('/page', '2130706433'),
      at('/page', '[::ffff:127.0.0.1]'),
      at('/page', 'inside.test'),
      'http://169.254.169.254/latest/meta-data',
      'file:///etc/passwd',
      'data:text/html,<title>hello</title>',
      'http://',
    ];
    for (const target of targets) {
      expect(await get(target, PAGE), target).toBe(null);
      expect(await get(at(`/to?${encodeURIComponent(target)}`), PAGE), target).toBe(null);
    }
    expect(asked).toEqual(targets.map((target) => `name.test/to?${encodeURIComponent(target)}`));
  });

  it('gives a page as far as it came, but an image only as a whole', async () => {
    expect(String((await get(at('/cut'), PAGE))?.body)).toBe('hello');
    const long = (await get(at('/long'), PAGE))!.body;
    expect(long.length).toBeGreaterThan(500_000);
    expect(long.length).toBeLessThanOrEqual(1_000_000);
    expect(long.equals(LONG.subarray(0, long.length))).toBe(true);
    expect((await get(at('/page?image/png'), IMAGE))?.body.length).toBe(20);
    expect(await get(at('/cut?image/png'), IMAGE)).toBe(null);
    expect(await get(at('/long?image/png'), IMAGE)).toBe(null);
    // Its length is reason enough not to wait for it.
    expect(await get(at('/promised?image/png'), IMAGE)).toBe(null);
  });

  it('wants no error pages and no other types', async () => {
    expect(await get(at('/missing'), PAGE)).toBe(null);
    expect(await get(at('/long?image/png'), PAGE)).toBe(null);
    expect(await get(at('/long'), IMAGE)).toBe(null);
  });

  it('takes five seconds at most, redirects included', async () => {
    let page: unknown;
    void fetchPublic(at('/wait'), PAGE).then((got) => (page = got));
    await until(() => waiting.length === 1);
    vi.advanceTimersByTime(3_000);
    waiting[0]!.writeHead(302, { location: '/wait' }).end();
    await until(() => waiting.length === 2);
    vi.advanceTimersByTime(1_999);
    await rounds(20);
    expect(page).toBeUndefined();
    vi.advanceTimersByTime(1);
    await until(() => page !== undefined);
    expect(page).toBe(null);
  });

  // It comes out of somebody's message, and may be all it takes to get in.
  it('leaves the link out of the log, but for the host', async () => {
    const info = vi.spyOn(log, 'info');
    const paths = ['/missing', '/cut?image/png', '/page', '/to?http%3A%2F%2F', '/hop?9'];
    for (const path of paths) expect(await get(at(path), IMAGE)).toBe(null);
    const logged = JSON.stringify(info.mock.calls);
    expect(info).toHaveBeenCalledTimes(paths.length);
    expect(logged).toContain('name.test');
    expect(logged).not.toMatch(/missing|cut\?|page|to\?|hop\?/);
  });
});
