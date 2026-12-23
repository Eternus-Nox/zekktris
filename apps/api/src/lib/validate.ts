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

import type { ValidationTargets } from 'hono';
import { validator } from 'hono/validator';
import type { ZodSchema, output } from 'zod';
import { errors } from '../errors';

/** Nobody nests that deep, and the server in Rust reads no deeper. */
const DEEPEST = 127;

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

export function validate<T extends keyof ValidationTargets, S extends ZodSchema>(target: T, schema: S) {
  return validator(target, (value): Promise<output<S>> => schema.parseAsync(target === 'json' ? mended(value) : value));
}
