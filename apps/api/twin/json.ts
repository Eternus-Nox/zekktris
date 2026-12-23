/** JSON as it was written, not as JavaScript would like it. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/**
 * A number that JavaScript could get wrong comes back as text: ids of the
 * database, which are too large for it (all of them, not only those it would
 * write differently), and `1.0`, which not every app takes for a whole number.
 */
export function parse(text: string): Json {
  // TypeScript doesn't know of the third argument yet.
  const asWritten = (_key: string, value: Json, context?: { source?: string }): Json => {
    const source = context?.source;
    if (typeof value !== 'number' || source === undefined) return value;
    return String(value) === source && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? value : source;
  };
  return JSON.parse(text, asWritten) as Json;
}
