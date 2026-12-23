/** Access tokens as the API makes them (auth/tokens.ts), and as it never would. */
import { createHmac } from 'node:crypto';
import { generateRefreshToken } from '../../../src/auth/tokens';
import { nextSnowflake } from '../../../src/snowflake';
import { sql } from './sql';
import { JWT_SECRET } from './settings';

const DIGESTS: Record<string, string> = { HS256: 'sha256', HS384: 'sha384', HS512: 'sha512' };

/** What the API puts into an access token. `more` adds or replaces; undefined
 *  leaves a claim out. */
export function claims(
  userId: bigint,
  sessionId: bigint,
  more: Record<string, unknown> = {},
): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    sid: String(sessionId),
    sub: String(userId),
    iat: now,
    exp: now + 900,
    iss: 'zekktris',
    aud: 'zekktris-web',
    ...more,
  };
}

/** Signs any claims. An `alg` without a digest, such as none, signs nothing. */
export function signToken(
  payload: Record<string, unknown>,
  { alg = 'HS256', secret = JWT_SECRET } = {},
): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const signed = `${part({ alg, typ: 'JWT' })}.${part(payload)}`;
  const digest = DIGESTS[alg];
  const signature = digest ? createHmac(digest, secret).update(signed).digest('base64url') : '';
  return `${signed}.${signature}`;
}

export interface SignIn {
  /** The access token. */
  token: string;
  /** What a browser keeps as the cookie `zekktris_refresh`. */
  refreshToken: string;
  /** The row in `sessions` both were issued for. */
  sessionId: bigint;
}

/** Signs somebody in on one more device. */
export async function signIn(userId: bigint): Promise<SignIn> {
  const sessionId = nextSnowflake();
  const { token: refreshToken, hash } = generateRefreshToken();
  await sql`
    INSERT INTO sessions (id, user_id, refresh_token_hash, expires_at)
    VALUES (${sessionId}, ${userId}, ${hash}, now() + interval '30 days')`;
  return { token: signToken(claims(userId, sessionId)), refreshToken, sessionId };
}
