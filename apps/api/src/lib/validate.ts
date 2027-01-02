/**
 * validate
 * --------
 * Checks one part of a request with a zod schema and gives the route what the
 * schema made of it:
 *
 *   router.post('/x', validate('json', bodySchema), async (c) => {
 *     const body = c.req.valid('json');
 *     ...
 *   });
 *
 * A refusal is thrown, so that it goes through `app.onError` (middleware) and
 * reaches clients in the same `{ error: { code, message, details } }` form as
 * every other error.
 */

import type { Context, Next, ValidationTargets } from 'hono';
import { validator } from 'hono/validator';
import type { ZodSchema, output } from 'zod';
import { errors } from '../errors';
import { whyRefused } from '../middleware/bodyLimit';

/** Nobody nests that deep, and the server in Rust reads no deeper. */
const DEEPEST = 127;

/** The largest file that a server can be made from has less than half of it. */
const MOST_VALUES = 300_000;

/** Each takes many times its length once it is read: a request full of empty
 *  lists would take hundreds of megabytes. */
function hasTooManyValues(text: string): boolean {
  if (text.length < MOST_VALUES) return false;
  let values = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i); // "," "[" "{"
    if ((unit === 0x2c || unit === 0x5b || unit === 0x7b) && ++values > MOST_VALUES) return true;
  }
  return false;
}

/** `JSON.parse` for what somebody sent. */
export function parseJson(text: string): unknown {
  if (hasTooManyValues(text)) throw new SyntaxError('Too many values');
  return JSON.parse(text);
}

/**
 * An app that cuts a text at a certain length can leave half an emoji at its
 * end. Postgres turns that into U+FFFD in a text and refuses it in JSON, so it
 * is turned into the same here, wherever it goes.
 */
export function mended(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.toWellFormed();
  if (typeof value !== 'object' || value === null) return value;
  if (depth === DEEPEST) throw errors.badRequest('Malformed JSON in request body');
  if (Array.isArray(value)) return value.map((item) => mended(item, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key.toWellFormed(), mended(item, depth + 1)]));
}

/** For a route to which older apps send none: whatever isn't an object counts as
 *  an empty one. */
export async function bodyOrNone<S extends ZodSchema>(c: Context, schema: S): Promise<output<S>> {
  const sent = await c.req.text().then((text) => mended(parseJson(text))).catch(() => null);
  const why = whyRefused(c);
  if (why) throw why;
  return schema.parse(sent !== null && typeof sent === 'object' && !Array.isArray(sent) ? sent : {});
}

export function validate<T extends keyof ValidationTargets, S extends ZodSchema>(target: T, schema: S) {
  const check = validator(target, (value): Promise<output<S>> => schema.parseAsync(target === 'json' ? mended(value) : value));
  if (target !== 'json') return check;
  const small = async (c: Context, next: Next) => {
    if (/^\s*application\/([\w.-]+\+)?json\b/i.test(c.req.header('content-type') ?? '')) {
      // Hono keeps it for the check. What can't be read is refused there.
      const text = await c.req.text().catch(() => '');
      if (hasTooManyValues(text)) throw errors.badRequest('Malformed JSON in request body');
    }
    return check(c, next);
  };
  return small as typeof check;
}
