/**
 * HTTP requests to servers someone else chose
 * -------------------------------------------
 * The links in messages (services/embeds.ts), and the addresses of push
 * subscribers and bots (lib/publicPost.ts). Whoever runs the server at the
 * other end may be an attacker. HTTP/1.1 (RFC 9110 and 9112) with Node's own
 * parser, TLS and zlib:
 *  - A connection is made to the addresses the caller has looked up and
 *    checked. Nothing in here looks a name up: the second answer could be
 *    another one (DNS rebinding). TLS and the Host header still go by the name.
 *  - The answer is parsed strictly, and its head may have 16 KB, whatever
 *    flags the process runs with.
 *  - The exchange is over after `timeoutMs`, the body included. An idle
 *    timeout never fires on a server that sends a byte now and then.
 *  - The body may have `maxBody` bytes, as sent and after each decompression:
 *    a few KB of gzip can hold gigabytes.
 *
 * Left out on purpose: redirects (a 3xx is an answer like any other, its
 * target needs a check of its own), proxies (one would look the name up
 * again), a second try (the first may have arrived), HTTP/2 and cookies.
 */
import http, { type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import { connect as connectTcp, isIP, type LookupFunction, type Socket } from 'node:net';
import { pipeline, Transform, type Readable } from 'node:stream';
import { connect as connectTls } from 'node:tls';
import zlib from 'node:zlib';
import type { HostAddress } from './resolveHost';

export interface PublicRequest {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string | Buffer | null;
  /** The host's addresses, checked. Asked for when a connection is needed. */
  addresses: (hostname: string) => Promise<HostAddress[]>;
  /** To the end of the TLS handshake, `addresses` included. */
  connectMs: number;
  /** To the end of the body. */
  timeoutMs: number;
  maxBody: number;
  /** Use a connection to the same host again, and leave it for the next. */
  keep?: boolean;
}

export interface PublicResponse {
  status: number;
  headers: IncomingHttpHeaders;
  /** Decompressed. Ends with an error when there should have been more of it.
      Destroying it closes the connection. */
  body: Readable;
}

/** `code` is Node's, or a word of our own. Node's messages can name the
    address; this one is safe to log. */
export class RequestFailed extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`request failed: ${code}`);
    this.code = code;
    this.name = code === 'timeout' ? 'TimeoutError' : 'RequestFailed';
  }
}

function failure(err: unknown): RequestFailed {
  if (err instanceof RequestFailed) return err;
  return new RequestFailed((err as NodeJS.ErrnoException | undefined)?.code ?? 'unknown');
}

const MAX_HEAD_BYTES = 16 * 1024;
/** Heads that only say that the answer will come. */
const MAX_1XX = 20;
/** HTTP chunks and TLS records of a body. One with a single byte in it takes
    as much time as a full one, and nothing else runs meanwhile. (Only the
    latest versions of Node put them together.) */
const MAX_PIECES = 20_000;

/** Where other protocols live, whose servers could take a request for commands
    (https://fetch.spec.whatwg.org/#port-blocking). */
const OTHER_PORTS = new Set(
  (
    '1 7 9 11 13 15 17 19 20 21 22 23 25 37 42 43 53 69 77 79 87 95 101 102 103 104 109 110 111 ' +
    '113 115 117 119 123 135 137 139 143 161 179 389 427 465 512 513 514 515 526 530 531 532 540 ' +
    '548 554 556 563 587 601 636 989 990 993 995 1719 1720 1723 2049 3659 4045 4190 5060 5061 ' +
    '6000 6566 6665 6666 6667 6668 6669 6679 6697 10080'
  ).split(' '),
);

/** Resolves when the head of the answer is in. */
export async function requestPublic(url: URL, request: PublicRequest): Promise<PublicResponse> {
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new RequestFailed('protocol');
  if (url.username || url.password) throw new RequestFailed('password in the url');
  if (OTHER_PORTS.has(url.port)) throw new RequestFailed('port');
  const { keep, connectMs, timeoutMs, maxBody } = request;
  const until = performance.now() + timeoutMs;
  const socket =
    (keep ? takeKept(url.origin) : undefined) ??
    (await connect(url, request.addresses, Math.min(connectMs, timeoutMs)));
  try {
    const res = await exchange(url, request, socket, until - performance.now());
    const status = res.statusCode ?? 0;
    // Not an answer. Node leaves out the 1xx that may come before one.
    if (status < 200) throw new RequestFailed('status');
    return { status, headers: res.headers, body: decode(res, maxBody) };
  } catch (err) {
    socket.destroy();
    throw failure(err);
  }
}

function connect(url: URL, addresses: PublicRequest['addresses'], ms: number): Promise<Socket> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const secure = url.protocol === 'https:';
  return new Promise((resolve, reject) => {
    let socket: Socket | undefined;
    let over = false;
    const fail = (err: unknown): void => {
      over = true;
      clearTimeout(timer);
      socket?.destroy();
      reject(failure(err));
    };
    const timer = setTimeout(fail, ms, new RequestFailed('timeout'));
    addresses(host)
      .then((found) => {
        if (over) return;
        const [first] = found;
        if (!first) throw new RequestFailed('no address');
        // Answers later, never at once. The system can refuse a connection on
        // the spot, as it does IPv6 without a route. Up to Node 26.2 at least,
        // tls.connect() then throws halfway, and the error of a socket that
        // nobody was given ends the process.
        const lookup: LookupFunction = (_host, options, callback) =>
          process.nextTick(() => {
            if (options.all) callback(null, found);
            else callback(null, first.address, first.family);
          });
        const to = {
          // Node connects to an address without a call of `lookup`.
          host: isIP(host) ? first.address : host,
          port: url.port === '' ? (secure ? 443 : 80) : Number(url.port),
          lookup,
          noDelay: true,
        };
        socket = secure
          ? connectTls({ ...to, servername: isIP(host) ? '' : host, ALPNProtocols: ['http/1.1'] })
          : connectTcp(to);
        // For as long as it lives: an error nobody listens for ends the process.
        socket.on('error', fail);
        socket.once(secure ? 'secureConnect' : 'connect', () => {
          clearTimeout(timer);
          resolve(socket!);
        });
      })
      .catch(fail);
  });
}

function exchange(
  url: URL,
  { method, headers, body, keep }: PublicRequest,
  socket: Socket,
  ms: number,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    let answer: IncomingMessage | undefined;
    const payload = method === 'POST' ? Buffer.from(body ?? '') : undefined;
    const req = http.request({
      createConnection: () => socket,
      method,
      path: url.pathname + url.search,
      headers: {
        host: url.host,
        connection: 'keep-alive',
        ...headers,
        ...(payload && { 'content-length': payload.length }),
      },
      insecureHTTPParser: false,
      maxHeaderSize: MAX_HEAD_BYTES,
    });
    // The socket, not the request: that one may have ended with the answer,
    // while the other side never read all of it.
    const stop = (code: string): void => {
      reject(new RequestFailed(code));
      socket.destroy();
    };
    const timer = setTimeout(stop, ms, 'timeout');
    let early = 0;
    req.on('information', () => {
      if (++early > MAX_1XX) stop('1xx');
    });
    // Too late for this once the head is in. Then the body ends with an error.
    req.on('error', (err) => reject(failure(err)));
    req.on('response', (res) => {
      answer = res;
      resolve(res);
    });
    // Comes last. Either the connection is closed, or the answer was read to
    // its end and another request may follow.
    req.on('close', () => {
      clearTimeout(timer);
      reject(new RequestFailed('closed'));
      if (keep && answer && staysOpen(answer)) keepOpen(url.origin, socket);
      else socket.destroy();
    });
    req.end(payload);
  });
}

// ── Content codings (RFC 9110, section 8.4) ────────────────────────────────

/** Each one works on what the one before made of it. */
const MAX_CODINGS = 5;
/** Without its last bytes, a compressed body is as good as it goes. */
const ZLIB = { flush: zlib.constants.Z_SYNC_FLUSH, finishFlush: zlib.constants.Z_SYNC_FLUSH };
const BROTLI = {
  flush: zlib.constants.BROTLI_OPERATION_FLUSH,
  finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH,
};

type Decoder = Transform | ((source: AsyncIterable<Buffer>) => AsyncIterable<Buffer>);

const DECODERS = new Map<string, () => Decoder>([
  ['gzip', () => zlib.createGunzip(ZLIB)],
  ['x-gzip', () => zlib.createGunzip(ZLIB)],
  ['deflate', () => inflate],
  ['br', () => zlib.createBrotliDecompress(BROTLI)],
]);

/** "deflate" is the zlib format, but some servers send the bare data that
    belongs inside it. The first byte tells. */
async function* inflate(source: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  const chunks = source[Symbol.asyncIterator]();
  const { value: first, done } = await chunks.next();
  if (done) return;
  const all = async function* (): AsyncGenerator<Buffer> {
    yield first;
    yield* { [Symbol.asyncIterator]: () => chunks };
  };
  const bare = (first[0]! & 0x0f) !== 8;
  const inflated = bare ? zlib.createInflateRaw(ZLIB) : zlib.createInflate(ZLIB);
  yield* pipeline(all, inflated, () => undefined);
}

/** Lets `bytes` through, and ends with the error `cut` has by then. */
function atMost(bytes: number, cut?: () => Error | undefined): Transform {
  let left = bytes;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      left -= chunk.length;
      if (left < 0) done(new RequestFailed('too long'));
      else done(null, chunk);
    },
    flush: (done) => done(cut?.()),
  });
}

function decode(res: IncomingMessage, maxBody: number): Readable {
  const codings = (res.headers['content-encoding'] ?? '').toLowerCase().split(',');
  if (codings.length > MAX_CODINGS) throw new RequestFailed('codings');
  const decoders = codings.reverse().map((coding) => DECODERS.get(coding.trim()));
  let cut: Error | undefined;
  const last = atMost(maxBody, () => cut);
  let first = last;
  // With one that nobody knows, or none, the body stays as it came.
  if (!decoders.includes(undefined)) {
    first = atMost(maxBody);
    const between = decoders.flatMap((make) => [atMost(maxBody), make!()]).slice(1);
    pipeline([first, ...between, last] as NodeJS.ReadWriteStream[], () => undefined);
  }
  // Not a part of the pipeline, which would end all of it at once: what came
  // before the answer broke off can still be of use.
  let pieces = 0;
  res.on('data', () => {
    if (++pieces > MAX_PIECES) res.destroy();
  });
  res.pipe(first);
  res.on('close', () => {
    if (res.readableEnded) return;
    cut = new RequestFailed('cut short');
    first.end();
  });
  last.on('close', () => res.destroy());
  // An error nobody listens for ends the process.
  last.on('error', () => undefined);
  return last;
}

// ── Connections that wait for the next request ─────────────────────────────

/** Long enough for the messages of one fan-out. Many servers close theirs
    after two seconds, and what is sent into that is lost. */
const KEEP_MS = 1_000;
/** Of all hosts together: anyone can name new ones without end. */
export const KEPT_MAX = 64;

interface Kept {
  origin: string;
  socket: Socket;
  release: () => void;
  drop: () => void;
}
/** The one that waits longest is the first. */
const kept = new Set<Kept>();

/** Some servers say for how many seconds they wait. Two are too close to our
    one: what we send at its end still has to get there. */
function staysOpen(res: IncomingMessage): boolean {
  const seconds = /timeout=(\d+)/i.exec(String(res.headers['keep-alive'] ?? ''))?.[1];
  return seconds === undefined || Number(seconds) > 2;
}

function keepOpen(origin: string, socket: Socket): void {
  const release = (): void => {
    kept.delete(one);
    clearTimeout(timer);
    socket.off('data', drop).off('end', drop).off('close', drop);
  };
  const drop = (): void => {
    release();
    socket.destroy();
  };
  const timer = setTimeout(drop, KEEP_MS);
  const one: Kept = { origin, socket, release, drop };
  // Nothing was asked: what comes now is no answer to the next request.
  socket.on('data', drop).on('end', drop).on('close', drop);
  // Some servers close right after the answer without having said so. That
  // shows in the next round of the event loop.
  setImmediate(() => {
    if (socket.destroyed) return;
    kept.add(one);
    const [oldest] = kept;
    if (kept.size > KEPT_MAX) oldest!.drop();
  });
}

/** The one used last, so that those nobody needs any more run out. */
function takeKept(origin: string): Socket | undefined {
  let latest: Kept | undefined;
  for (const one of kept) if (one.origin === origin && !one.socket.destroyed) latest = one;
  latest?.release();
  return latest?.socket;
}

/** For tests: where the waiting connections lead. */
export function keptConnections(): string[] {
  return [...kept].map((one) => one.origin);
}
