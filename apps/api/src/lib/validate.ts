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

export function validate<T extends keyof ValidationTargets, S extends ZodSchema>(target: T, schema: S) {
  return validator(target, (value): Promise<output<S>> => schema.parseAsync(value));
}
