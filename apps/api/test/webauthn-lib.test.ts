/**
 * Passkeys: lib/cbor, lib/cose, lib/webauthn and the routes that use them.
 *
 * The known answers come from the standards, and from Chrome with its virtual
 * devices (helpers/passkeyAnswers). Everything else is made by the device in
 * software (helpers/passkeyDevice), which writes its own CBOR.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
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
import {
  AT, b64, BE, BS, CHALLENGE, coseMap, Device, ED, hex, map, numbers, oddKey, sha256, toCbor, unb64, UP, USER, UV, withPart, wrongToAdd, wrongToSignIn,
  type Said,
} from './helpers/passkeyDevice';
import { CBOR_EXAMPLES, CBOR_REFUSED, CHROME, SIGNATURES, W3C } from './helpers/passkeyAnswers';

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


// ── Devices in software ─────────────────────────────────────────────────────

const es256 = new Device(-7);
const eddsa = new Device(-8);
const rs256 = new Device(-257);
const DEVICES = [es256, eddsa, rs256];

// ── CBOR ────────────────────────────────────────────────────────────────────

describe('CBOR', () => {
  it('reads the examples of RFC 8949', () => {
    for (const [bytes, value] of CBOR_EXAMPLES) {
      expect(decodeCbor(hex(bytes)), bytes).toEqual(value);
      expect(toCbor(value), bytes).toEqual(hex(bytes));
      // From the middle of something longer, and where that goes on.
      const inside = readCbor(hex(`ffff${bytes}ffff`), 2);
      expect(inside, bytes).toEqual({ value, end: 2 + bytes.length / 2 });
    }
  });

  it('refuses the rest, each for its reason', () => {
    for (const [list, reason] of Object.entries(CBOR_REFUSED)) {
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
    for (const [cose, data, signature] of SIGNATURES) {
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
  const changed = (device: Device, ...changes: Array<[number, Cbor | null]>): string =>
    outcome(() => readCoseKey(oddKey(device, changes)));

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
  it('for a new passkey are what every app has been getting, and ask for a check of the person', () => {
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
        userVerification: 'required',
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

  const signed = es256.create({}, true);

  it('is refused if one thing about it is wrong', () => {
    for (const [what, message, reason] of wrongToAdd(es256)) {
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
      const register = () => verifyRegistration(withPart(signed, 'attestationObject', text), CHALLENGE);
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
      verifyRegistration(withPart(signed, 'transports', names), CHALLENGE).transports;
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
    for (const [what, message, reason] of wrongToSignIn(d)) {
      expectOf(() => verifyAuthentication(message, CHALLENGE, d.stored()), what).toBe(reason);
    }
    const spoilt = { ...d.stored(), publicKey: b64(d.key.subarray(1)) };
    expectOf(() => verifyAuthentication(right, CHALLENGE, spoilt)).toMatch(/^CBOR/);
    // The account need not be named.
    for (const none of [undefined, null, '']) {
      const message = withPart(right, 'userHandle', none);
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
