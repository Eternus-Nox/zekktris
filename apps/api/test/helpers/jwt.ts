/** Making and reading tokens without the code under test. */
import { createHmac } from 'node:crypto';

const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');

export function makeJwt(
  claims: unknown,
  secret: Uint8Array,
  header: Record<string, unknown> = { alg: 'HS256', typ: 'JWT' },
): string {
  const data = `${part(header)}.${part(claims)}`;
  return `${data}.${createHmac('sha256', secret).update(data).digest('base64url')}`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function decodeJwt(token: string): Record<string, any> {
  return JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8'));
}
