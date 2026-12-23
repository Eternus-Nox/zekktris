/**
 * Random ids and codes
 * --------------------
 * From the operating system's generator, so none can be guessed from others.
 */
import { randomBytes, randomInt } from 'node:crypto';

/** Letters, digits, - and _: safe in a URL and a header. 21 of them hold 126
    bits, as many as a UUID. */
export function randomId(length = 21): string {
  return randomBytes(Math.ceil((length * 3) / 4))
    .toString('base64url')
    .slice(0, length);
}

/** From an alphabet of our own, each character equally likely. */
export function randomCode(alphabet: string, length: number): string {
  return Array.from({ length }, () => alphabet[randomInt(alphabet.length)]).join('');
}
