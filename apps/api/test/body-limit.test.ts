/**
 * The request body limit counts bytes as the route reads them and never
 * buffers them.
 *
 * Hono's bodyLimit, used before, read any body without a Content-Length
 * (chunked, or HTTP/2 that Caddy forwards chunked) into memory in full before
 * routing and auth, and any path with a multipart Content-Type got the ~1 GB
 * upload ceiling. A few unauthenticated connections streaming slowly could
 * pin gigabytes. Now: a declared length over the cap is refused up front, an
 * over-cap stream fails at the cap whatever reads it, a body nobody reads is
 * never pulled, and only the upload routes get the upload ceiling.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Agent, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';

// Upload ceiling = 10 MB × 1 file + 4 MB framing = 14 MB, above the 8 MB one
// for everything else, so the two can be told apart with small bodies. Set
// before src/env is imported, which reads them once.
vi.hoisted(() => {
  process.env.MAX_UPLOAD_SIZE_MB = '10';
  process.env.MAX_FILES_PER_MESSAGE = '1';
});

import { Hono } from 'hono';
import { serve, type ServerType } from '@hono/node-server';
import { z } from 'zod';
import { createApp, UPLOAD_ROUTES } from '../src/server';
import { errorHandler } from '../src/middleware';
import { limitBody, whyRefused } from '../src/middleware/bodyLimit';
import { multipartCompat, parseFormBody } from '../src/middleware/multipartCompat';
import { bodyOrNone, validate } from '../src/lib/validate';

const MB = 1024 * 1024;
const CHUNK = 64 * 1024;

/** A request body of `total` bytes (spaces: valid JSON whitespace) that
 *  records how much of it was pulled. */
function trackedBody(total: number) {
  const stats = { pulled: 0 };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (stats.pulled >= total) {
        controller.close();
        return;
      }
      const n = Math.min(CHUNK, total - stats.pulled);
      stats.pulled += n;
      controller.enqueue(new Uint8Array(n).fill(0x20));
    },
  });
  return { stream, stats };
}

/** The limit as server.ts wires it, on a bare app: a 1 MB cap, the multipart
 *  shim, and the error handler that answers an overflow as a 413. */
function limitedApp() {
  const calls = { handler: 0 };
  const app = new Hono();
  app.use('*', limitBody(() => 1 * MB));
  app.use('*', multipartCompat);
  app.post('/json', validate('json', z.object({ a: z.number() })), (c) => {
    calls.handler++;
    return c.json(c.req.valid('json'));
  });
  app.post('/json-or-none', async (c) => {
    calls.handler++;
    return c.json(await bodyOrNone(c, z.object({ a: z.number().optional() })));
  });
  app.post('/text', async (c) => {
    calls.handler++;
    return c.text(String((await c.req.text()).length));
  });
  app.post('/form', async (c) => {
    calls.handler++;
    const form = await parseFormBody(c);
    const file = form.file as File;
    return c.json({ name: form.name, bytes: Buffer.from(await file.arrayBuffer()).toString('base64') });
  });
  app.post('/ignore', (c) => {
    calls.handler++;
    return c.json({ ok: true });
  });
  app.onError((err, c) => errorHandler(whyRefused(c) ?? err, c));
  return { app, calls };
}

function post(app: Hono, path: string, body: RequestInit['body'], headers: Record<string, string> = {}) {
  return app.request(path, { method: 'POST', headers, body, duplex: 'half' } as RequestInit);
}

describe('limitBody', () => {
  it('passes bodies under the cap through intact: JSON, text, multipart', async () => {
    const { app } = limitedApp();

    const json = await post(app, '/json', JSON.stringify({ a: 1 }), { 'content-type': 'application/json' });
    expect(json.status).toBe(200);
    expect(await json.json()).toEqual({ a: 1 });

    const text = await post(app, '/text', 'x'.repeat(MB)); // exactly the cap
    expect(await text.text()).toBe(String(MB));

    const file = new Uint8Array(300 * 1024).map((_, i) => i % 251);
    const fd = new FormData();
    fd.append('name', 'pic');
    fd.append('file', new File([file], 'pic.bin'));
    const form = await post(app, '/form', fd);
    expect(form.status).toBe(200);
    expect(await form.json()).toEqual({ name: 'pic', bytes: Buffer.from(file).toString('base64') });
  });

  it('fails an over-cap stream at the cap with a 413, whatever reads it, without reading on', async () => {
    for (const [path, headers] of [
      ['/json', { 'content-type': 'application/json' }], // Hono's validator reports it as malformed JSON
      ['/json-or-none', {}], // what can't be read counts as an empty one
      ['/text', {}],
      ['/form', { 'content-type': 'multipart/form-data; boundary=abc' }],
    ] as const) {
      const { app } = limitedApp();
      const { stream, stats } = trackedBody(16 * MB);

      const res = await post(app, path, stream, headers);

      expect(res.status).toBe(413);
      expect(((await res.json()) as any).error).toEqual({
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Request body too large',
      });
      // The cap plus what was already in flight, not the 16 MB.
      expect(stats.pulled).toBeLessThanOrEqual(1 * MB + 3 * CHUNK);
    }
  });

  it('refuses a declared Content-Length over the cap before the route runs', async () => {
    const { app, calls } = limitedApp();
    const { stream, stats } = trackedBody(16 * MB);

    const res = await post(app, '/text', stream, { 'content-length': String(16 * MB) });

    expect(res.status).toBe(413);
    expect(calls.handler).toBe(0);
    expect(stats.pulled).toBeLessThanOrEqual(CHUNK); // the stream's own first fill
  });

  it('counts the bytes even when the declared length is smaller', async () => {
    const { app } = limitedApp();
    const { stream } = trackedBody(4 * MB);
    const res = await post(app, '/text', stream, { 'content-length': '10' });
    expect(res.status).toBe(413);
  });

  it('never pulls a body the route does not read', async () => {
    const { app, calls } = limitedApp();
    const { stream, stats } = trackedBody(64 * MB);

    const res = await post(app, '/ignore', stream);

    expect(res.status).toBe(200);
    expect(calls.handler).toBe(1);
    expect(stats.pulled).toBeLessThanOrEqual(3 * CHUNK);
  });
});

// ── Over a real socket, through @hono/node-server ──────────────────────────
// The way production reaches the api: Caddy forwards a body that came without
// a Content-Length (HTTP/1.1 chunked, or HTTP/2 or HTTP/3 without one)
// chunked, on one of its pooled keep-alive connections.

let stack: { server: ServerType; port: number };
let bare: { server: ServerType; port: number };

async function listen(fetch: (req: Request) => Response | Promise<Response>) {
  const server = serve({ fetch, hostname: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  return { server, port: (server.address() as AddressInfo).port };
}

beforeAll(async () => {
  stack = await listen(createApp().fetch);
  bare = await listen(limitedApp().app.fetch);
});

afterAll(async () => {
  for (const { server } of [stack, bare]) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

type Sent = { status?: number; body: string; headers: IncomingHttpHeaders; error?: string };

/**
 * POST to a test server. The body (the bytes given, or that many spaces) goes
 * out chunked unless a content-length is given; then only the headers are sent,
 * which is enough for a refusal by declared length. Writing stops once the
 * answer starts, as a real client's would.
 *
 * On a keep-alive connection, as Caddy sends it. Given `Connection: close`,
 * Node shuts the socket as soon as it has answered, while the upload is still
 * arriving, and the client sees EPIPE or a reset instead of the answer.
 */
function send(
  port: number,
  path: string,
  headers: Record<string, string>,
  body: Buffer | number = 0,
): Promise<Sent> {
  const data = typeof body === 'number' ? null : body;
  const total = data ? data.length : (body as number);
  const agent = new Agent({ keepAlive: true });
  return new Promise<Sent>((resolve) => {
    let answered = false;
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', headers, agent }, (res) => {
      answered = true;
      let text = '';
      const done = () => {
        resolve({ status: res.statusCode, body: text, headers: res.headers });
        req.destroy(); // the answer is all the test needs; drop the rest of the upload
      };
      res.setEncoding('utf8');
      res.on('data', (d: string) => (text += d));
      res.on('end', done);
      res.on('error', done);
    });
    req.on('error', (e: NodeJS.ErrnoException) => {
      // Dropping the upload after the answer can error; only an error before
      // any answer is a failure.
      if (!answered) resolve({ body: '', headers: {}, error: e.code ?? e.message });
    });
    if (headers['content-length'] !== undefined) {
      req.flushHeaders();
      return;
    }
    let written = 0;
    const pump = () => {
      while (!answered && written < total) {
        const n = Math.min(CHUNK, total - written);
        const chunk = data ? data.subarray(written, written + n) : Buffer.alloc(n, 0x20);
        written += n;
        if (!req.write(chunk)) {
          req.once('drain', pump);
          return;
        }
      }
      if (!answered) req.end();
    };
    pump();
  }).finally(() => agent.destroy());
}

/** A multipart/form-data body with the given fields, files as octet-stream. */
function multipartBody(boundary: string, parts: { name: string; filename?: string; data: Buffer }[]): Buffer {
  const pieces: Buffer[] = [];
  for (const p of parts) {
    const head =
      `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"` +
      (p.filename ? `; filename="${p.filename}"\r\nContent-Type: application/octet-stream` : '') +
      '\r\n\r\n';
    pieces.push(Buffer.from(head), p.data, Buffer.from('\r\n'));
  }
  pieces.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(pieces);
}

describe('limitBody over a real connection', () => {
  const boundary = 'zk-test-boundary-7f3a';
  const multipart = { 'content-type': `multipart/form-data; boundary=${boundary}`, 'transfer-encoding': 'chunked' };

  it('chunked uploads and JSON under the cap arrive intact', async () => {
    const file = Buffer.from(new Uint8Array(700 * 1024).map((_, i) => (i * 7) % 256));
    const form = await send(
      bare.port,
      '/form',
      multipart,
      multipartBody(boundary, [
        { name: 'name', data: Buffer.from('pic') },
        { name: 'file', filename: 'pic.bin', data: file },
      ]),
    );
    expect(form.error).toBeUndefined();
    expect(form.status).toBe(200);
    expect(JSON.parse(form.body)).toEqual({ name: 'pic', bytes: file.toString('base64') });

    // JSON padded with whitespace to just under the 1 MB cap.
    const json = Buffer.from(JSON.stringify({ a: 7 }).padEnd(MB - 1, ' '));
    const r = await send(bare.port, '/json', { 'content-type': 'application/json', 'transfer-encoding': 'chunked' }, json);
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ a: 7 });
  });

  it('a chunked upload over the cap is a 413 from the form reader', async () => {
    const r = await send(
      bare.port,
      '/form',
      multipart,
      multipartBody(boundary, [{ name: 'file', filename: 'big.bin', data: Buffer.alloc(2 * MB, 1) }]),
    );
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(413);
    expect(JSON.parse(r.body).error.code).toBe('PAYLOAD_TOO_LARGE');
  });
});

describe('createApp() body limits over a real connection', () => {
  it('a chunked JSON body over 8 MB is a 413, not a parse error or a 500', async () => {
    const r = await send(
      stack.port,
      '/api/v1/auth/login',
      { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
      9 * MB,
    );
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(413);
    expect(JSON.parse(r.body).error.message).toBe('Request body too large');
    expect(r.headers['cache-control']).toBe('no-store');
  });

  it('a chunked body to a route that never reads it is answered without reading it', async () => {
    // Over every ceiling, multipart and all. The old limit read it to the end
    // (and answered 413) before the router ever saw the request.
    const r = await send(
      stack.port,
      '/api/v1/no-such-route',
      { 'content-type': 'multipart/form-data; boundary=a', 'transfer-encoding': 'chunked' },
      16 * MB,
    );
    expect(r.error).toBeUndefined();
    expect(r.status).toBe(404);
  });

  it('only the upload routes get the upload ceiling', async () => {
    const multipart = 'multipart/form-data; boundary=abc';
    // 9 MB: over the 8 MB ceiling, under the 14 MB upload one.
    const nine = String(9 * MB);
    const headersOnly = (path: string, headers: Record<string, string>) => send(stack.port, path, headers);

    // Not an upload route: the multipart Content-Type no longer buys 14 MB.
    const login = await headersOnly('/api/v1/auth/login', { 'content-type': multipart, 'content-length': nine });
    expect(login.status).toBe(413);

    // An upload route: let through to auth, which refuses it.
    const avatar = await headersOnly('/api/v1/users/@me/avatar', { 'content-type': multipart, 'content-length': nine });
    expect(avatar.status).toBe(401);

    // The same route as JSON is held to 8 MB.
    const asJson = await headersOnly('/api/v1/users/@me/avatar', { 'content-type': 'application/json', 'content-length': nine });
    expect(asJson.status).toBe(413);

    // All servers in one file may be larger than anything else, and is let
    // through to auth, too.
    const backup = (size: number) => headersOnly('/api/v1/admin/backup/restore', { 'content-type': 'application/json', 'content-length': String(size) });
    expect((await backup(100 * MB)).status).toBe(401);
    expect((await backup(100 * MB + 1)).status).toBe(413);

    // And past the upload ceiling it is refused too.
    const huge = await headersOnly('/api/v1/users/@me/avatar', { 'content-type': multipart, 'content-length': String(15 * MB) });
    expect(huge.status).toBe(413);
  });
});

describe('UPLOAD_ROUTES', () => {
  it('lists every route that reads a multipart upload, and nothing else', () => {
    // A route takes an upload through parseFormBody (multipartCompat.ts). One
    // missing from the list would refuse its uploads past 8 MB.
    const readers = createApp().routes.filter(
      (r) => r.method === 'POST' && r.handler.toString().includes('parseFormBody'),
    );
    expect(readers.length).toBeGreaterThanOrEqual(10);
    const concrete = (path: string) => path.replace(/:[^/]+/g, '123');
    for (const r of readers) {
      expect(UPLOAD_ROUTES.some((route) => route.test(concrete(r.path))), r.path).toBe(true);
    }
    for (const route of UPLOAD_ROUTES) {
      expect(readers.some((r) => route.test(concrete(r.path))), String(route)).toBe(true);
    }
  });
});
