/**
 * JSON Web Tokens (RFC 7515 and 7519)
 * -----------------------------------
 * The kinds this server makes: HS256 for its own sign-ins and for LiveKit,
 * ES256 for Apple's push service, RS256 for Google's. And reading its own back.
 *
 * A token is read with one key and one algorithm, both named by the caller.
 * What its header says is compared with that and never followed: a header
 * that picks the algorithm is the classic way past the signature. Left out on
 * purpose: "none", encrypted tokens, keys that a token brings or points to.
 */
import { createHmac, createPrivateKey, sign, timingSafeEqual, type KeyObject } from 'node:crypto';

export type Claims = Record<string, unknown>;

/** Not one of ours, altered, or for something else. */
export class JwtInvalid extends Error {}
/** Ours, and it was good once. */
export class JwtExpired extends Error {}

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
export const nowSeconds = (): number => Math.floor(Date.now() / 1000);

const hmac = (data: string, secret: string | Uint8Array): string =>
  createHmac('sha256', secret).update(data).digest('base64url');

export function signHs256(claims: Claims, secret: string | Uint8Array): string {
  const data = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}`;
  return `${data}.${hmac(data, secret)}`;
}

/** With a key from `privateKey`. `header` holds what goes in besides `alg`. */
export function signWithKey(alg: 'ES256' | 'RS256', key: KeyObject, claims: Claims, header: Claims): string {
  const data = `${encode({ alg, ...header })}.${encode(claims)}`;
  // The two halves of an ES256 signature one after the other (RFC 7518, 3.4),
  // not in the DER form OpenSSL gives by default. RSA has no such choice.
  const signature = sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' });
  return `${data}.${signature.toString('base64url')}`;
}

/** A private key in PEM form (PKCS #8). Throws if it isn't one `alg` can sign with. */
export function privateKey(pem: string, alg: 'ES256' | 'RS256'): KeyObject {
  // OpenSSL insists on the line breaks of a PEM file. A line in .env can't hold
  // any: a key pasted there has spaces in their place, or nothing at all.
  const der = Buffer.from(pem.replace(/-----(BEGIN|END) PRIVATE KEY-----|\s/g, ''), 'base64');
  const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  const { namedCurve, modulusLength = 0 } = key.asymmetricKeyDetails ?? {};
  const fits =
    alg === 'ES256'
      ? key.asymmetricKeyType === 'ec' && namedCurve === 'prime256v1'
      : key.asymmetricKeyType === 'rsa' && modulusLength >= 2048;
  if (!fits) throw new Error(`not a key for ${alg}`);
  return key;
}

function parse(part: string): Claims {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    throw new JwtInvalid('not JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new JwtInvalid('not an object');
  return value as Claims;
}

/**
 * The claims of a token signed with `secret`, made by `issuer` for `audience`,
 * that hasn't expired. A token without an end is refused: we make none.
 */
export function readHs256(
  token: string,
  secret: string | Uint8Array,
  expected: { issuer: string; audience: string },
): Claims {
  const [header, claims, signature, more] = token.split('.');
  if (!header || !claims || !signature || more !== undefined) throw new JwtInvalid('not three parts');
  // The signature first: nothing of a token that isn't ours is looked at. It
  // is compared as text, so there is one way to write it.
  const right = Buffer.from(hmac(`${header}.${claims}`, secret));
  const given = Buffer.from(signature);
  if (given.length !== right.length || !timingSafeEqual(given, right)) throw new JwtInvalid('signature');
  const head = parse(header);
  // `crit` lists extensions a reader has to know. We know none.
  if (head.alg !== 'HS256' || head.crit !== undefined) throw new JwtInvalid('header');
  const c = parse(claims);
  const audience = Array.isArray(c.aud) ? c.aud.includes(expected.audience) : c.aud === expected.audience;
  if (c.iss !== expected.issuer || !audience) throw new JwtInvalid('issuer or audience');
  if (typeof c.exp !== 'number' || (c.nbf !== undefined && !(typeof c.nbf === 'number' && c.nbf <= nowSeconds()))) {
    throw new JwtInvalid('times');
  }
  if (c.exp <= nowSeconds()) throw new JwtExpired('expired');
  return c;
}
