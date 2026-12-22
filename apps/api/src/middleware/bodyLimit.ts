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
 * The counter's error reaches the route through whatever read the body, and
 * some readers report it as their own failure (Hono's JSON validator throws a
 * generic "Malformed JSON" error). bodyOverflowed() lets the error handler
 * answer any of those with the 413 instead.
 */

import type { Context, MiddlewareHandler } from 'hono';
import { errors } from '../errors';

/** The 413 for a body over its cap, declared or streamed. */
export const bodyTooLarge = () => errors.payloadTooLarge('Request body too large');

const overflowed = new WeakSet<Context>();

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
      const counter = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          seen += chunk.byteLength;
          if (seen > cap) {
            overflowed.add(c);
            controller.error(bodyTooLarge());
          } else {
            controller.enqueue(chunk);
          }
        },
      });
      c.req.raw = new Request(raw, { body: body.pipeThrough(counter), duplex: 'half' });
    }
    await next();
  };
}

/** Whether this request's body went past its cap while being read. */
export function bodyOverflowed(c: Context): boolean {
  return overflowed.has(c);
}
