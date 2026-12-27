/**
 * Passkeys: lib/cbor, lib/cose, lib/webauthn and the routes that use them.
 *
 * The known answers come from the standards, and from Chrome with its virtual
 * devices: what it sent, and the row that was stored for it when a package did
 * this work. Everything else is made by the device in software below, which
 * writes its own CBOR.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { eq } from 'drizzle-orm';

vi.hoisted(() => {
  process.env.PUBLIC_URL = 'https://chat.example';
  // The challenges and the limits per address in memory.
  process.env.REDIS_URL = '';
});

import { decodeCbor, readCbor, type Cbor } from '../src/lib/cbor';
import { readCoseKey, verifySignature } from '../src/lib/cose';
import {
  authenticationOptions,
  registrationOptions,
  verifyAuthentication,
  verifyRegistration,
} from '../src/lib/webauthn';
import { createApp } from '../src/server';
import { db, schema } from '../src/db';
import { nextSnowflake } from '../src/snowflake';
import { hashPassword } from '../src/auth/passwords';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { encryptField } from '../src/lib/fieldCrypto';
import { generateSecret, totpCode } from '../src/services/twoFactor';
import { probeDb, closeDb } from './db-available';
import { meanwhile } from './helpers/meanwhile';

const hex = (text: string): Buffer => Buffer.from(text, 'hex');
const b64 = (bytes: Buffer | string): string => Buffer.from(bytes).toString('base64url');
const unb64 = (text: string): Buffer => Buffer.from(text, 'base64url');
const sha256 = (data: Buffer | string): Buffer => createHash('sha256').update(data).digest();

/** What became of it: 'taken', or the error's text. */
function outcome(attempt: () => unknown): string {
  try {
    attempt();
    return 'taken';
  } catch (err) {
    return (err as Error).message;
  }
}
const expectOf = (attempt: () => unknown, label?: string) => expect(outcome(attempt), label);

/** The module as it is on a server with another address. */
async function onSite(publicUrl: string): Promise<typeof import('../src/lib/webauthn')> {
  const before = process.env.PUBLIC_URL;
  process.env.PUBLIC_URL = publicUrl;
  vi.resetModules();
  const lib = await import('../src/lib/webauthn');
  process.env.PUBLIC_URL = before;
  return lib;
}

/** Random numbers, the same ones for the same seed. */
function numbers(seed: number) {
  let a = seed;
  const below = (n: number): number => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 2 ** 32) * n);
  };
  const bytes = (n: number): Buffer => Buffer.from(Array.from({ length: n }, () => below(256)));
  return { below, bytes };
}

// ── A device in software ────────────────────────────────────────────────────

type Label = number | string;
type Labels = Map<Label, Cbor>;
const map = (...entries: Array<[Label, Cbor]>): Labels => new Map(entries);

function toCbor(item: Cbor): Buffer {
  const head = (major: number, n: number): Buffer => {
    const first = major << 5;
    if (n < 24) return Buffer.from([first | n]);
    if (n < 2 ** 8) return Buffer.from([first | 24, n]);
    if (n < 2 ** 16) return Buffer.from([first | 25, n >> 8, n & 255]);
    const long = Buffer.alloc(9);
    long.writeBigUInt64BE(BigInt(n), 1);
    if (n < 2 ** 32) return Buffer.concat([Buffer.from([first | 26]), long.subarray(5)]);
    long[0] = first | 27;
    return long;
  };
  if (typeof item === 'number') return item < 0 ? head(1, -1 - item) : head(0, item);
  if (typeof item === 'boolean') return Buffer.from([item ? 0xf5 : 0xf4]);
  if (Buffer.isBuffer(item)) return Buffer.concat([head(2, item.length), item]);
  if (typeof item === 'string') {
    return Buffer.concat([head(3, Buffer.byteLength(item)), Buffer.from(item)]);
  }
  if (Array.isArray(item)) return Buffer.concat([head(4, item.length), ...item.map(toCbor)]);
  const members = [...item].flatMap(([key, value]) => [toCbor(key), toCbor(value)]);
  return Buffer.concat([head(5, item.size), ...members]);
}

const [UP, UV, BE, BS, AT, ED] = [0x01, 0x04, 0x08, 0x10, 0x40, 0x80] as const;

type Alg = -7 | -8 | -257;
function newKeys(alg: Alg): { publicKey: KeyObject; privateKey: KeyObject } {
  if (alg === -7) return generateKeyPairSync('ec', { namedCurve: 'P-256' });
  if (alg === -8) return generateKeyPairSync('ed25519');
  return generateKeyPairSync('rsa', { modulusLength: 2048 });
}

function coseMap(alg: number, publicKey: KeyObject): Labels {
  const { x, y, n, e } = publicKey.export({ format: 'jwk' });
  if (n && e) return map([1, 3], [3, alg], [-1, unb64(n)], [-2, unb64(e)]);
  if (y) return map([1, 2], [3, alg], [-1, 1], [-2, unb64(x!)], [-3, unb64(y)]);
  return map([1, 1], [3, alg], [-1, 6], [-2, unb64(x!)]);
}

const CHALLENGE = b64(Buffer.alloc(32, 0xc5));
const USER = 1234567890123456789n;

/** What a message says other than the right thing. */
interface Said {
  challenge?: string;
  /** Members of the client data to add, or to put in place of the usual ones. */
  client?: Record<string, unknown>;
  /** The client data as a whole. */
  clientData?: Buffer;
  rpId?: string;
  flags?: number;
  counter?: number;
  /** What follows the counter for a new passkey. */
  passkey?: Buffer;
  extensions?: Buffer;
  /** The authenticator data as a whole. */
  authData?: Buffer;
  fmt?: Cbor;
  statement?: Cbor;
  /** Whose key signs it. */
  by?: Device;
}

class Device {
  readonly keys: ReturnType<typeof newKeys>;
  constructor(
    readonly alg: Alg,
    readonly id: Buffer = randomBytes(32),
  ) {
    this.keys = newKeys(alg);
  }
  get key(): Buffer {
    return toCbor(coseMap(this.alg, this.keys.publicKey));
  }
  sign(data: Buffer): Buffer {
    return sign(this.alg === -8 ? null : 'sha256', data, this.keys.privateKey);
  }
  /** Model of the device, length of the ID, ID and key. */
  passkey(other: { id?: Buffer; length?: number; key?: Buffer } = {}): Buffer {
    const { id = this.id, key = this.key } = other;
    const { length = id.length } = other;
    const model = Buffer.alloc(16, 0xaa);
    return Buffer.concat([model, Buffer.from([length >> 8, length & 255]), id, key]);
  }
  private say(type: string, said: Said, passkey: Buffer) {
    const client = {
      type,
      challenge: said.challenge ?? CHALLENGE,
      origin: 'https://chat.example',
      crossOrigin: false,
      ...said.client,
    };
    const clientData = said.clientData ?? Buffer.from(JSON.stringify(client));
    const usual = UP | UV | (passkey.length > 0 ? AT : 0) | (said.extensions ? ED : 0);
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(said.counter ?? 0);
    const authData =
      said.authData ??
      Buffer.concat([
        sha256(said.rpId ?? 'chat.example'),
        Buffer.from([said.flags ?? usual]),
        counter,
        passkey,
        said.extensions ?? Buffer.alloc(0),
      ]);
    const signature = (said.by ?? this).sign(Buffer.concat([authData, sha256(clientData)]));
    return { clientData, authData, signature };
  }
  private message(response: Record<string, unknown>) {
    const id = b64(this.id);
    return { id, rawId: id, type: 'public-key', response, clientExtensionResults: {} };
  }
  /** RegistrationResponseJSON. With `self` it signs the message with the new key. */
  create(said: Said = {}, self = false) {
    const passkey = said.passkey ?? this.passkey();
    const { clientData, authData, signature } = this.say('webauthn.create', said, passkey);
    const statement = self ? map(['alg', this.alg], ['sig', signature]) : map();
    const attestation = map(
      ['fmt', said.fmt ?? (self ? 'packed' : 'none')],
      ['attStmt', said.statement ?? statement],
      ['authData', authData],
    );
    return this.message({
      clientDataJSON: b64(clientData),
      attestationObject: b64(toCbor(attestation)),
      transports: ['internal', 'hybrid'],
    });
  }
  /** AuthenticationResponseJSON. */
  get(said: Said = {}) {
    const { clientData, authData, signature } = this.say('webauthn.get', said, Buffer.alloc(0));
    return this.message({
      clientDataJSON: b64(clientData),
      authenticatorData: b64(authData),
      signature: b64(signature),
      userHandle: b64(USER.toString()),
    });
  }
  /** Its row in the table. */
  stored(counter = 0) {
    return { userId: USER, credentialId: b64(this.id), publicKey: b64(this.key), counter };
  }
}

const es256 = new Device(-7);
const eddsa = new Device(-8);
const rs256 = new Device(-257);
const DEVICES = [es256, eddsa, rs256];

// ── CBOR ────────────────────────────────────────────────────────────────────

describe('CBOR', () => {
  // RFC 8949, appendix A, as far as passkeys go.
  // prettier-ignore
  const examples: Array<[string, Cbor]> = [
    ['00', 0], ['0a', 10], ['17', 23], ['1818', 24], ['1864', 100], ['1903e8', 1000],
    ['1a000f4240', 1000000], ['1b000000e8d4a51000', 1000000000000],
    ['20', -1], ['29', -10], ['3863', -100], ['3903e7', -1000],
    ['f4', false], ['f5', true],
    ['40', hex('')], ['4401020304', hex('01020304')],
    ['60', ''], ['6449455446', 'IETF'], ['62225c', '"\\'], ['63e6b0b4', '水'], ['64f0908591', '\u{10151}'],
    ['80', []], ['8301820203820405', [1, [2, 3], [4, 5]]],
    ['98190102030405060708090a0b0c0d0e0f101112131415161718181819', Array.from({ length: 25 }, (_, i) => i + 1)],
    ['a0', map()], ['a201020304', map([1, 2], [3, 4])], ['a26161016162820203', map(['a', 1], ['b', [2, 3]])],
    ['826161a161626163', ['a', map(['b', 'c'])]],
    // The largest number that JavaScript holds exactly.
    ['1b001fffffffffffff', Number.MAX_SAFE_INTEGER],
    // 1 and "1" are two keys.
    ['a20102613103', map([1, 2], ['1', 3])],
    // A byte order mark is part of the text.
    ['64efbbbf61', '\ufeffa'],
  ];

  it('reads the examples of RFC 8949', () => {
    for (const [bytes, value] of examples) {
      expect(decodeCbor(hex(bytes)), bytes).toEqual(value);
      expect(toCbor(value), bytes).toEqual(hex(bytes));
      // From the middle of something longer, and where that goes on.
      const inside = readCbor(hex(`ffff${bytes}ffff`), 2);
      expect(inside, bytes).toEqual({ value, end: 2 + bytes.length / 2 });
    }
  });

  it('refuses the rest, each for its reason', () => {
    // prettier-ignore
    const wrong: Record<string, string> = {
      // Null, undefined, floating point, other simple values and tags.
      'f6 f7 f90000 f93c00 fa47c35000 fb3ff199999999999a e0 f0 f8ff c11a514b67b0 c249010000000000000000 d818456449455446':
        'CBOR: kind of item no passkey has',
      // Above 2^53 - 1, as a number or as a length.
      '1b0020000000000000 1bffffffffffffffff 3bffffffffffffffff 5b7fffffffffffffff':
        'CBOR: number too large',
      // The length to be found out on the way, or one that means nothing.
      '5f42010243030405ff 7f657374726561646d696e67ff 9fff 9f018202039f0405ffff bf61610161629f0203ffff 1c 1d 1e 3f 5c 7d 9e bc':
        'CBOR: no length',
      '1800 1817 190018 1900ff 1a0000ffff 1b00000000ffffffff 3817 5800 580100 780161 980101 b8010203':
        'CBOR: longer than needed',
      // Most of these are in RFC 8949, appendix F.
      '18 19 1a 1b 1901 1a0102 1b01020304050607 38 58 78 98 9a01ff00 b8 41 61 4401 5affffffff00 7affffffff00 81 818181 8200 a1 a20102 a100':
        'CBOR: cut short',
      'a201020103 a2616101616102 a3010203040102': 'CBOR: key twice',
      // Bytes, true, an array and a map as keys.
      'a1410102 a1f501 a18001 a1a001': 'CBOR: odd key',
      '818181818100 8181818180 a101a101a101a101a10102 81a101818180': 'CBOR: too deep',
      // More than a hundred.
      '9865 b865 9affffffff bb001fffffffffffff': 'CBOR: too many items',
    };
    for (const [list, reason] of Object.entries(wrong)) {
      for (const bytes of list.split(' ')) {
        expectOf(() => readCbor(hex(bytes)), bytes).toBe(reason);
      }
    }
    // Four levels are allowed, and a hundred items.
    expectOf(() => decodeCbor(hex('8181818100'))).toBe('taken');
    expectOf(() => decodeCbor(hex('a101a101a101a10102'))).toBe('taken');
    expectOf(() => decodeCbor(hex(`9864${'00'.repeat(100)}`))).toBe('taken');

    expectOf(() => decodeCbor(hex(''))).toBe('CBOR: cut short');
    expectOf(() => decodeCbor(hex('0000'))).toBe('CBOR: bytes after the end');
    // Text that isn't UTF-8.
    for (const bytes of ['61ff', '62c328', '63eda080', 'a162c32801']) {
      expectOf(() => decodeCbor(hex(bytes)), bytes).toMatch(/not valid/);
    }
  });

  it('takes only what a strict writer would have written, of any bytes', () => {
    const r = numbers(1);
    let taken = 0;
    for (let i = 0; i < 100_000; i++) {
      const bytes = r.bytes(1 + r.below(40));
      let read: ReturnType<typeof readCbor>;
      try {
        read = readCbor(bytes);
      } catch (err) {
        if (/^CBOR: |not valid/.test((err as Error).message)) continue;
        throw err;
      }
      taken++;
      if (!toCbor(read.value).equals(bytes.subarray(0, read.end))) {
        expect.fail(bytes.toString('hex'));
      }
    }
    expect(taken).toBeGreaterThan(10_000);
  });
});

// ── Keys ────────────────────────────────────────────────────────────────────

describe('public keys', () => {
  it('check the signatures of the standards', () => {
    const claims =
      'eyJpc3MiOiJqb2UiLA0KICJleHAiOjEzMDA4MTkzODAsDQogImh0dHA6Ly9leGFtcGxlLmNvbS9pc19yb290Ijp0cnVlfQ';
    // prettier-ignore
    const known: Array<[Labels, Buffer, Buffer]> = [
      // RFC 7515, appendix A.2.
      [
        map([1, 3], [3, -257], [-1, unb64('ofgWCuLjybRlzo0tZWJjNiuSfb4p4fAkd_wWJcyQoTbji9k0l8W26mPddxHmfHQp-Vaw-4qPCJrcS2mJPMEzP1Pt0Bm4d4QlL-yRT-SFd2lZS-pCgNMsD1W_YpRPEwOWvG6b32690r2jZ47soMZo9wGzjb_7OMg0LOL-bSf63kpaSHSXndS5z5rexMdbBYUsLA9e-KXBdQOS-UTo7WTBEMa2R2CapHg665xsmtdVMTBQY4uDZlxvb3qCo5ZwKh9kG4LT6_I5IhlJH7aGhyxXFvUK-DWNmoudF8NAco9_h9iaGNj8q2ethFkMLs91kzk2PAcDTW9gb54h4FRWyuXpoQ')], [-2, unb64('AQAB')]),
        Buffer.from(`eyJhbGciOiJSUzI1NiJ9.${claims}`),
        unb64('cC4hiUPoj9Eetdgtv3hF80EGrhuB__dzERat0XF9g2VtQgr9PJbu3XOiZj5RZmh7AAuHIm4Bh-0Qc_lF5YKt_O8W2Fp5jujGbds9uJdbF9CUAr7t1dnZcAcQjbKBYNX4BAynRFdiuB--f_nZLgrnbyTyWzO75vRK5h6xBArLIARNPvkSjtQBMHlb1L07Qe7K0GarZRmB_eSN9383LcOLn6_dO--xi12jzDwusC-eOkHWEsqtFZESc6BfI7noOPqvhJ1phCnvWh6IeYI2w9QOYEUipUTI8np6LbgGY9Fs98rqVt5AXLIhWkWywlVmtVrBp0igcN_IoypGlUPQGe77Rw'),
      ],
      // RFC 7515, appendix A.3, its signature put into DER.
      [
        map([1, 2], [3, -7], [-1, 1], [-2, unb64('f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU')], [-3, unb64('x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0')]),
        Buffer.from(`eyJhbGciOiJFUzI1NiJ9.${claims}`),
        hex('304502200ed1215379636c483c2f7f155807d402a3b228033af97c7e17819ac3169ea665022100c50a07d38c3c70e5d8f12daf084a5480a66590c5f293509a8f3f7f8a83a354d5'),
      ],
      // RFC 8032, section 7.1, test 3.
      [
        map([1, 1], [3, -8], [-1, 6], [-2, hex('fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025')]),
        hex('af82'),
        hex('6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a'),
      ],
    ];
    for (const [cose, data, signature] of known) {
      const key = readCoseKey(toCbor(cose));
      expect(verifySignature(key, data, signature)).toBe(true);
      expect(verifySignature(key, Buffer.concat([data, hex('00')]), signature)).toBe(false);
      expect(verifySignature(key, data, signature.subarray(1))).toBe(false);
      expect(verifySignature(key, data, hex(''))).toBe(false);
    }
  });

  it('take an ES256 signature in the one right form only', () => {
    const key = readCoseKey(es256.key);
    const data = Buffer.from('x');
    // Until both halves have the zero in front that makes them positive.
    let der = es256.sign(data);
    while (der.length !== 72) der = es256.sign(data);
    const [r, s] = [der.subarray(5, 37), der.subarray(40)];
    expect(verifySignature(key, data, der)).toBe(true);
    const others = {
      'without DER': [r, s],
      'negative numbers': [hex('30440220'), r, hex('0220'), s],
      'zeros too many': [hex('304802220000'), r, hex('02220000'), s],
      'a byte after it': [der, hex('00')],
    };
    for (const [name, parts] of Object.entries(others)) {
      expect(verifySignature(key, data, Buffer.concat(parts)), name).toBe(false);
    }
  });

  /** What becomes of a device's key with some labels set anew, or taken out. */
  function changed(device: Device, ...changes: Array<[number, Cbor | null]>): string {
    const key = coseMap(device.alg, device.keys.publicKey);
    for (const [label, value] of changes) {
      if (value === null) key.delete(label);
      else key.set(label, value);
    }
    return outcome(() => readCoseKey(toCbor(key)));
  }

  it('are only of the kinds that are offered', () => {
    const NO = 'COSE key: not a kind that is offered';
    for (const device of DEVICES) {
      expect(changed(device)).toBe('taken');
      for (const alg of [-35, -36, -37, -47, -258, -65535, 7, null]) {
        expect(changed(device, [3, alg]), `alg ${alg}`).toBe(NO);
      }
    }
    // An algorithm that goes with another kind of key.
    expect(changed(es256, [3, -8])).toBe(NO);
    expect(changed(eddsa, [3, -7])).toBe(NO);
    expect(changed(rs256, [3, -7])).toBe(NO);
    // The other way round, and with no kind at all.
    for (const kind of [1, 3, null]) expect(changed(es256, [1, kind])).toBe(NO);
    for (const kind of [2, 3, null]) expect(changed(eddsa, [1, kind])).toBe(NO);
    for (const kind of [1, 2, null]) expect(changed(rs256, [1, kind])).toBe(NO);
    // P-384, P-521 and secp256k1 for P-256; P-256, X25519 and Ed448 for Ed25519.
    for (const curve of [2, 3, 8]) expect(changed(es256, [-1, curve])).toBe(NO);
    for (const curve of [1, 4, 7]) expect(changed(eddsa, [-1, curve])).toBe(NO);
    // How Firefox 117 wrote its Ed25519 keys.
    expect(changed(eddsa, [1, 'OKP'], [-1, 'Ed25519'])).toBe(NO);
    // What else a key says makes no difference.
    expect(changed(es256, [2, hex('0102')], [4, [2]], [-4, true])).toBe('taken');

    expectOf(() => readCoseKey(toCbor([1, 2]))).toBe('COSE key: not a map');
    const longer = Buffer.concat([es256.key, hex('00')]);
    expectOf(() => readCoseKey(longer)).toBe('CBOR: bytes after the end');
  });

  it('have parts of the right size', () => {
    const x = coseMap(-7, es256.keys.publicKey).get(-2) as Buffer;
    // The number is the worst: the package made room for that many bytes, and
    // the whole server ran out of memory.
    const parts = [x.subarray(1), Buffer.concat([hex('00'), x]), 'x', 4_000_000_000, true, null];
    const places = [
      [es256, -2],
      [es256, -3],
      [eddsa, -2],
      [rs256, -1],
      [rs256, -2],
    ] as const;
    for (const [i, part] of parts.entries()) {
      for (const [device, label] of places) {
        const became = changed(device, [label, part]);
        expect(became, `part ${i}, label ${label}`).toBe('COSE key: part of the wrong size');
      }
    }
  });

  it('are points of their curve', () => {
    const x = Buffer.from(coseMap(-7, es256.keys.publicKey).get(-2) as Buffer);
    x[31]! ^= 1;
    expect(changed(es256, [-2, x])).toMatch(/Invalid/);
    // One with x = 0, and the same with x written as 0 + p.
    const y = hex('66485c780e2f83d72433bd5d84a06bb6541c2af31dae871728bf856a174f93f4');
    const p = hex('ffffffff00000001000000000000000000000000ffffffffffffffffffffffff');
    expect(changed(es256, [-2, Buffer.alloc(32)], [-3, y])).toBe('taken');
    expect(changed(es256, [-2, p], [-3, y])).toMatch(/Invalid/);

    const ed = (y: string): string => changed(eddsa, [-2, hex(y.padEnd(64, '0'))]);
    expect(ed('03')).toBe('taken');
    const wrong = {
      'y = 2, which no point has': '02',
      'y = 3, written as 3 + p': `f0${'ff'.repeat(30)}7f`,
      // For the rest, anyone can make signatures.
      'order 1': '01',
      'order 2': `ec${'ff'.repeat(30)}7f`,
      'order 4': '00',
      'order 8': '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
      'order 8, another': 'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa',
    };
    for (const [name, bytes] of Object.entries(wrong)) {
      expect(ed(bytes), name).toBe('COSE key: not a point to use');
    }
    // Every real key is one.
    for (let i = 0; i < 200; i++) expect(changed(new Device(-8))).toBe('taken');
  });

  it('are strong enough, if RSA', () => {
    const rsa = (bits: number, publicExponent = 65537): string => {
      const { publicKey } = generateKeyPairSync('rsa', { modulusLength: bits, publicExponent });
      return outcome(() => readCoseKey(toCbor(coseMap(-257, publicKey))));
    };
    expect(rsa(3072)).toBe('taken');
    expect(rsa(1024)).toBe('COSE key: part of the wrong size');
    expect(rsa(2047)).toBe('COSE key: weak RSA key');
    expect(rsa(2048, 3)).toBe('COSE key: part of the wrong size');
    expect(changed(rs256, [-2, hex('010003')])).toBe('COSE key: weak RSA key');
    expect(changed(rs256, [-1, Buffer.alloc(513, 1)])).toBe('COSE key: part of the wrong size');
  });
});

// ── Options ─────────────────────────────────────────────────────────────────

describe('options', () => {
  it('for a new passkey are what every app has been getting', () => {
    const user = { id: USER, username: 'ada', displayName: 'Ada L.' };
    const options = registrationOptions(user, [
      { credentialId: 'AQID', transports: '["internal","hybrid"]' },
      { credentialId: 'BAUG', transports: null },
    ]);
    expect(options.challenge).toMatch(/^[\w-]{43}$/);
    // As JSON, which leaves out what is undefined.
    expect(JSON.parse(JSON.stringify(options))).toStrictEqual({
      challenge: options.challenge,
      rp: { name: 'Zekktris', id: 'chat.example' },
      user: { id: 'MTIzNDU2Nzg5MDEyMzQ1Njc4OQ', name: 'ada', displayName: 'Ada L.' },
      pubKeyCredParams: [
        { alg: -8, type: 'public-key' },
        { alg: -7, type: 'public-key' },
        { alg: -257, type: 'public-key' },
      ],
      timeout: 60000,
      attestation: 'none',
      excludeCredentials: [
        { id: 'AQID', transports: ['internal', 'hybrid'], type: 'public-key' },
        { id: 'BAUG', type: 'public-key' },
      ],
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'preferred',
        requireResidentKey: false,
      },
      extensions: { credProps: true },
      hints: [],
    });
  });

  it('for signing in name no passkey and ask for a check of the person', () => {
    const options = authenticationOptions();
    expect(options.challenge).toMatch(/^[\w-]{43}$/);
    expect(JSON.parse(JSON.stringify(options))).toStrictEqual({
      rpId: 'chat.example',
      challenge: options.challenge,
      timeout: 60000,
      userVerification: 'required',
    });
    const many = Array.from({ length: 1000 }, () => authenticationOptions().challenge);
    expect(new Set(many).size).toBe(1000);
  });
});

// ── What browsers and devices sent ──────────────────────────────────────────

/** Test vectors of Web Authentication Level 3 (section 16): an ES256 passkey
    without attestation, signing in with it, and one that signed for itself. */
// prettier-ignore
const W3C = {
  none: {
    challenge: '00c30fb78531c464d2b6771dab8d7b603c01162f2fa486bea70f283ae556e130',
    id: 'f91f391db4c9b2fde0ea70189cba3fb63f579ba6122b33ad94ff3ec330084be4',
    clientDataJSON: '7b2274797065223a22776562617574686e2e637265617465222c226368616c6c656e6765223a22414d4d507434557878475453746e63647134313759447742466938767049612d7077386f4f755657345441222c226f726967696e223a2268747470733a2f2f6578616d706c652e6f7267222c2263726f73734f726967696e223a66616c73652c22657874726144617461223a22636c69656e74446174614a534f4e206d617920626520657874656e6465642077697468206164646974696f6e616c206669656c647320696e20746865206675747572652c207375636820617320746869733a20426b5165446a646354427258426941774a544c4535513d3d227d',
    attestationObject: 'a363666d74646e6f6e656761747453746d74a068617574684461746158a4bfabc37432958b063360d3ad6461c9c4735ae7f8edd46592a5e0f01452b2e4b559000000008446ccb9ab1db374750b2367ff6f3a1f0020f91f391db4c9b2fde0ea70189cba3fb63f579ba6122b33ad94ff3ec330084be4a5010203262001215820afefa16f97ca9b2d23eb86ccb64098d20db90856062eb249c33a9b672f26df61225820930a56b87a2fca66334b03458abf879717c12cc68ed73290af2e2664796b9220',
  },
  used: {
    challenge: '39c0e7521417ba54d43e8dc95174f423dee9bf3cd804ff6d65c857c9abf4d408',
    clientDataJSON: '7b2274797065223a22776562617574686e2e676574222c226368616c6c656e6765223a224f63446e55685158756c5455506f334a5558543049393770767a7a59425039745a63685879617630314167222c226f726967696e223a2268747470733a2f2f6578616d706c652e6f7267222c2263726f73734f726967696e223a66616c73657d',
    authenticatorData: 'bfabc37432958b063360d3ad6461c9c4735ae7f8edd46592a5e0f01452b2e4b51900000000',
    signature: '3046022100f50a4e2e4409249c4a853ba361282f09841df4dd4547a13a87780218deffcd380221008480ac0f0b93538174f575bf11a1dd5d78c6e486013f937295ea13653e331e87',
  },
  self: {
    challenge: '7869c2b772d4b58eba9378cf8f29e26cf935aa77df0da89fa99c0bdc0a76f7e5',
    id: '455ef34e2043a87db3d4afeb39bbcb6cc32df9347c789a865ecdca129cbef58c',
    clientDataJSON: '7b2274797065223a22776562617574686e2e637265617465222c226368616c6c656e6765223a2265476e4374334c55745936366b336a506a796e6962506b31716e666644616966715a774c33417032392d55222c226f726967696e223a2268747470733a2f2f6578616d706c652e6f7267222c2263726f73734f726967696e223a66616c73652c22657874726144617461223a22636c69656e74446174614a534f4e206d617920626520657874656e6465642077697468206164646974696f6e616c206669656c647320696e20746865206675747572652c207375636820617320746869733a205539685458764b453255526b4d6e625f3078594856673d3d227d',
    attestationObject: 'a363666d74667061636b65646761747453746d74a263616c67266373696758483046022100ae045923ded832b844cae4d5fc864277c0dc114ad713e271af0f0d371bd3ac540221009077a088ed51a673951ad3ba2673d5029bab65b64f4ea67b234321f86fcfac5d68617574684461746158a4bfabc37432958b063360d3ad6461c9c4735ae7f8edd46592a5e0f01452b2e4b55d00000000df850e09db6afbdfab51697791506cfc0020455ef34e2043a87db3d4afeb39bbcb6cc32df9347c789a865ecdca129cbef58ca5010203262001215820eb151c8176b225cc651559fecf07af450fd85802046656b34c18f6cf193843c5225820927b8aa427a2be1b8834d233a2d34f61f13bfd44119c325d5896e183fee484f2',
  },
};

interface FromChrome {
  /** What was stored for it before this module. */
  row: {
    credentialId: string;
    publicKey: string;
    counter: number;
    transports: string[] | null;
    backedUp: boolean;
  };
  made?: Record<string, string>;
  /** Signing in with it. */
  used?: Record<string, string>;
}
/** Chrome 159 with its virtual devices, on http://localhost:41973. */
// prettier-ignore
const CHROME: Record<string, FromChrome> = {
  'one that is synced': {
    row: { credentialId: 'FdFaBrYyCH_IPVfyMnkm8JZDQcmvhsnwCsyB5HKEoHQ', publicKey: 'pAEBAycgBiFYIHTXtXmdyGv72bMOHD6Lg_GRXlHc6vN8qPkHXT4GasO-', counter: 1, transports: ['internal'], backedUp: true },
    made: {
      challenge: 'XqeKdHi-Xm7uz7tUOnBWVMFu8bfZwzUp1ImcEAtO3mQ',
      clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uY3JlYXRlIiwiY2hhbGxlbmdlIjoiWHFlS2RIaS1YbTd1ejd0VU9uQldWTUZ1OGJmWnd6VXAxSW1jRUF0TzNtUSIsIm9yaWdpbiI6Imh0dHA6Ly9sb2NhbGhvc3Q6NDE5NzMiLCJjcm9zc09yaWdpbiI6ZmFsc2V9',
      attestationObject: 'o2NmbXRkbm9uZWdhdHRTdG10oGhhdXRoRGF0YViBSZYN5YgOjGh0NBcPZHZgW4_krrmihjLHmVzzuoMdl2NdAAAAAQECAwQFBgcIAQIDBAUGBwgAIBXRWga2Mgh_yD1X8jJ5JvCWQ0HJr4bJ8ArMgeRyhKB0pAEBAycgBiFYIHTXtXmdyGv72bMOHD6Lg_GRXlHc6vN8qPkHXT4GasO-',
    },
    used: {
      challenge: 'VJ4audyRpXtcyaKwq3NZPPNvnXplv-xzWx4-ctG_Wso',
      clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uZ2V0IiwiY2hhbGxlbmdlIjoiVko0YXVkeVJwWHRjeWFLd3EzTlpQUE52blhwbHYteHpXeDQtY3RHX1dzbyIsIm9yaWdpbiI6Imh0dHA6Ly9sb2NhbGhvc3Q6NDE5NzMiLCJjcm9zc09yaWdpbiI6ZmFsc2V9',
      authenticatorData: 'SZYN5YgOjGh0NBcPZHZgW4_krrmihjLHmVzzuoMdl2MdAAAAAg',
      signature: 'R2oOSdCO0BvaiQUwuGxHIf0tdG6TpLbBlFvKNpzVaz7PLvKThXrm4EFPSU7fye0brlSX_xm04jdbc4Xsit7dAw',
      userHandle: 'MTIzNDU2Nzg5MDEyMzQ1Njc4OQ',
    },
  },
  // With extension data: credProtect.
  'a security key': {
    row: { credentialId: 'mtWDEUNlEYQ1zqdi1xdNtAH_3JfVPFXSsPLzzz0hhmU', publicKey: 'pAEBAycgBiFYICeQmXZF3I2UyiN20ggSgj4oShuE1R0ha9ifKRYAMqmC', counter: 1, transports: ['usb'], backedUp: false },
    made: {
      challenge: 'kZX1T_LXKLgjg1qh5URUqUzvNzbU8Ew89u5KtfQ6jLc',
      clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uY3JlYXRlIiwiY2hhbGxlbmdlIjoia1pYMVRfTFhLTGdqZzFxaDVVUlVxVXp2TnpiVThFdzg5dTVLdGZRNmpMYyIsIm9yaWdpbiI6Imh0dHA6Ly9sb2NhbGhvc3Q6NDE5NzMiLCJjcm9zc09yaWdpbiI6ZmFsc2V9',
      attestationObject: 'o2NmbXRkbm9uZWdhdHRTdG10oGhhdXRoRGF0YViPSZYN5YgOjGh0NBcPZHZgW4_krrmihjLHmVzzuoMdl2PFAAAAAQAAAAAAAAAAAAAAAAAAAAAAIJrVgxFDZRGENc6nYtcXTbQB_9yX1TxV0rDy8889IYZlpAEBAycgBiFYICeQmXZF3I2UyiN20ggSgj4oShuE1R0ha9ifKRYAMqmCoWtjcmVkUHJvdGVjdAI',
    },
    used: {
      challenge: 'glKZqBWdgB2XREo9-8agPSa-BvQER5j6Q5hA-_5ZZ4w',
      clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uZ2V0IiwiY2hhbGxlbmdlIjoiZ2xLWnFCV2RnQjJYUkVvOS04YWdQU2EtQnZRRVI1ajZRNWhBLV81Wlo0dyIsIm9yaWdpbiI6Imh0dHA6Ly9sb2NhbGhvc3Q6NDE5NzMiLCJjcm9zc09yaWdpbiI6ZmFsc2V9',
      authenticatorData: 'SZYN5YgOjGh0NBcPZHZgW4_krrmihjLHmVzzuoMdl2MFAAAAAg',
      signature: '5VZNEMsAulWL2qL_xHkySvMU-zPci653rmSxpZjvDhZjRNgfwEJ1v1EbszltuPoQ0GNfqnUNwmEJbTlJh2VmDA',
      userHandle: 'MTIzNDU2Nzg5MDEyMzQ1Njc4OQ',
    },
  },
  // ES256. It can't check who holds it.
  'an old security key': {
    row: { credentialId: 'gN7vQ6-ZTqvTCos2rjxlk8kSRorXohQKsSaKaWeCYws', publicKey: 'pQECAyYgASFYIPm2zZ0dOGP71iTyLoE23I0P2Sn78NepxRRPCCr-XoN3IlgguVx19P_IkjzSrVsChS7YD4-CLRVJTz_2iLoP6xvOSqE', counter: 0, transports: ['usb'], backedUp: false },
    made: {
      challenge: 'JIb8YvArnqbPjg1j6U-MkBz3OgaqE7dcvFezCYw_tw4',
      clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uY3JlYXRlIiwiY2hhbGxlbmdlIjoiSkliOFl2QXJucWJQamcxajZVLU1rQnozT2dhcUU3ZGN2RmV6Q1l3X3R3NCIsIm9yaWdpbiI6Imh0dHA6Ly9sb2NhbGhvc3Q6NDE5NzMiLCJjcm9zc09yaWdpbiI6ZmFsc2V9',
      attestationObject: 'o2NmbXRkbm9uZWdhdHRTdG10oGhhdXRoRGF0YVikSZYN5YgOjGh0NBcPZHZgW4_krrmihjLHmVzzuoMdl2NBAAAAAAAAAAAAAAAAAAAAAAAAAAAAIIDe70OvmU6r0wqLNq48ZZPJEkaK16IUCrEmimlngmMLpQECAyYgASFYIPm2zZ0dOGP71iTyLoE23I0P2Sn78NepxRRPCCr-XoN3IlgguVx19P_IkjzSrVsChS7YD4-CLRVJTz_2iLoP6xvOSqE',
    },
  },
  // RS256, as Windows Hello has it. Now and then Chrome adds a member to the
  // client data, so that nobody comes to rely on what is in there.
  'one with RSA': {
    row: { credentialId: 'a2V5IC0yNTcgMDEyMzQ1Njc4OQ', publicKey: 'pAEDAzkBACBZAQC6RXqfIcmVlRQ3FzBrnWUMUhKNIZNTgP-s-e_SJLhts8OOQZPipXedMOvlC1x9kCcdx991uIdC0fTmV1-hwvVRm68bCXXSkexh5oYd8K6SXqPvOjhbtH1SVYIfVbGQnFCmNUAPbctRiRyNFnmQYkjB1DE8NJws2KzjJEMmgnUviYobwKd-pqVJvuTVTiqVmBq1oZ__qJvyfBAPQnvv6NjqaaQFz2T21VCSInOgPBxm8nbYEzZRwX83hT3NoxhVvONJMsuVekk5nzuFo1RC3fERsiDhQRbjnkrrhDCI_UW60I3mWY_mCImufcQVQtoW1fMgEw44ltuDOZ83H6PI2PrtIUMBAAE', counter: 3, transports: null, backedUp: false },
    used: {
      challenge: 'L49mpTwdR0RR2AFRIcJZPkaXf54ZwumyC7PU9mw5Ad8',
      clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uZ2V0IiwiY2hhbGxlbmdlIjoiTDQ5bXBUd2RSMFJSMkFGUkljSlpQa2FYZjU0Wnd1bXlDN1BVOW13NUFkOCIsIm9yaWdpbiI6Imh0dHA6Ly9sb2NhbGhvc3Q6NDE5NzMiLCJjcm9zc09yaWdpbiI6ZmFsc2UsIm90aGVyX2tleXNfY2FuX2JlX2FkZGVkX2hlcmUiOiJkbyBub3QgY29tcGFyZSBjbGllbnREYXRhSlNPTiBhZ2FpbnN0IGEgdGVtcGxhdGUuIFNlZSBodHRwczovL2dvby5nbC95YWJQZXgifQ',
      authenticatorData: 'SZYN5YgOjGh0NBcPZHZgW4_krrmihjLHmVzzuoMdl2MFAAAABA',
      signature: 'GxRN2UiIjgueNG9Ff3UE1eYURhjpfWZSVG3TkR4xJcmMkRFYV1R68agu7mqICnJA8YRgnCT4Cborm2Mu1WNKn4wJ912PJF3iKJ2ob-Ahp5HWmtbztujn0ObUIYT90r5Kl79jx3jZ_ymXU-0boEMdwXbNYPv-rProBJq7-SPK1yF9E02gsFkbROjZ4ehPHXTSFiLUQC1FdrQqPfCeEUeIWlpxjnEsd8w2fPD9g6HTu01_LE-VdZqYSvzQQg64U95zCDqPKFJTkrF2Ngigo-fbiKnhYNPpolBN1WM6wnV7qQnjZGOTH-a9R-PAzCfXvAnvi2e0HCLqIQ2ET3xt5lrR5w',
      userHandle: 'MTIzNDU2Nzg5MDEyMzQ1Njc4OQ',
    },
  },
};

describe('messages from elsewhere', () => {
  const message = (id: string, response: object) => ({
    id,
    rawId: id,
    type: 'public-key',
    response,
  });

  it('are understood as the standard understands its own', async () => {
    const lib = await onSite('https://example.org');
    const inB64 = (vector: Record<string, string>): Record<string, string> =>
      Object.fromEntries(Object.entries(vector).map(([key, value]) => [key, b64(hex(value))]));
    const [none, used, self] = [inB64(W3C.none), inB64(W3C.used), inB64(W3C.self)];

    const passkey = lib.verifyRegistration(message(none.id!, none), none.challenge!);
    expect(passkey).toEqual({
      credentialId: none.id,
      publicKey: b64(hex(W3C.none.attestationObject).subarray(-77)),
      counter: 0,
      transports: null,
      backedUp: true,
    });
    // Its signature is right, but the device didn't check who held it.
    const authData = hex(W3C.used.authenticatorData);
    const signed = Buffer.concat([authData, sha256(hex(W3C.used.clientDataJSON))]);
    const key = readCoseKey(unb64(passkey.publicKey));
    expect(verifySignature(key, signed, hex(W3C.used.signature))).toBe(true);
    const row = { userId: 1n, ...passkey };
    const signIn = () => lib.verifyAuthentication(message(none.id!, used), used.challenge!, row);
    expectOf(signIn).toBe('authenticator data: person not checked');

    expect(lib.verifyRegistration(message(self.id!, self), self.challenge!).backedUp).toBe(true);
    // One bit changed in what it signed, in the model of the device.
    const object = b64(hex(W3C.self.attestationObject.replace('df850e09', 'df850e08')));
    const other = message(self.id!, { ...self, attestationObject: object });
    const register = () => lib.verifyRegistration(other, self.challenge!);
    expectOf(register).toBe('attestation: wrong signature');
  });

  it('from Chrome are stored as before, and rows from before still sign in', async () => {
    const lib = await onSite('http://localhost:41973');
    for (const [name, { row, made, used }] of Object.entries(CHROME)) {
      if (made) {
        const parts = { ...made, transports: row.transports };
        const passkey = lib.verifyRegistration(message(row.credentialId, parts), made.challenge!);
        expect(passkey, name).toEqual(row);
      }
      if (used) {
        const signIn = message(row.credentialId, used);
        const counter = lib.verifyAuthentication(signIn, used.challenge!, { userId: USER, ...row });
        expect(counter, name).toBe(row.counter + 1);
      }
    }
  });

  it('may differ a little in the client data', () => {
    // An iPhone app leaves crossOrigin out. Chrome on Android writes slashes
    // with a backslash. Three bytes at the start may say that it is UTF-8.
    const iphone = `{"type":"webauthn.get","challenge":"${CHALLENGE}","origin":"https://chat.example"}`;
    const android = `{"type":"webauthn.get","challenge":"${CHALLENGE}","origin":"https:\\/\\/chat.example","androidPackageName":"com.android.chrome"}`;
    for (const text of [iphone, android, `﻿${iphone}`]) {
      const signIn = es256.get({ clientData: Buffer.from(text) });
      expect(verifyAuthentication(signIn, CHALLENGE, es256.stored())).toBe(0);
    }
  });
});

// ── A new passkey ───────────────────────────────────────────────────────────

describe('a new passkey', () => {
  it('is stored as the device sent it', () => {
    for (const device of DEVICES) {
      for (const self of [false, true]) {
        const plain = verifyRegistration(device.create({}, self), CHALLENGE);
        expect(plain).toEqual({
          credentialId: b64(device.id),
          publicKey: b64(device.key),
          counter: 0,
          transports: ['internal', 'hybrid'],
          backedUp: false,
        });
        // Synced, not checked who holds it, two flags that mean nothing yet,
        // and extension data.
        const said = {
          flags: UP | BE | BS | AT | ED | 0x22,
          counter: 2 ** 32 - 1,
          extensions: toCbor(map(['credProtect', 2], ['uvm', [[2, 4, 2]]])),
        };
        const rich = verifyRegistration(device.create(said, self), CHALLENGE);
        expect(rich).toEqual({ ...plain, counter: 2 ** 32 - 1, backedUp: true });
        // It could be synced, but isn't.
        const alone = device.create({ flags: UP | BE | AT }, self);
        expect(verifyRegistration(alone, CHALLENGE)).toEqual(plain);
      }
    }
  });

  it('may have an ID of 1 to 1023 bytes', () => {
    for (const length of [1, 16, 1023]) {
      const device = new Device(-8, randomBytes(length));
      expect(verifyRegistration(device.create(), CHALLENGE).credentialId).toBe(b64(device.id));
    }
    for (const length of [0, 1024]) {
      const message = new Device(-8, randomBytes(length)).create();
      expectOf(() => verifyRegistration(message, CHALLENGE)).toBe('response: no proper ID');
    }
  });

  // One that signed for itself, to take apart.
  const signed = es256.create({}, true);
  const object = decodeCbor(unb64(signed.response.attestationObject as string)) as Labels;
  const withPart = (name: string, value: unknown) => ({
    ...signed,
    response: { ...signed.response, [name]: value },
  });

  it('is refused if one thing about it is wrong', () => {
    const d = es256;
    const other = b64(Buffer.alloc(32, 1));
    const authData = object.get('authData') as Buffer;
    const statement = object.get('attStmt') as Labels;
    const withObject = (...entries: Array<[Label, Cbor]>) =>
      withPart('attestationObject', b64(toCbor(map(...entries))));
    const [fmt, attStmt, data] = [...object] as Array<[Label, Cbor]>;
    const longer = Buffer.concat([toCbor(object), hex('00')]);
    // prettier-ignore
    const cases: Array<[string, unknown, string]> = [
      ['someone else’s challenge', d.create({ challenge: other }), 'client data: another challenge'],
      ['part of the challenge', d.create({ challenge: CHALLENGE.slice(0, -1) }), 'client data: another challenge'],
      ['the challenge padded', d.create({ challenge: `${CHALLENGE}=` }), 'client data: another challenge'],
      ['no challenge', d.create({ client: { challenge: undefined } }), 'client data: another challenge'],
      ['a sign-in', d.create({ client: { type: 'webauthn.get' } }), 'client data: for something else'],
      ['in a frame', d.create({ client: { crossOrigin: true } }), 'client data: inside another site'],
      ['with a page above', d.create({ client: { topOrigin: 'https://evil.example' } }), 'client data: inside another site'],
      ['no JSON', d.create({ clientData: Buffer.from('{') }), 'client data: not a JSON object'],
      ['JSON null', d.create({ clientData: Buffer.from('null') }), 'client data: not a JSON object'],
      ['another rpID', d.create({ rpId: 'evil.example' }), 'authenticator data: another site'],
      ['nobody there', d.create({ flags: UV | AT }), 'authenticator data: nobody present'],
      ['backed up but not possible', d.create({ flags: UP | AT | BS }), 'authenticator data: backed up, which it says it can not be'],
      ['no passkey', d.create({ passkey: hex('') }), 'authenticator data: no passkey'],
      ['a passkey, but not said', d.create({ flags: UP }), 'authenticator data: bytes after the end'],
      ['extensions, but not said', d.create({ flags: UP | AT, extensions: hex('a0') }), 'authenticator data: bytes after the end'],
      ['no extensions, but said', d.create({ flags: UP | AT | ED }), 'CBOR: cut short'],
      ['extensions that are none', d.create({ extensions: hex('80') }), 'authenticator data: odd extensions'],
      ['too little', d.create({ authData: authData.subarray(0, 36) }), 'authenticator data: cut short'],
      ['no room for an ID', d.create({ authData: authData.subarray(0, 54) }), 'authenticator data: cut short'],
      ['an ID longer than all', d.create({ passkey: d.passkey({ length: 65535 }) }), 'CBOR: cut short'],
      ['a key cut short', d.create({ passkey: d.passkey({ key: d.key.subarray(0, -1) }) }), 'CBOR: cut short'],
      ['a byte too many', d.create({ passkey: Buffer.concat([d.passkey(), hex('00')]) }), 'authenticator data: bytes after the end'],
      ['another ID inside', d.create({ passkey: d.passkey({ id: randomBytes(32) }) }), 'response: ID of another passkey'],
      ['no ID inside', d.create({ passkey: d.passkey({ id: hex('') }) }), 'response: ID of another passkey'],
      ['no format', withObject(attStmt!, data!), 'attestation: no format'],
      ['no authenticator data', withObject(fmt!, attStmt!), 'attestation: no authenticator data'],
      ['none, with a statement', d.create({ statement }), 'attestation: not empty'],
      ['none, and a list', d.create({ statement: [] }), 'attestation: not empty'],
      ['an array', withPart('attestationObject', 'gA'), 'attestation: not a map'],
      ['a byte after it', withPart('attestationObject', b64(longer)), 'CBOR: bytes after the end'],
      ['signed by another', d.create({ by: new Device(-7) }, true), 'attestation: wrong signature'],
      ['not signed', withObject(fmt!, ['attStmt', map(['alg', -7])], data!), 'attestation: wrong signature'],
      ['signed another way, it says', withObject(fmt!, ['attStmt', new Map(statement).set('alg', -8)], data!), 'attestation: wrong signature'],
      ['nothing', null, 'response: not an object'],
      ['no parts', { ...signed, response: undefined }, 'response: not an object'],
      ['another kind', { ...signed, type: 'password' }, 'response: not a passkey'],
      ['another raw ID', { ...signed, rawId: other }, 'response: no proper ID'],
      ['another ID', { ...signed, id: other, rawId: other }, 'response: ID of another passkey'],
      ['an ID that is a null byte', { ...signed, id: '\0', rawId: '\0' }, 'response: no proper ID'],
    ];
    for (const [what, message, reason] of cases) {
      expectOf(() => verifyRegistration(message, CHALLENGE), what).toBe(reason);
    }
  });

  it('is refused from any origin but the web app’s', () => {
    for (const origin of [
      'http://chat.example',
      'https://chat.example/',
      'https://chat.example:8443',
      'https://www.chat.example',
      'https://chat.example.evil.example',
      'null',
      ['https://chat.example'],
      // What the Android app's passkeys would say.
      'android:apk-key-hash:0123456789012345678901234567890123456789012',
    ]) {
      const message = es256.create({ client: { origin } });
      const register = () => verifyRegistration(message, CHALLENGE);
      expectOf(register, String(origin)).toBe('client data: another origin');
    }
  });

  it('has to come in proper base64url', () => {
    const good = signed.response.attestationObject as string;
    const padded = unb64(good).toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
    const texts: Array<[unknown, string]> = [
      // Some software pads what it sends. That is no harm if it does it right.
      [padded, 'taken'],
      [`${padded}=`, 'response: not base64url'],
      [`${good.slice(0, 40)}\n${good.slice(40)}`, 'response: not base64url'],
      [`${good.slice(0, 40)}+${good.slice(41)}`, 'response: not base64url'],
      ['A'.repeat(64 * 1024 + 1), 'response: part missing or too long'],
      [undefined, 'response: part missing or too long'],
      [7, 'response: part missing or too long'],
    ];
    for (const [text, reason] of texts) {
      const register = () => verifyRegistration(withPart('attestationObject', text), CHALLENGE);
      expectOf(register, String(text).slice(-20)).toBe(reason);
    }
  });

  it('with a manufacturer’s statement is one without, whatever it says', () => {
    // A browser that was asked for none should have taken it out.
    const junk = map(['alg', -7], ['sig', randomBytes(70)], ['x5c', [randomBytes(500)]]);
    const statements: Array<[string, Cbor]> = [
      ['packed', junk],
      ['fido-u2f', junk],
      ['tpm', map(['ver', '2.0'], ['certInfo', randomBytes(160)])],
      ['android-safetynet', map(['ver', '1'], ['response', randomBytes(6000)])],
      ['something-new', [map(['x', [1]])]],
    ];
    for (const [fmt, statement] of statements) {
      const passkey = verifyRegistration(es256.create({ fmt, statement }), CHALLENGE);
      expect(passkey, fmt).toEqual(verifyRegistration(es256.create(), CHALLENGE));
    }
  });

  it('keeps only sensible names of transports', () => {
    const kept = (names: unknown) =>
      verifyRegistration(withPart('transports', names), CHALLENGE).transports;
    for (const none of [undefined, null, 'internal', { length: 5 }]) expect(kept(none)).toBeNull();
    expect(kept([])).toEqual([]);
    expect(kept(['usb', 'smart-card', 'telepathy'])).toEqual(['usb', 'smart-card', 'telepathy']);
    expect(kept(['usb', 5, null, {}, 'A B', '<b>', 'x'.repeat(33)])).toEqual(['usb']);
    expect(kept(Array.from({ length: 1000 }, () => 'usb'))).toHaveLength(10);
  });
});

// ── Signing in ──────────────────────────────────────────────────────────────

describe('signing in', () => {
  it('works with each kind of key', () => {
    for (const device of DEVICES) {
      const row = { userId: USER, ...verifyRegistration(device.create(), CHALLENGE) };
      expect(verifyAuthentication(device.get(), CHALLENGE, row)).toBe(0);
      const extensions = toCbor(map(['x', true]));
      const said = { flags: UP | UV | BE | BS | ED, counter: 9, extensions };
      expect(verifyAuthentication(device.get(said), CHALLENGE, row)).toBe(9);
    }
  });

  it('takes no one else’s signature', () => {
    for (const device of DEVICES) {
      const by = new Device(device.alg);
      expect(verifyAuthentication(device.get({ by }), CHALLENGE, device.stored())).toBeNull();
      const row = { ...device.stored(), publicKey: b64(by.key) };
      expect(verifyAuthentication(device.get(), CHALLENGE, row)).toBeNull();
    }
  });

  it('is refused if one thing about it is wrong', () => {
    const d = eddsa;
    const right = d.get();
    const authData = unb64(right.response.authenticatorData as string);
    const withPart = (name: string, value: unknown) => ({
      ...right,
      response: { ...right.response, [name]: value },
    });
    // prettier-ignore
    const cases: Array<[string, unknown, string]> = [
      ['someone else’s challenge', d.get({ challenge: b64(Buffer.alloc(32)) }), 'client data: another challenge'],
      ['a registration', d.get({ client: { type: 'webauthn.create' } }), 'client data: for something else'],
      ['another origin', d.get({ client: { origin: 'https://evil.example' } }), 'client data: another origin'],
      ['in a frame', d.get({ client: { crossOrigin: true } }), 'client data: inside another site'],
      ['another rpID', d.get({ rpId: 'evil.example' }), 'authenticator data: another site'],
      ['nobody there', d.get({ flags: UV }), 'authenticator data: nobody present'],
      ['nobody checked', d.get({ flags: UP }), 'authenticator data: person not checked'],
      ['a byte after it', d.get({ authData: Buffer.concat([authData, hex('00')]) }), 'authenticator data: bytes after the end'],
      ['another account', withPart('userHandle', b64('1234567890123456788')), 'response: for another account'],
      ['a number for the account', withPart('userHandle', 1234567890), 'response: part missing or too long'],
      ['no signature', withPart('signature', undefined), 'response: part missing or too long'],
      ['no authenticator data', withPart('authenticatorData', ''), 'authenticator data: cut short'],
      ['another passkey', es256.get(), 'response: ID of another passkey'],
    ];
    for (const [what, message, reason] of cases) {
      expectOf(() => verifyAuthentication(message, CHALLENGE, d.stored()), what).toBe(reason);
    }
    const spoilt = { ...d.stored(), publicKey: b64(d.key.subarray(1)) };
    expectOf(() => verifyAuthentication(right, CHALLENGE, spoilt)).toMatch(/^CBOR/);
    // The account need not be named.
    for (const none of [undefined, null, '']) {
      const message = withPart('userHandle', none);
      expect(verifyAuthentication(message, CHALLENGE, d.stored())).toBe(0);
    }
  });

  it('needs a counter that goes up, unless the passkey has none', () => {
    const then = (was: number, is: number) => () =>
      verifyAuthentication(eddsa.get({ counter: is }), CHALLENGE, eddsa.stored(was));
    expect(then(0, 0)()).toBe(0);
    expect(then(0, 1)()).toBe(1);
    expect(then(7, 8)()).toBe(8);
    expect(then(7, 2 ** 32 - 1)()).toBe(2 ** 32 - 1);
    for (const is of [7, 6, 0]) {
      expectOf(then(7, is)).toBe('authenticator data: counter not higher than last time');
    }
  });

  it('fails for every single bit that is changed', () => {
    /** Calls `see` with each text that is one bit away, from byte `from` on. */
    const everyBit = (text: unknown, from: number, see: (text: string, bit: number) => void) => {
      const bytes = unb64(text as string);
      for (let bit = from * 8; bit < bytes.length * 8; bit++) {
        bytes[bit >> 3]! ^= 1 << (bit & 7);
        see(b64(bytes), bit);
        bytes[bit >> 3]! ^= 1 << (bit & 7);
      }
    };
    const extensions = toCbor(map(['x', true]));
    for (const device of [es256, eddsa]) {
      const used = device.get({ counter: 5, extensions });
      for (const part of ['clientDataJSON', 'authenticatorData', 'signature']) {
        everyBit(used.response[part], 0, (text, bit) => {
          const message = { ...used, response: { ...used.response, [part]: text } };
          let counter: number | null = null;
          outcome(() => (counter = verifyAuthentication(message, CHALLENGE, device.stored(4))));
          if (counter !== null) expect.fail(`${part}, bit ${bit}`);
        });
      }
      // A new passkey that signs for itself: everything after the word "sig",
      // so the signature and what it signs. (Of another format, nothing is read.)
      const made = device.create({ extensions }, true);
      const start = unb64(made.response.attestationObject as string).indexOf('sig') + 3;
      for (const part of ['attestationObject', 'clientDataJSON']) {
        const from = part === 'attestationObject' ? start : 0;
        everyBit(made.response[part], from, (text, bit) => {
          const message = { ...made, response: { ...made.response, [part]: text } };
          const became = outcome(() => verifyRegistration(message, CHALLENGE));
          if (became === 'taken') expect.fail(`${part}, bit ${bit}`);
        });
      }
    }
  });

  it('ends quickly and with a reason for whatever is sent', () => {
    const r = numbers(2);
    /** Some bytes changed, left out or put in; or all new. */
    const damage = (text: unknown): string => {
      const bytes = unb64(text as string);
      if (r.below(4) === 0) return b64(r.bytes(r.below(300)));
      const at = r.below(bytes.length + 1);
      const rest = bytes.subarray(Math.min(bytes.length, at + r.below(4)));
      return b64(Buffer.concat([bytes.subarray(0, at), r.bytes(1 + r.below(4)), rest]));
    };
    const messages = [es256, eddsa].map((device) => ({
      made: device.create({ extensions: toCbor(map(['x', true])) }, true),
      used: device.get({ counter: 5 }),
      stored: device.stored(4),
    }));
    const reasons = new Set<string>();
    const start = performance.now();
    for (let i = 0; i < 25_000; i++) {
      const { made, used, stored } = messages[i % 2]!;
      const part = ['clientDataJSON', 'authenticatorData', 'signature'][r.below(3)]!;
      const text = damage(used.response[part]);
      if (text !== used.response[part]) {
        const message = { ...used, response: { ...used.response, [part]: text } };
        let counter: number | null = null;
        reasons.add(outcome(() => (counter = verifyAuthentication(message, CHALLENGE, stored))));
        if (counter !== null) expect.fail(JSON.stringify(message));
      }
      const object = damage(made.response.attestationObject);
      const message = { ...made, response: { ...made.response, attestationObject: object } };
      reasons.add(outcome(() => verifyRegistration(message, CHALLENGE)));
    }
    // Some twenty times what it takes.
    expect(performance.now() - start).toBeLessThan(60_000);
    // These go into the log: a few texts, with nothing of a message in them.
    expect(reasons.size).toBeGreaterThan(20);
    expect(reasons.size).toBeLessThan(40);
    const PARTS = 'CBOR|COSE key|response|client data|authenticator data|attestation';
    const ours = new RegExp(`^(${PARTS}): [a-zA-Z0-9 ,-]+$`);
    // Out of Node itself, and also without anything of what it was given.
    const others =
      /^taken$|^Invalid JWK EC key$|^The encoded data was not valid for encoding utf-8$/;
    const strange = [...reasons].filter((reason) => !ours.test(reason) && !others.test(reason));
    expect(strange).toEqual([]);
  });

  it('is done in no time with the largest message there can be', () => {
    const size = 48 * 1024;
    const hundred = (item: (i: number) => Cbor): Cbor[] =>
      Array.from({ length: 100 }, (_, i) => item(i));
    const heavy = {
      'arrays in arrays': Buffer.alloc(size, 0x81),
      'maps in maps': Buffer.alloc(size, 0xa1),
      'a list of 9 quadrillion': Buffer.concat([hex('9b001fffffffffffff'), Buffer.alloc(size - 9)]),
      'lists of lists of lists': toCbor(hundred(() => hundred(() => [0, 0, 0]))),
      'lists of maps': toCbor(
        hundred(() => new Map(hundred((i) => i).map((i) => [i as number, []]))),
      ),
      'one text': toCbor('x'.repeat(size - 5)),
    };
    for (const [name, bytes] of Object.entries(heavy)) {
      const message = es256.create();
      message.response.attestationObject = b64(bytes);
      const start = performance.now();
      expectOf(() => verifyRegistration(message, CHALLENGE), name).toMatch(/^(CBOR|attestation): /);
      expect(performance.now() - start, name).toBeLessThan(500);
    }
  });
});

// ── The routes ──────────────────────────────────────────────────────────────

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping the passkey routes — no database reachable');
}

describe.runIf(dbReady)('the routes', () => {
  const app = createApp();
  const PASSWORD = 'correct horse battery staple';
  const EXPIRED = [400, 'Passkey challenge expired — please try again.'];
  const users: bigint[] = [];
  let passwordHash = '';

  beforeAll(async () => {
    passwordHash = await hashPassword(PASSWORD);
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    for (const id of users) await db.delete(schema.users).where(eq(schema.users.id, id));
    await closeDb();
  });

  interface Person {
    id: bigint;
    token: string;
  }
  async function person(): Promise<Person> {
    const id = nextSnowflake();
    await db.insert(schema.users).values({
      id,
      email: `pk-${id}@test.local`,
      username: `pk_${id}`,
      displayName: 'Passkey Test',
      passwordHash,
    });
    users.push(id);
    const { session } = await createSession({ userId: id, userAgent: 'vitest', ipAddress: null });
    return { id, token: await signAccessToken({ userId: id, sessionId: session.id }) };
  }
  const rows = (who: Person) =>
    db
      .select()
      .from(schema.webauthnCredentials)
      .where(eq(schema.webauthnCredentials.userId, who.id));

  async function call(method: string, path: string, body?: unknown, who?: Person) {
    const res = await app.request(`/api/v1/auth/passkey${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(who ? { authorization: `Bearer ${who.token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = (await res.json()) as any;
    const said = [res.status, json.error?.message];
    return { status: res.status, body: json, said, cookies: res.headers.getSetCookie() };
  }

  /** From the options to the answer. */
  async function add(who: Person, device: Device, said: Said = {}) {
    const { body } = await call('POST', '/register/options', undefined, who);
    const verify = {
      challengeId: body.challengeId,
      response: device.create({ challenge: body.options.challenge, ...said }),
      deviceName: ' Phone ',
      currentPassword: PASSWORD,
    };
    const answer = await call('POST', '/register/verify', verify, who);
    return { ...answer, options: body.options, verify };
  }
  async function signIn(who: Person, device: Device, said: Said = {}, change: object = {}) {
    const { body } = await call('POST', '/login/options');
    const response = device.get({ challenge: body.options.challenge, ...said });
    response.response.userHandle = b64(who.id.toString());
    const verify = { challengeId: body.challengeId, response: { ...response, ...change } };
    return { ...(await call('POST', '/login/verify', verify)), verify };
  }

  it('add a passkey, sign in with it, list and remove it', async () => {
    const who = await person();
    const device = new Device(-7);
    const added = await add(who, device, { counter: 3, flags: UP | UV | AT | BE | BS });
    expect(added.options.user.id).toBe(b64(who.id.toString()));
    expect(added.options.excludeCredentials).toEqual([]);
    expect([added.status, added.body]).toEqual([200, { ok: true }]);
    const [row] = await rows(who);
    expect(row).toMatchObject({
      credentialId: b64(device.id),
      publicKey: b64(device.key),
      counter: 3,
      transports: '["internal","hybrid"]',
      deviceName: 'Phone',
      backedUp: true,
      lastUsedAt: null,
    });

    const signedIn = await signIn(who, device, { counter: 4 });
    expect(signedIn.status).toBe(200);
    expect(signedIn.body.user.id).toBe(who.id.toString());
    expect(signedIn.cookies.length).toBeGreaterThan(0);
    const [used] = await rows(who);
    expect(used!.counter).toBe(4);
    expect(used!.lastUsedAt).toBeInstanceOf(Date);

    // The session it started is as good as one from a password.
    const again = { id: who.id, token: signedIn.body.accessToken as string };
    const list = await call('GET', '', undefined, again);
    expect(list.body.passkeys).toMatchObject([
      { id: row!.id.toString(), deviceName: 'Phone', backedUp: true },
    ]);
    // The next device is told of the first.
    const next = await call('POST', '/register/options', undefined, who);
    expect(next.body.options.excludeCredentials).toEqual([
      { id: b64(device.id), transports: ['internal', 'hybrid'], type: 'public-key' },
    ]);

    const removal = { currentPassword: PASSWORD };
    expect((await call('DELETE', `/${row!.id}`, removal, who)).status).toBe(200);
    expect(await rows(who)).toHaveLength(0);
    expect((await signIn(who, device, { counter: 5 })).status).toBe(401);
  });

  it('take each answer once, and a passkey for one account only', async () => {
    const who = await person();
    const device = new Device(-8);
    const added = await add(who, device);
    expect(added.status).toBe(200);
    expect((await call('POST', '/register/verify', added.verify, who)).said).toEqual(EXPIRED);
    const other = await add(await person(), device);
    expect(other.said).toEqual([409, 'That passkey is already registered.']);

    const signedIn = await signIn(who, device);
    expect(signedIn.status).toBe(200);
    expect((await call('POST', '/login/verify', signedIn.verify)).said).toEqual(EXPIRED);
  });

  it('refuse a wrong password before the answer is used up', async () => {
    const who = await person();
    const { body } = await call('POST', '/register/options', undefined, who);
    const verify = {
      challengeId: body.challengeId,
      response: new Device(-8).create({ challenge: body.options.challenge }),
    };
    const wrong = { ...verify, currentPassword: 'no' };
    expect((await call('POST', '/register/verify', wrong, who)).status).toBe(401);
    const right = { ...verify, currentPassword: PASSWORD };
    expect((await call('POST', '/register/verify', right, who)).status).toBe(200);
  });

  it('want the second factor too, for a new passkey, when there is one', async () => {
    const [who, device] = [await person(), new Device(-7)];
    const asked = async () => (await call('GET', '', undefined, who)).body.requires2FA;
    expect(await asked()).toBe(false);
    const secret = generateSecret();
    await db
      .update(schema.users)
      .set({ totpEnabled: true, totpSecret: encryptField(secret) })
      .where(eq(schema.users.id, who.id));

    expect(await asked()).toBe(true);
    const { body } = await call('POST', '/register/options', undefined, who);
    const verify = {
      challengeId: body.challengeId,
      response: device.create({ challenge: body.options.challenge }),
      currentPassword: PASSWORD,
    };
    const code = totpCode(secret, Date.now() / 1000);
    const without = await call('POST', '/register/verify', verify, who);
    expect([without.status, without.body.error.details]).toEqual([400, { requires2FA: true }]);
    const wrong = await call('POST', '/register/verify', { ...verify, code: '12' }, who);
    expect(wrong.status).toBe(401);
    // Whoever doesn't know the password doesn't learn that there is one.
    const guess = { ...verify, currentPassword: 'no' };
    expect((await call('POST', '/register/verify', guess, who)).status).toBe(401);
    expect(await rows(who)).toEqual([]);

    expect((await call('POST', '/register/verify', { ...verify, code }, who)).status).toBe(200);
    expect((await rows(who)).length).toBe(1);
  });

  // The owner of an address that somebody else has registered gets the account
  // by a mail. It takes their passkeys away, and none may slip in behind it.
  it('let nobody in whose passkey is taken away in this moment, and add none', async () => {
    const [who, old, another] = [await person(), new Device(-8), new Device(-8)];
    expect((await add(who, old)).status).toBe(200);
    const mine = eq(schema.users.id, who.id);
    const reset = (ask: () => ReturnType<typeof call>) =>
      meanwhile(async (tx) => {
        await tx.select().from(schema.users).where(mine).for('update');
        await tx.update(schema.users).set({ passwordHash: 'another' }).where(mine);
        await tx.delete(schema.webauthnCredentials).where(eq(schema.webauthnCredentials.userId, who.id));
      }, ask);

    const signedIn = await reset(() => signIn(who, old));
    expect([signedIn.status, signedIn.cookies]).toEqual([401, []]);
    await db.update(schema.users).set({ passwordHash }).where(mine);
    const added = await reset(() => add(who, another));
    expect([added.status, await rows(who)]).toEqual([401, []]);
  });

  it('say what they always said when something is wrong, and log why', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => void lines.push(String(line)));
    const COULD_NOT = [400, 'Could not verify the passkey.'];
    const who = await person();
    const device = new Device(-7);
    const elsewhere = { client: { origin: 'https://evil.example' } };
    expect((await add(who, device, elsewhere)).said).toEqual(COULD_NOT);
    // An answer to something it wasn't asked.
    const unasked = { challenge: CHALLENGE, counter: 6 };
    expect((await add(who, device, unasked)).said).toEqual(COULD_NOT);
    expect(await rows(who)).toHaveLength(0);
    expect((await add(who, device, { counter: 5 })).status).toBe(200);

    expect((await signIn(who, device, unasked)).said).toEqual(COULD_NOT);
    expect((await signIn(who, device, { counter: 6, flags: UP })).said).toEqual(COULD_NOT);
    expect((await signIn(who, device, { counter: 5 })).said).toEqual(COULD_NOT);
    expect((await signIn(await person(), device, { counter: 6 })).said).toEqual(COULD_NOT);
    // Someone else's signature is a wrong credential, like a wrong password. So
    // is a passkey nobody knows.
    const forged = await signIn(who, device, { counter: 6, by: new Device(-7) });
    expect([forged.status, forged.body.error.code]).toEqual([401, 'INVALID_CREDENTIALS']);
    const unknown = await signIn(who, new Device(-7));
    expect([unknown.status, unknown.body.error.code]).toEqual([401, 'INVALID_CREDENTIALS']);
    // What can't be an ID isn't looked up. The database would choke on the first.
    for (const id of ['\0', '', 5, 'a b', 'A'.repeat(1365), null]) {
      const malformed = await signIn(who, device, {}, { id, rawId: id });
      expect(malformed.said, String(id)).toEqual([400, 'Malformed passkey response.']);
    }
    const [row] = await rows(who);
    expect([row!.counter, row!.lastUsedAt]).toEqual([5, null]);

    const refusals = lines.filter((line) => line.includes(' refused '));
    const said = refusals.map((line) => line.slice(line.search(/(new passkey|passkey login) /)));
    expect(said).toEqual([
      'new passkey refused {"reason":"client data: another origin"}',
      'new passkey refused {"reason":"client data: another challenge"}',
      'passkey login refused {"reason":"client data: another challenge"}',
      'passkey login refused {"reason":"authenticator data: person not checked"}',
      'passkey login refused {"reason":"authenticator data: counter not higher than last time"}',
      'passkey login refused {"reason":"response: for another account"}',
      'passkey login refused {"reason":"wrong signature"}',
    ]);
  });
});
