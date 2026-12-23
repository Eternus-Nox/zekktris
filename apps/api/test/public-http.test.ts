/**
 * lib/publicHttp.ts against servers that say, byte for byte, what a test tells
 * them to. What says "undici" was recorded from version 6.25.0 of the package
 * the module took the place of.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import type { Readable } from 'node:stream';
import { createServer as createTlsServer, type ConnectionOptions, type TLSSocket } from 'node:tls';
import zlib from 'node:zlib';

const world = vi.hoisted(() => ({ authority: '' }));
// Node trusts the test's authority. Whatever else the module asks for stays.
vi.mock('node:tls', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:tls')>();
  const connect = (options: ConnectionOptions) => real.connect({ ca: world.authority, ...options });
  return { ...real, connect };
});

import {
  KEPT_MAX,
  keptConnections,
  RequestFailed,
  requestPublic,
  type PublicRequest,
} from '../src/lib/publicHttp';
import { makeAuthority, makeCertificate } from './certificates';

const OK = 'HTTP/1.1 200 OK\r\n';
const HELLO = `${OK}Content-Length: 5\r\n\r\nhello`;
const CHUNKED = `${OK}Transfer-Encoding: chunked\r\n\r\n`;
const CREATED = 'HTTP/1.1 201 Created\r\nContent-Length: 0\r\n\r\n';

// ── The other side ─────────────────────────────────────────────────────────

interface TestServer {
  port: number;
  sockets: Socket[];
  requests: string[];
  stop: () => Promise<void>;
}
const servers: TestServer[] = [];

async function listen(
  talk: (socket: Socket) => void,
  tls?: { key: string; cert: string },
): Promise<TestServer> {
  const sockets: Socket[] = [];
  const onConnection = (socket: Socket): void => {
    sockets.push(socket);
    socket.on('error', () => undefined);
    talk(socket);
  };
  const server = tls
    ? createTlsServer({ ...tls, ALPNProtocols: ['h2', 'http/1.1'] }, onConnection)
    : createServer({ noDelay: true }, onConnection);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const stop = () => new Promise<void>((resolve) => server.close(() => resolve()));
  const { port } = server.address() as AddressInfo;
  servers.push({ port, sockets, requests: [], stop });
  return servers.at(-1)!;
}

/** Says `answer` to a request and hangs up, or does what it does. */
async function serve(
  answer: string | Buffer | ((socket: Socket, nth: number) => void),
  tls?: { key: string; cert: string },
): Promise<TestServer> {
  const server = await listen((socket) => {
    let heard = '';
    socket.on('data', (data) => {
      heard += data.toString('latin1');
      const head = /^[^]*?\r\n\r\n/.exec(heard)?.[0] ?? '';
      const length = head.length + Number(/^content-length: (\d+)/m.exec(head)?.[1] ?? 0);
      if (head === '' || heard.length < length) return;
      server.requests.push(heard.slice(0, length));
      heard = heard.slice(length);
      if (typeof answer === 'function') answer(socket, server.requests.length);
      else socket.end(typeof answer === 'string' ? Buffer.from(answer, 'latin1') : answer);
    });
  }, tls);
  return server;
}

/** Without time passing, which some tests hold. */
async function rounds(count: number): Promise<void> {
  for (let i = 0; i < count; i++) await new Promise((resolve) => setImmediate(resolve));
}
async function until(what: () => boolean): Promise<void> {
  for (let i = 0; !what(); i++) {
    if (i > 100_000) throw new Error('it never came to that');
    await rounds(1);
  }
}
async function soon<T>(promise: Promise<T>): Promise<T> {
  let settled = false;
  const settle = (): void => void (settled = true);
  promise.then(settle, settle);
  await until(() => settled);
  return promise;
}
const holdTime = (): void =>
  void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

afterEach(async () => {
  const open = () => servers.flatMap(({ sockets }) => sockets.filter((one) => !one.destroyed));
  for (const socket of open()) socket.resume();
  try {
    // Whatever the test did: only what waits for the next request is still open.
    await until(() => open().length === keptConnections().length);
  } finally {
    for (const socket of open()) socket.destroy();
    await Promise.all(servers.splice(0).map(({ stop }) => stop()));
    vi.useRealTimers();
  }
  await until(() => keptConnections().length === 0);
});

// ── This side ──────────────────────────────────────────────────────────────

const here = async () => [{ address: '127.0.0.1', family: 4 as const }];

/** "name.test" has no address that any name server knows (RFC 2606). */
const ask = (
  { port }: { port: number },
  { at = `http://name.test:${port}/`, ...more }: Partial<PublicRequest> & { at?: string } = {},
) =>
  requestPublic(new URL(at), {
    method: 'GET',
    headers: {},
    addresses: here,
    connectMs: 60_000,
    timeoutMs: 60_000,
    maxBody: 100_000,
    ...more,
  });

/** What came of a body, and whether it was the whole. */
async function read(body: Readable): Promise<{ bytes: Buffer; end: string }> {
  const chunks: Buffer[] = [];
  let end = 'whole';
  try {
    for await (const chunk of body) chunks.push(chunk as Buffer);
  } catch (err) {
    end = (err as RequestFailed).code;
  }
  return { bytes: Buffer.concat(chunks), end };
}

/** As in "200 whole: hello". */
async function outcomeOf(answer: string | Buffer): Promise<string> {
  try {
    const { status, body } = await ask(await serve(answer));
    const { bytes, end } = await read(body);
    return `${status} ${end}: ${bytes.toString('latin1')}`;
  } catch (err) {
    if (err instanceof RequestFailed && err.code !== 'timeout') return 'refused';
    throw err;
  }
}

const post = (server: TestServer, more: Parameters<typeof ask>[1] = {}): Promise<number> =>
  soon(
    (async () => {
      const { status, body } = await ask(server, { method: 'POST', keep: true, ...more });
      await read(body);
      // For the connection to be free again, or closed.
      await rounds(10);
      return status;
    })(),
  );

// ───────────────────────────────────────────────────────────────────────────

describe('the request', () => {
  it('asks for a page with the bytes undici sent', async () => {
    const server = await serve(HELLO);
    const at = `http://Bücher.test:${server.port}/a b?q=ü'"<>#x`;
    await ask(server, { at, headers: { accept: 'text/html' } });
    expect(server.requests).toEqual([
      'GET /a%20b?q=%C3%BC%27%22%3C%3E HTTP/1.1\r\n' +
        `host: xn--bcher-kva.test:${server.port}\r\n` +
        'connection: keep-alive\r\naccept: text/html\r\n\r\n',
    ]);
  });

  it.each([
    ['a text', 'é!', '3\r\n\r\n\xc3\xa9!'],
    ['bytes', Buffer.from([0, 13, 10, 255]), '4\r\n\r\n\0\r\n\xff'],
    ['nothing', null, '0\r\n\r\n'],
  ])('posts %s with its length', async (_what, body, sent) => {
    const server = await serve(CREATED);
    await ask(server, { method: 'POST', headers: { TTL: '60', 'Content-Length': '9' }, body });
    expect(server.requests).toEqual([
      `POST / HTTP/1.1\r\nhost: name.test:${server.port}\r\nconnection: keep-alive\r\n` +
        `TTL: 60\r\ncontent-length: ${sent}`,
    ]);
  });

  it('lets no header bring another one along', async () => {
    const server = await serve(HELLO);
    const headers = { 'x-test': 'a\r\nx-more: b' };
    await expect(ask(server, { headers })).rejects.toMatchObject({ code: 'ERR_INVALID_CHAR' });
    expect(server.requests).toEqual([]);
  });

  it.each([
    'ftp://name.test/',
    'http://user@name.test/',
    'http://:password@name.test/',
    'http://name.test:25/',
    'https://name.test:6667/',
  ])('is not made to %s', async (at) => {
    const addresses = vi.fn(here);
    await expect(ask({ port: 0 }, { at, addresses })).rejects.toBeInstanceOf(RequestFailed);
    expect(addresses).not.toHaveBeenCalled();
  });
});

describe('the connection', () => {
  it.each([
    ['a name', 'name.test', 'name.test'],
    ['an address', '192.0.2.1', '192.0.2.1'],
    ['an address in an odd notation', '0xc0.0.513', '192.0.2.1'],
    ['an IPv6 address', '[2001:db8::1]', '2001:db8::1'],
  ])('is made to where the caller says that %s is, asked once', async (_what, host, asked) => {
    const server = await serve(HELLO);
    const addresses = vi.fn(here);
    const { status } = await ask(server, { at: `http://${host}:${server.port}/`, addresses });
    expect(status).toBe(200);
    expect(addresses.mock.calls).toEqual([[asked]]);
  });

  it('is made to the next address when nobody is at the first', async () => {
    const nobody = { address: '::1', family: 6 as const };
    const { status } = await ask(await serve(HELLO), {
      addresses: async () => [nobody, ...(await here())],
    });
    expect(status).toBe(200);
  });

  // Nothing is sent to the broadcast address: the system refuses it at once.
  it.each(['http', 'https'])('to %s may fail before it has begun', async (protocol) => {
    const nowhere = async () => [{ address: '255.255.255.255', family: 4 as const }];
    const failed = ask({ port: 443 }, { at: `${protocol}://name.test/`, addresses: nowhere });
    await expect(failed).rejects.toThrow(/^request failed: E[A-Z]+$/);
  });

  // Node's own message has the address in it.
  it('says why it was not made, and nothing of where to', async () => {
    const server = await serve(HELLO);
    await server.stop();
    await expect(ask(server)).rejects.toThrow(/^request failed: ECONNREFUSED$/);
    const unknown = Object.assign(new Error('getaddrinfo name.test'), { code: 'ENOTFOUND' });
    const lost = ask(server, { addresses: () => Promise.reject(unknown) });
    await expect(lost).rejects.toThrow(/^request failed: ENOTFOUND$/);
    await expect(ask(server, { addresses: async () => [] })).rejects.toThrow('no address');
  });
});

describe('TLS', () => {
  const authority = makeAuthority('Test authority');
  world.authority = authority.cert;

  it('goes by the name, on the address it was given', async () => {
    const server = await serve(HELLO, makeCertificate(authority, { dns: 'name.test' }));
    const { body } = await ask(server, { at: `https://name.test:${server.port}/` });
    expect(String((await read(body)).bytes)).toBe('hello');
    const [socket] = server.sockets as TLSSocket[];
    expect([socket!.servername, socket!.alpnProtocol]).toEqual(['name.test', 'http/1.1']);
    expect(server.requests[0]).toContain(`\r\nhost: name.test:${server.port}\r\n`);
  });

  it('goes by the address when there is no name', async () => {
    const server = await serve(HELLO, makeCertificate(authority, { ip: '127.0.0.1' }));
    const { status } = await ask(server, { at: `https://127.0.0.1:${server.port}/` });
    expect(status).toBe(200);
    expect((server.sockets[0] as TLSSocket).servername).toBe(false);
  });

  it.each([
    ['for another name', { dns: 'other.test' }, authority, 1, /ALTNAME/],
    ['for an address and not the name', { ip: '127.0.0.1' }, authority, 1, /ALTNAME/],
    ['that has run out', { dns: 'name.test' }, authority, -1, /EXPIRED/],
    ['that nobody known vouches for', { dns: 'name.test' }, makeAuthority('Nobody'), 1, /VERIFY/],
  ])('says nothing to a server with a certificate %s', async (_what, host, by, days, code) => {
    const server = await serve(HELLO, makeCertificate(by, host, days));
    const asking = ask(server, { at: `https://name.test:${server.port}/` });
    await expect(asking).rejects.toMatchObject({ code: expect.stringMatching(code) });
    expect(server.requests).toEqual([]);
  });
});

describe('the deadline', () => {
  it('counts from the start, however often a byte of the body comes', async () => {
    holdTime();
    const server = await serve((socket) => socket.write(`${OK}\r\n`));
    const asking = ask(server, {
      timeoutMs: 10_000,
      addresses: async () => {
        await new Promise((resolve) => setTimeout(resolve, 4_000));
        return here();
      },
    });
    vi.advanceTimersByTime(4_000);
    const chunks = (await soon(asking)).body[Symbol.asyncIterator]();
    for (let second = 5; second < 10; second++) {
      vi.advanceTimersByTime(1_000);
      server.sockets[0]!.write('.');
      expect(String((await soon(chunks.next())).value)).toBe('.');
    }
    vi.advanceTimersByTime(1_000);
    await expect(soon(chunks.next())).rejects.toThrow('cut short');
  });

  it('ends a head that never does', async () => {
    holdTime();
    const server = await serve((socket) => socket.write(OK));
    let end: unknown;
    ask(server, { timeoutMs: 10_000 }).catch((err: unknown) => (end = err));
    await until(() => server.requests.length === 1);
    for (let second = 1; second < 10; second++) {
      vi.advanceTimersByTime(1_000);
      server.sockets[0]!.write(`x-${second}: 1\r\n`);
      await rounds(10);
      expect(end).toBeUndefined();
    }
    vi.advanceTimersByTime(1_000);
    await until(() => end !== undefined);
    expect(end).toMatchObject({ name: 'TimeoutError', message: 'request failed: timeout' });
  });

  it('is an earlier one for the lookup, and nobody is connected to after it', async () => {
    holdTime();
    const server = await serve(HELLO);
    let answer: (found: Awaited<ReturnType<typeof here>>) => void = () => undefined;
    const addresses = () => new Promise<Awaited<ReturnType<typeof here>>>((r) => (answer = r));
    const asking = ask(server, { connectMs: 3_000, timeoutMs: 10_000, addresses });
    vi.advanceTimersByTime(3_000);
    await expect(soon(asking)).rejects.toMatchObject({ name: 'TimeoutError' });
    answer(await here());
    await rounds(100);
    expect(server.sockets).toEqual([]);
  });

  it('is that earlier one for the TLS handshake too', async () => {
    holdTime();
    const server = await listen((socket) => socket.resume());
    const at = `https://name.test:${server.port}/`;
    const asking = ask(server, { at, connectMs: 3_000, timeoutMs: 10_000 });
    await until(() => server.sockets.length === 1);
    vi.advanceTimersByTime(3_000);
    await expect(soon(asking)).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('closes the connection though nobody reads the body', async () => {
    holdTime();
    const server = await serve((socket) => socket.write(`${OK}Content-Length: 9\r\n\r\nhello`));
    await soon(ask(server, { timeoutMs: 10_000 }));
    expect(server.sockets[0]!.destroyed).toBe(false);
    vi.advanceTimersByTime(10_000);
    await until(() => server.sockets[0]!.destroyed);
  });

  // The answer is whole by then, so there is nothing left to end but the rest
  // of the request, which nobody will ever read.
  it('closes the connection to a server that answers without hearing us out', async () => {
    holdTime();
    let heard = 0;
    const server = await listen((socket) => {
      socket.on('data', (data) => (heard += data.length));
      socket.once('data', () => socket.pause().write(CREATED));
    });
    const body = Buffer.alloc(16 * 1024 * 1024);
    expect(await post(server, { body, timeoutMs: 10_000 })).toBe(201);
    vi.advanceTimersByTime(10_000);
    await rounds(100);
    server.sockets[0]!.resume();
    await until(() => server.sockets[0]!.destroyed);
    expect(heard).toBeLessThan(body.length);
  });
});

describe('the answer', () => {
  it.each([
    ['a length', HELLO, '200 whole: hello'],
    ['more than its length', `${HELLO}, sam`, '200 whole: hello'],
    ['chunks', `${CHUNKED}2\r\nhe\r\n3;a=b\r\nllo\r\n0\r\nX-Later: 1\r\n\r\n`, '200 whole: hello'],
    ['an end that is the end of the connection', `${OK}\r\nhello`, '200 whole: hello'],
    ['HTTP/1.0', 'HTTP/1.0 200 OK\r\n\r\nhello', '200 whole: hello'],
    [
      'no reason and no spaces',
      'HTTP/1.1 200\r\nCONTENT-length:5\r\n\r\nhello',
      '200 whole: hello',
    ],
    ['an error', 'HTTP/1.1 404 Not Found\r\nContent-Length: 5\r\n\r\nhello', '404 whole: hello'],
    ['a length but no body', 'HTTP/1.1 204 No\r\nContent-Length: 5\r\n\r\n', '204 whole: '],
    [
      'the length of what it leaves out',
      'HTTP/1.1 304 No\r\nContent-Length: 5\r\n\r\n',
      '304 whole: ',
    ],
    ['heads before its own', `HTTP/1.1 103 Hints\r\nLink: x\r\n\r\n${HELLO}`, '200 whole: hello'],
    // undici gave up on this one, but a server may send it unasked (RFC 9110, 15.2).
    ['a head that tells us to go on', `HTTP/1.1 100 Continue\r\n\r\n${HELLO}`, '200 whole: hello'],
  ])('can have %s', async (_what, answer, outcome) => {
    expect(await outcomeOf(answer)).toBe(outcome);
  });

  it('is an answer too when it says to look elsewhere', async () => {
    const server = await serve('HTTP/1.1 302 Found\r\nLocation: /two\r\nContent-Length: 0\r\n\r\n');
    const { status, headers } = await ask(server);
    expect([status, headers.location]).toEqual([302, '/two']);
    expect(server.requests).toHaveLength(1);
  });

  // Where two readers could disagree about where an answer ends.
  it.each([
    [
      'a length and chunks',
      `${OK}Content-Length: 3\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`,
    ],
    [
      'chunks and a length',
      `${OK}Transfer-Encoding: chunked\r\nContent-Length: 3\r\n\r\n0\r\n\r\n`,
    ],
    ['two lengths', `${OK}Content-Length: 5\r\nContent-Length: 4\r\n\r\nhello`],
    ['the same length twice', `${OK}Content-Length: 5\r\nContent-Length: 5\r\n\r\nhello`],
    ['a list of lengths', `${OK}Content-Length: 5, 5\r\n\r\nhello`],
    ['a length with a sign', `${OK}Content-Length: +5\r\n\r\nhello`],
    ['a length below zero', `${OK}Content-Length: -1\r\n\r\nhello`],
    ['a hexadecimal length', `${OK}Content-Length: 0x5\r\n\r\nhello`],
    ['a length and letters', `${OK}Content-Length: 5abc\r\n\r\nhello`],
    ['a length of nothing', `${OK}Content-Length:\r\n\r\nhello`],
    ['a length past any number', `${OK}Content-Length: 18446744073709551616\r\n\r\nhello`],
    ['a space before a colon', `${OK}Content-Length : 5\r\n\r\nhello`],
    ['a header line without a colon', `${OK}X-Test\r\nContent-Length: 5\r\n\r\nhello`],
    ['lines that end in LF alone', 'HTTP/1.1 200 OK\nContent-Length: 5\n\nhello'],
    ['a line that ends in CR alone', `${OK}X-Test: a\rContent-Length: 5\r\n\r\nhello`],
    ['a NUL in a header', `${OK}X-Test: a\0b\r\nContent-Length: 5\r\n\r\nhello`],
    ['a status of two digits', 'HTTP/1.1 20 OK\r\nContent-Length: 5\r\n\r\nhello'],
    ['a status of zero', 'HTTP/1.1 000 OK\r\nContent-Length: 5\r\n\r\nhello'],
    ['another protocol', 'SSH-2.0-OpenSSH_9.9\r\n'],
    ['a switch to another protocol', 'HTTP/1.1 101 S\r\nConnection: upgrade\r\nUpgrade: x\r\n\r\n'],
    ['a switch to nothing', `HTTP/1.1 101 Switching Protocols\r\n\r\n${HELLO}`],
    ['no answer behind the heads before it', 'HTTP/1.1 103 Hints\r\n\r\n'],
    ['half a head', `${OK}Content-Le`],
    ['nothing', ''],
    // undici let these through.
    ['a header over two lines', `${OK}X-Test: a\r\n b\r\nContent-Length: 5\r\n\r\nhello`],
    ['a header without a name', `${OK}: a\r\nContent-Length: 5\r\n\r\nhello`],
    ['a space in the name of a header', `${OK}X Test: a\r\nContent-Length: 5\r\n\r\nhello`],
    ['an empty line that ends in LF alone', `${OK}Content-Length: 5\r\n\nhello`],
    ['a CR in the first line', 'HTTP/1.1 200 a\rb\r\nContent-Length: 5\r\n\r\nhello'],
  ])('is none with %s', async (_what, answer) => {
    expect(await outcomeOf(answer)).toBe('refused');
  });

  it.each([
    ['the length says so', `${OK}Content-Length: 6\r\n\r\nhello`, 'hello'],
    ['the last chunk is missing', `${CHUNKED}5\r\nhello\r\n`, 'hello'],
    ['the end of the last chunk is missing', `${CHUNKED}5\r\nhello\r\n0\r\n`, 'hello'],
    [
      'a chunk is shorter than its size',
      `${CHUNKED}5\r\nhello\r\n5\r\nsam\r\n0\r\n\r\n`,
      'hellosam\r\n',
    ],
    ['a chunk is longer than its size', `${CHUNKED}5\r\nhello, sam\r\n0\r\n\r\n`, 'hello'],
    ['a size is written as 0x5', `${CHUNKED}0x5\r\nhello\r\n0\r\n\r\n`, ''],
    ['a size is below zero', `${CHUNKED}-5\r\nhello\r\n0\r\n\r\n`, ''],
    ['a size has a space', `${CHUNKED}5 \r\nhello\r\n0\r\n\r\n`, ''],
    ['a size is past any number', `${CHUNKED}FFFFFFFFFFFFFFFFF\r\nhello\r\n0\r\n\r\n`, ''],
    ['a size ends in LF alone', `${CHUNKED}5\nhello\r\n0\r\n\r\n`, ''],
    ['a chunk ends in LF alone', `${CHUNKED}5\r\nhello\n0\r\n\r\n`, 'hello'],
    [
      'a length comes after the chunks',
      `${CHUNKED}5\r\nhello\r\n0\r\nContent-Length: 9\r\n\r\n`,
      'hello',
    ],
    // undici took this for the whole.
    [
      'the last chunk is missing, and the server said it would hang up',
      `${OK}Connection: close\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n`,
      'hello',
    ],
  ])('is not the whole when %s', async (_what, answer, came) => {
    expect(await outcomeOf(answer)).toBe(`200 cut short: ${came}`);
  });

  it('fails when the connection is reset, wherever that is', async () => {
    const atOnce = await listen((socket) => socket.resetAndDestroy());
    await expect(ask(atOnce)).rejects.toBeInstanceOf(RequestFailed);
    for (const said of ['', 'HTTP/1.1 2', `${OK}Content-Le`]) {
      const server = await serve((socket) => {
        socket.write(said);
        setImmediate(() => socket.resetAndDestroy());
      });
      await expect(ask(server)).rejects.toBeInstanceOf(RequestFailed);
    }
    const server = await serve((socket) => socket.write(`${OK}Content-Length: 9\r\n\r\nhello`));
    const chunks = (await ask(server)).body[Symbol.asyncIterator]();
    expect(String((await chunks.next()).value)).toBe('hello');
    server.sockets[0]!.resetAndDestroy();
    await expect(chunks.next()).rejects.toThrow('cut short');
  });

  it('is handed over as it comes', async () => {
    const zip = zlib.createGzip();
    const server = await serve((socket) => {
      socket.write(`${OK}Content-Encoding: gzip\r\n\r\n`);
      zip.pipe(socket);
      zip.write('hello');
      zip.flush();
    });
    const chunks = (await ask(server)).body[Symbol.asyncIterator]();
    expect(String((await soon(chunks.next())).value)).toBe('hello');
    zip.end(', sam');
    expect(String((await soon(chunks.next())).value)).toBe(', sam');
    expect((await soon(chunks.next())).done).toBe(true);
  });

  it('waits at the server until somebody reads it, and ends when nobody wants it', async () => {
    const server = await serve((socket) => {
      socket.write(`${OK}\r\n`);
      const more = (): void => {
        while (!socket.destroyed && socket.write(Buffer.alloc(64 * 1024)));
      };
      socket.on('drain', more);
      more();
    });
    const { body } = await ask(server, { maxBody: Infinity });
    await rounds(2_000);
    // What the buffers of two operating systems hold.
    expect(server.sockets[0]!.bytesWritten).toBeLessThan(16 * 1024 * 1024);
    body.destroy();
    await until(() => server.sockets[0]!.destroyed);
  });
});

/** "hello", by Python's zlib, and as a stored block by hand (RFC 7932). */
const CODED = {
  gzip: '1f8b08000000000002ffcb48cdc9c9070086a6103605000000',
  deflate: '789ccb48cdc9c90700062c0215',
  // Not what the word stands for, but what some servers take it for.
  'bare deflate': 'cb48cdc9c90700',
  br: '40001068656c6c6f03',
};
const coded = (coding: string, body: Buffer): Buffer =>
  Buffer.concat([
    Buffer.from(`${OK}Content-Encoding: ${coding}\r\nContent-Length: ${body.length}\r\n\r\n`),
    body,
  ]);

describe('content codings', () => {
  it.each([
    ['gzip', 'gzip', CODED.gzip],
    ['gzip by its old name', 'X-GZip', CODED.gzip],
    ['deflate', 'deflate', CODED.deflate],
    ['bare deflate', 'deflate', CODED['bare deflate']],
    ['br', 'br', CODED.br],
  ])('reads %s', async (_what, coding, body) => {
    expect(await outcomeOf(coded(coding, Buffer.from(body, 'hex')))).toBe('200 whole: hello');
    expect(await outcomeOf(coded(coding, Buffer.alloc(0)))).toBe('200 whole: ');
  });

  it('reads one inside the other, up to five', async () => {
    const { gzipSync, deflateRawSync, deflateSync, brotliCompressSync } = zlib;
    const text = Buffer.concat([randomBytes(20_000), Buffer.alloc(20_000, 'hello')]);
    const five = [gzipSync, brotliCompressSync, deflateSync, deflateRawSync, gzipSync];
    const body = five.reduce((bytes, code) => code(bytes), text);
    const answer = coded('gzip, br,deflate , deflate, gzip', body);
    expect(await outcomeOf(answer)).toBe(`200 whole: ${text.toString('latin1')}`);
    expect(await outcomeOf(coded('gzip,'.repeat(5), body))).toBe('refused');
  });

  it('leaves what it can’t read as it came', async () => {
    const gzip = Buffer.from(CODED.gzip, 'hex');
    for (const coding of ['zstd', 'identity', 'gzip, zstd', 'zstd, gzip', 'constructor']) {
      expect(await outcomeOf(coded(coding, gzip))).toBe(`200 whole: ${gzip.toString('latin1')}`);
    }
  });

  it('fails on a body that isn’t what it says', async () => {
    for (const coding of ['gzip', 'deflate', 'br']) {
      const { body } = await ask(await serve(coded(coding, Buffer.from('xhello, sam'))));
      const { bytes, end } = await read(body);
      expect([bytes.length, end]).toEqual([0, expect.stringMatching(/^(Z_|ERR_)/)]);
    }
  });

  // An unfinished page still has its head, which is all a preview needs.
  it('reads as far as it goes when the rest is missing', async () => {
    const text = randomBytes(30_000);
    for (const [coding, code] of [
      ['gzip', zlib.gzipSync],
      ['deflate', zlib.deflateSync],
      ['deflate', zlib.deflateRawSync],
      ['br', zlib.brotliCompressSync],
    ] as const) {
      const body = code(text);
      const whole = coded(coding, body);
      const half = whole.subarray(0, whole.length - body.length / 2);
      const { bytes, end } = await read((await ask(await serve(half))).body);
      expect([coding, end]).toEqual([coding, 'cut short']);
      expect(bytes.length).toBeGreaterThan(5_000);
      expect(bytes.equals(text.subarray(0, bytes.length))).toBe(true);
    }
  });
});

describe('the limits', () => {
  const zeros = Buffer.alloc(4 * 1024 * 1024);

  it.each([
    ['as it is', '', (body: Buffer) => body],
    ['in gzip', 'gzip', zlib.gzipSync],
    ['in deflate', 'deflate', zlib.deflateSync],
    ['in bare deflate', 'deflate', zlib.deflateRawSync],
    ['in br', 'br', zlib.brotliCompressSync],
  ] as const)('hold for a body that comes %s', async (_what, coding, code) => {
    const get = async (size: number) => {
      const server = await serve(coded(coding, code(zeros.subarray(0, size))));
      const { bytes, end } = await read((await ask(server)).body);
      return { end, length: bytes.length };
    };
    expect(await get(100_000)).toEqual({ end: 'whole', length: 100_000 });
    for (const size of [100_001, zeros.length]) {
      const { end, length } = await get(size);
      expect(end).toBe('too long');
      expect(length).toBeLessThanOrEqual(100_000);
    }
  });

  // Hours of work for nothing, if it were for the size of the result.
  it('hold for a body that comes to nothing, at every step of the way there', async () => {
    const emptyBlocks = Buffer.alloc(200_000, Buffer.from('000000ffff', 'hex'));
    const end = Buffer.from('010000ffff', 'hex');
    const nothing = Buffer.concat([emptyBlocks, end]);
    expect(await outcomeOf(coded('deflate', nothing))).toBe('200 too long: ');
    expect(await outcomeOf(coded('deflate, gzip', zlib.gzipSync(nothing)))).toBe('200 too long: ');
  });

  // Each takes its time, unless Node puts them together, as it does since 26.15
  // or so.
  it('hold for the number of pieces', async () => {
    const answer = `${CHUNKED}${'1\r\nA\r\n'.repeat(30_000)}0\r\n\r\n`;
    const { body } = await ask(await serve(answer));
    let pieces = 0;
    body.on('data', () => pieces++);
    await new Promise((resolve) => body.on('close', resolve));
    expect(pieces).toBeLessThan(25_000);
  });

  it('hold for heads, and for what else comes with the chunks', async () => {
    const long = (length: number): string => `X-Long: ${'a'.repeat(length)}\r\n`;
    expect(await outcomeOf(`${OK}${long(15_000)}\r\nhello`)).toBe('200 whole: hello');
    expect(await outcomeOf(`${OK}${long(17_000)}\r\nhello`)).toBe('refused');
    expect(await outcomeOf(`${CHUNKED}5\r\nhello\r\n0\r\n${long(17_000)}\r\n`)).toBe(
      '200 cut short: hello',
    );
    expect(await outcomeOf(`${CHUNKED}5;${'a'.repeat(17_000)}\r\nhello\r\n0\r\n\r\n`)).toBe(
      '200 cut short: ',
    );
  });

  it('hold for the heads before the answer', async () => {
    const hint = 'HTTP/1.1 103 Early Hints\r\nLink: x\r\n\r\n';
    expect(await outcomeOf(hint.repeat(20) + HELLO)).toBe('200 whole: hello');
    expect(await outcomeOf(hint.repeat(21) + HELLO)).toBe('refused');
  });
});

describe('a connection that is kept', () => {
  const created = (socket: Socket): void => void socket.write(CREATED);
  beforeEach(holdTime);

  it('is used for the next request, without asking where to', async () => {
    const server = await serve(created);
    const addresses = vi.fn(here);
    for (let i = 0; i < 12; i++) expect(await post(server, { addresses })).toBe(201);
    expect(server.sockets).toHaveLength(1);
    expect(server.requests).toHaveLength(12);
    expect(addresses).toHaveBeenCalledTimes(1);
  });

  it('is there for one request at a time, and not when the last one will do', async () => {
    const used: Socket[] = [];
    const server = await serve((socket) => {
      used.push(socket);
      created(socket);
    });
    await post(server);
    await Promise.all([post(server), post(server)]);
    expect(server.sockets).toHaveLength(2);
    expect(keptConnections()).toHaveLength(2);
    for (let i = 0; i < 3; i++) await post(server);
    expect(new Set(used.slice(-3)).size).toBe(1);
  });

  // The certificate was checked for one name only.
  it('is not for another name or port, though the address is the same', async () => {
    const [server, other] = [await serve(created), await serve(created)];
    await post(server);
    await post(server, { at: `http://other.test:${server.port}/` });
    await post(server, { at: `http://name.test:${other.port}/` });
    expect([server.sockets.length, other.sockets.length]).toEqual([2, 1]);
  });

  it('is neither left behind nor used by a request that doesn’t say so', async () => {
    const server = await serve(created);
    await post(server, { keep: false });
    expect(keptConnections()).toEqual([]);
    await post(server);
    await post(server, { keep: false });
    expect(server.sockets).toHaveLength(3);
  });

  it('is closed after a second', async () => {
    const server = await serve(created);
    await post(server);
    vi.advanceTimersByTime(999);
    expect(keptConnections()).toEqual([`http://name.test:${server.port}`]);
    vi.advanceTimersByTime(1);
    expect(keptConnections()).toEqual([]);
    await until(() => server.sockets[0]!.destroyed);
  });

  it('is left alone while it is in use again', async () => {
    const server = await serve((socket, nth) => void (nth === 1 && created(socket)));
    await post(server);
    const second = post(server);
    await until(() => server.requests.length === 2);
    vi.advanceTimersByTime(5_000);
    created(server.sockets[0]!);
    expect(await second).toBe(201);
    expect(server.sockets).toHaveLength(1);
  });

  it.each([
    ['said that it will hang up', CREATED.replace('\r\n\r\n', '\r\nConnection: close\r\n\r\n')],
    ['speaks HTTP/1.0', CREATED.replace('1.1', '1.0')],
    [
      'keeps it for a moment only',
      CREATED.replace('\r\n\r\n', '\r\nKeep-Alive: timeout=2\r\n\r\n'),
    ],
    ['said more than it was asked', `${CREATED}${CREATED}`],
    ['answered at too great a length', `${OK}Content-Length: 100001\r\n\r\n${'a'.repeat(100_001)}`],
  ])('is none when the server %s', async (_what, answer) => {
    const server = await serve((socket) => socket.write(answer));
    await post(server);
    expect(keptConnections()).toEqual([]);
  });

  it('is given up when the server hangs up, or speaks without being asked', async () => {
    const server = await serve(created);
    for (const leave of [
      (socket: Socket) => socket.end(),
      (socket: Socket) => socket.resetAndDestroy(),
      (socket: Socket) => socket.write('HTTP/1.1 408 Too Slow\r\nContent-Length: 0\r\n\r\n'),
    ]) {
      expect(await post(server)).toBe(201);
      expect(keptConnections()).toHaveLength(1);
      leave(server.sockets.at(-1)!);
      await until(() => keptConnections().length === 0);
    }
    expect(await post(server)).toBe(201);
    expect(server.sockets).toHaveLength(4);
  });

  // The first one may have arrived, and a message must not come twice.
  it('is not replaced by a second try when it breaks', async () => {
    const server = await serve((socket, nth) => {
      if (nth === 1) created(socket);
      else socket.end();
    });
    expect(await post(server)).toBe(201);
    await expect(post(server)).rejects.toBeInstanceOf(RequestFailed);
    await rounds(100);
    expect([server.sockets.length, server.requests.length]).toEqual([1, 2]);
  });

  it('is one of a limited number, and the one unused for longest goes', async () => {
    const server = await serve(created);
    const at = (n: number): string => `http://host-${n}.test:${server.port}`;
    for (let n = 0; n < KEPT_MAX; n++) await post(server, { at: at(n) });
    await post(server, { at: at(0) });
    await post(server, { at: at(KEPT_MAX) });
    const kept = keptConnections();
    expect(kept).toHaveLength(KEPT_MAX);
    expect(kept).toEqual(expect.arrayContaining([at(0), at(2), at(KEPT_MAX)]));
    expect(kept).not.toContain(at(1));
    await until(() => server.sockets[1]!.destroyed);
  });
});
