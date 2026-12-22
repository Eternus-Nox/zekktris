/**
 * Arrays whose length cap holds before any item is parsed
 * -------------------------------------------------------
 * z.array(item).max(n) still runs `item` over every element of an over-long
 * array before it fails, and records an issue for each bad one. A JSON body
 * near the size cap holds close to a million short ids: most of a second of
 * event-loop time, and as many issue objects, for one request. This checks the
 * length first and parses the items only when it is within the cap.
 */

import { z } from 'zod';

export function boundedArray<T extends z.ZodTypeAny>(array: z.ZodArray<T>, max: number) {
  return z
    .unknown()
    .superRefine((value, ctx) => {
      if (Array.isArray(value) && value.length > max) {
        ctx.addIssue({
          code: z.ZodIssueCode.too_big,
          type: 'array',
          maximum: max,
          inclusive: true,
          message: `Array must contain at most ${max} element(s)`,
        });
      }
    })
    .pipe(array.max(max));
}
