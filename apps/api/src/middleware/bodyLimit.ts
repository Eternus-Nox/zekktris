/**
 * Request body limit
 * ------------------
 * Caps the bytes one request body may carry, without holding on to them.
 *
 * Hono's bodyLimit, used before this, read any body that came without a
 * Content-Length (chunked, or HTTP/2 that Caddy forwards chunked) into memory
 * in full before the request reached routing or auth. Anyone could pin the
 * upload ceiling, about 1 GB by default, per connection for as long as the
 * request timeout allows.
 *
 * Here a declared Content-Length over the cap is refused before anything is
 * read. Every other body is handed on through a counter that fails the read as
 * soon as the bytes go past the cap. Nothing is buffered here: the route reads
 * the body as it always did (after its auth and permission checks), and a
 * request whose body is never read costs a chunk or two, not the whole upload.
 *
 * Files can be on their way for minutes, and whoever sends them may be banned
 * or signed out meanwhile. Once such a body is there in full, that is asked
 * again; what a route has asked before it, it asks again itself (tookItsTime).
 *
 * The error of either reaches the route through whatever read the body, and
 * some readers report it as their own failure (Hono's JSON validator throws a
 * generic "Malformed JSON" error). whyRefused() lets the error handler answer
 * any of those with the right one instead.
 */

import type { Context, MiddlewareHandler } from 'hono';
import { assertStillSignedIn } from '../auth/middleware';
import { errors } from '../errors';

/** The 413 for a body over its cap, declared or streamed. */
const bodyTooLarge = () => errors.payloadTooLarge('Request body too large');

const refused = new WeakMap<Context, Error>();
const began = new WeakMap<Context, number>();
/** Most requests are here in full before that. */
const A_MOMENT_MS = 1000;

/** Limit each request body to `capFor(c)` bytes. */
export function limitBody(capFor: (c: Context) => number): MiddlewareHandler {
  return async (c, next) => {
    const raw = c.req.raw;
    const body = raw.body;
    if (body) {
      const cap = capFor(c);
      // Node's HTTP parser holds a body to its declared length, so a size over
      // the cap can be refused before a byte is read.
      if (Number(raw.headers.get('content-length')) > cap) throw bodyTooLarge();
      // Counted even when the length was declared, so the cap holds whatever
      // the header said.
      let seen = 0;
      began.set(c, Date.now());
      const counter = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          seen += chunk.byteLength;
          if (seen > cap) {
            refuse(c, bodyTooLarge());
          } else {
            controller.enqueue(chunk);
          }
        },
        async flush() {
          if (c.get('userId') !== undefined && tookItsTime(c)) await assertStillSignedIn(c).catch((why: Error) => refuse(c, why));
        },
      });
      c.req.raw = new Request(raw, { body: body.pipeThrough(counter), duplex: 'half' });
    }
    await next();
  };
}

/** Thrown out of the counter, it ends the body. */
function refuse(c: Context, why: Error): never {
  refused.set(c, why);
  throw why;
}

/** Why this request's body was refused while it was read, if it was. */
export function whyRefused(c: Context): Error | undefined {
  return refused.get(c);
}

/** Whether what was asked about somebody before the body was read has to be
 *  asked again. */
export function tookItsTime(c: Context): boolean {
  return Date.now() - (began.get(c) ?? Infinity) > A_MOMENT_MS;
}
