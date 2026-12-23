import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { JwtExpired, JwtInvalid, nowSeconds, privateKey, readHs256, signHs256, signWithKey } from '../src/lib/jwt';
import { decodeJwt, makeJwt } from './helpers/jwt';

const secret = new TextEncoder().encode('a secret that is long enough for a test');
const expected = { issuer: 'zekktris', audience: 'zekktris-web' };
const good = () => ({ iss: 'zekktris', aud: 'zekktris-web', sub: '1', iat: nowSeconds(), exp: nowSeconds() + 60 });
const read = (token: string) => readHs256(token, secret, expected);

/** Why a token is refused, or null if it isn't. */
function refusal(token: string): string | null {
  try {
    read(token);
    return null;
  } catch (e) {
    expect(e).toBeInstanceOf(JwtInvalid);
    return (e as Error).message;
  }
}

describe('HS256', () => {
  it('reads what it signs, and what someone else signs the same way', () => {
    const claims = { ...good(), sid: '9', name: 'Zoë 🌷' };
    const token = signHs256(claims, secret);
    expect(read(token)).toEqual(claims);
    expect(token).toBe(makeJwt(claims, secret));
    expect(read(makeJwt({ ...claims, aud: ['other', 'zekktris-web'] }, secret))).toMatchObject({ sid: '9' });
  });

  it('agrees with the example in RFC 7515, appendix A.1', () => {
    const key = Buffer.from(
      'AyM1SysPpbyDfgZld3umj1qzKObwVMkoqQ-EstJQLr_T-1qS0gZH75aKtMN3Yj0iPS4hcgUuTwjAzZr1Z9CAow',
      'base64url',
    );
    const token =
      'eyJ0eXAiOiJKV1QiLA0KICJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJqb2UiLA0KICJleHAiOjEzMDA4MTkzODAsDQogImh0dHA6Ly9leGFtcGxlLmNvbS9pc19yb290Ijp0cnVlfQ.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    // Past the signature and the header: it is for nobody we know.
    expect(() => readHs256(token, key, expected)).toThrow('issuer or audience');
    expect(() => readHs256(token.replace('dBj', 'dBk'), key, expected)).toThrow('signature');
  });

  it('refuses another key, an altered token and every other way to write the signature', () => {
    const token = signHs256(good(), secret);
    expect(refusal(makeJwt(good(), new TextEncoder().encode('another secret')))).toBe('signature');
    const [h, , s] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...good(), sub: '2' })).toString('base64url');
    expect(refusal(`${h}.${forged}.${s}`)).toBe('signature');
    // 32 bytes leave two bits of the last letter unused: four letters decode
    // to the same signature.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = alphabet.indexOf(token.at(-1)!);
    for (const other of [1, 2, 3].map((n) => alphabet[last ^ n]!)) {
      expect(refusal(token.slice(0, -1) + other)).toBe('signature');
    }
    expect(refusal(`${token}=`)).toBe('signature');
    expect(refusal(`${token}.${s}`)).toBe('not three parts');
    for (const t of ['', '.', '..', 'a.b', `${h}.${forged}.`, 'a.b.c']) expect(refusal(t)).not.toBeNull();
  });

  it('never lets the header choose', () => {
    for (const alg of ['none', 'None', 'HS384', 'HS512', 'RS256', 'ES256', '', undefined, null, ['HS256']]) {
      expect(refusal(makeJwt(good(), secret, { alg, typ: 'JWT' }))).toBe('header');
    }
    expect(refusal(makeJwt(good(), secret, { alg: 'HS256', crit: ['b64'], b64: false }))).toBe('header');
    const [, claims] = signHs256(good(), secret).split('.');
    const none = Buffer.from('{"alg":"none"}').toString('base64url');
    expect(refusal(`${none}.${claims}.`)).toBe('not three parts');
    expect(refusal(`${none}.${claims}.AAAA`)).toBe('signature');
  });

  it('is for one issuer and one audience', () => {
    for (const wrong of [{ iss: 'other' }, { iss: undefined }, { aud: 'zekktris-intents' }, { aud: [] }, { aud: undefined }, { aud: { 0: 'zekktris-web' } }]) {
      expect(refusal(makeJwt({ ...good(), ...wrong }, secret))).toBe('issuer or audience');
    }
  });

  it('ends when it says, and has to say when', () => {
    expect(() => read(makeJwt({ ...good(), exp: nowSeconds() }, secret))).toThrow(JwtExpired);
    expect(() => read(makeJwt({ ...good(), exp: nowSeconds() - 1000 }, secret))).toThrow(JwtExpired);
    for (const exp of [undefined, null, '9999999999', true]) {
      expect(refusal(makeJwt({ ...good(), exp }, secret))).toBe('times');
    }
    expect(refusal(makeJwt({ ...good(), nbf: nowSeconds() + 100 }, secret))).toBe('times');
    expect(refusal(makeJwt({ ...good(), nbf: 'now' }, secret))).toBe('times');
    expect(refusal(makeJwt({ ...good(), nbf: nowSeconds() - 1 }, secret))).toBeNull();
    // Somebody else's expired token isn't "expired", it is invalid.
    expect(refusal(makeJwt({ ...good(), iss: 'other', exp: 1 }, secret))).toBe('issuer or audience');
  });

  it('wants an object', () => {
    for (const claims of [[], null, 5, 'x']) expect(refusal(makeJwt(claims, secret))).toBe('not an object');
  });
});

describe('ES256 and RS256', () => {
  const pem = (type: 'ec' | 'rsa' | 'ed25519', options: object) =>
    generateKeyPairSync(type as 'ec', { ...options, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } } as never) as unknown as {
      privateKey: string;
      publicKey: Parameters<typeof verify>[2] & object;
    };

  it('signs in the form the token standard asks for', () => {
    const ec = pem('ec', { namedCurve: 'P-256' });
    const token = signWithKey('ES256', privateKey(ec.privateKey, 'ES256'), { iss: 'TEAM' }, { kid: 'KEY' });
    const [h, c, s] = token.split('.');
    const signature = Buffer.from(s!, 'base64url');
    expect(signature).toHaveLength(64);
    expect(verify('sha256', Buffer.from(`${h}.${c}`), { key: ec.publicKey as never, dsaEncoding: 'ieee-p1363' }, signature)).toBe(true);
    expect(JSON.parse(Buffer.from(h!, 'base64url').toString())).toEqual({ alg: 'ES256', kid: 'KEY' });
    expect(decodeJwt(token)).toEqual({ iss: 'TEAM' });

    const rsa = pem('rsa', { modulusLength: 2048 });
    const [rh, rc, rs] = signWithKey('RS256', privateKey(rsa.privateKey, 'RS256'), { a: 1 }, { typ: 'JWT' }).split('.');
    expect(verify('sha256', Buffer.from(`${rh}.${rc}`), rsa.publicKey as never, Buffer.from(rs!, 'base64url'))).toBe(true);
  });

  it('reads a key whose line breaks did not survive an .env file', () => {
    const lines = pem('ec', { namedCurve: 'P-256' }).privateKey;
    const same = privateKey(lines, 'ES256');
    for (const between of ['\r\n', ' ', '', '\n\n', '\n  ']) {
      const key = privateKey(lines.replaceAll('\n', between), 'ES256');
      expect(key.equals(same), JSON.stringify(between)).toBe(true);
    }
  });

  it('takes no key that does not fit', () => {
    const p256 = pem('ec', { namedCurve: 'P-256' }).privateKey;
    const rsa = pem('rsa', { modulusLength: 2048 }).privateKey;
    expect(() => privateKey(p256, 'RS256')).toThrow('not a key for RS256');
    expect(() => privateKey(rsa, 'ES256')).toThrow('not a key for ES256');
    expect(() => privateKey(pem('ec', { namedCurve: 'P-384' }).privateKey, 'ES256')).toThrow('not a key for ES256');
    expect(() => privateKey(pem('rsa', { modulusLength: 1024 }).privateKey, 'RS256')).toThrow('not a key for RS256');
    expect(() => privateKey(pem('ed25519', {}).privateKey, 'ES256')).toThrow('not a key for ES256');
    expect(() => privateKey('nonsense', 'ES256')).toThrow();
    expect(() => privateKey('', 'ES256')).toThrow();
  });
});
