/**
 * lib/webPush.ts, read the way a browser and a push service read it. The two
 * readers below are written from the RFCs on WebCrypto, which the module
 * doesn't use, and first have to read the RFCs' own examples. What says
 * "web-push" was recorded from version 3.6.7 of the package the module took
 * the place of.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createECDH, createHash, randomBytes, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  encryptFor,
  encryptRecord,
  generateVapidKeys,
  TOKENS_MAX,
  vapidSigner,
  webPushRequest,
  WEB_PUSH_MAX_BYTES,
} from '../src/lib/webPush';

function hasOpenssl(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const { subtle } = webcrypto;
const raw = (text: string): Buffer => Buffer.from(text, 'base64url');
const text64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');

// ── The readers ────────────────────────────────────────────────────────────

interface Browser {
  privateKey: webcrypto.JsonWebKey;
  publicKey: Buffer;
  auth: Buffer;
  /** What it hands over when it subscribes. */
  sub: { endpoint: string; p256dh: string; auth: string };
}
function browserWith(privateKey: webcrypto.JsonWebKey, auth: Buffer): Browser {
  const publicKey = Buffer.concat([Buffer.from([4]), raw(privateKey.x!), raw(privateKey.y!)]);
  const endpoint = 'https://push.example/send/1';
  return {
    privateKey,
    publicKey,
    auth,
    sub: { endpoint, p256dh: text64(publicKey), auth: text64(auth) },
  };
}
async function newBrowser(): Promise<Browser> {
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, [
    'deriveBits',
  ]);
  return browserWith(await subtle.exportKey('jwk', pair.privateKey), randomBytes(16));
}

async function hkdf(secret: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number) {
  const key = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  const how = { name: 'HKDF', hash: 'SHA-256', salt, info };
  return new Uint8Array(await subtle.deriveBits(how, key, length * 8));
}

/** What a browser makes of a message (RFC 8291 and 8188). */
async function read(body: Buffer, browser: Browser) {
  const salt = body.subarray(0, 16);
  const recordSize = body.readUInt32BE(16);
  const senderKey = body.subarray(21, 21 + body.readUInt8(20));
  const record = body.subarray(21 + senderKey.length);
  if (record.length > recordSize) throw new Error('more than one record');
  const curve = { name: 'ECDH', namedCurve: 'P-256' };
  const mine = await subtle.importKey('jwk', browser.privateKey, curve, false, ['deriveBits']);
  const theirs = await subtle.importKey('raw', senderKey, curve, false, []);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: theirs }, mine, 256);
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), browser.publicKey, senderKey]);
  const secret = await hkdf(new Uint8Array(shared), browser.auth, info, 32);
  const key = await hkdf(secret, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const iv = await hkdf(secret, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const aes = await subtle.importKey('raw', key, 'AES-GCM', false, ['decrypt']);
  const plain = Buffer.from(await subtle.decrypt({ name: 'AES-GCM', iv }, aes, record));
  // The last record ends in a 2, and in zeros after it if it was padded.
  let end = plain.length - 1;
  while (plain[end] === 0) end--;
  if (plain[end] !== 2) throw new Error('not the last record');
  return { salt, senderKey, recordSize, text: plain.toString('utf8', 0, end) };
}

/** What a push service makes of the Authorization header (RFC 8292). */
async function readToken(header: string) {
  const parts = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header);
  if (!parts) throw new Error('not a VAPID header');
  const [head, claims, signature, k] = parts.slice(1) as [string, string, string, string];
  const curve = { name: 'ECDSA', namedCurve: 'P-256' };
  const key = await subtle.importKey('raw', raw(k), curve, false, ['verify']);
  const signed = Buffer.from(`${head}.${claims}`);
  const good = await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, raw(signature), signed);
  return { good, head: raw(head).toString(), claims: raw(claims).toString(), k };
}
const audience = async (header: string): Promise<string> =>
  (JSON.parse((await readToken(header)).claims) as { aud: string }).aud;

// ── The examples ───────────────────────────────────────────────────────────

/** RFC 8291, section 5 and appendix A. */
const RFC_BROWSER = browserWith(
  {
    kty: 'EC',
    crv: 'P-256',
    x: 'JXGyvs3942BVGq8e0PTNNmwRzr5VX4m8t7GGpTM5FzE',
    y: 'aOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    d: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  },
  raw('BTBZMqHH6r4Tts7J_aSIgg'),
);
const RFC_SALT = raw('DGv6ra1nlYgDCS1FRnbzlw');
const rfcSender = () => {
  const sender = createECDH('prime256v1');
  sender.setPrivateKey(raw('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'));
  return sender;
};
const RFC_TEXT = 'When I grow up, I want to be a watermelon';
const RFC_HEADER =
  'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIg' +
  'Dll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8';
const RFC_CIPHERTEXT =
  '8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ';
const RFC_BODY = Buffer.concat([raw(RFC_HEADER), raw(RFC_CIPHERTEXT)]);

/** RFC 8292, section 2.4. */
const RFC_TOKEN =
  'vapid t=eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiJ9.eyJhdWQiOiJodHRwczovL3B1c2guZXhhbXBsZS5uZXQiLCJl' +
  'eHAiOjE0NTM1MjM3NjgsInN1YiI6Im1haWx0bzpwdXNoQGV4YW1wbGUuY29tIn0.i3CYb7t4xfxCDquptFOepC9GAu_HL' +
  'GkMlMuCGSK2rpiUfnK9ojFwDXb1JrErtmysazNjjvW2L9OkSSHzvoD1oA, k=BA1Hxzyi1RUM1b5wjxsn7nGxAszw2u61' +
  'm164i3MrAIxHF6YK5h4SDYic-dRuU_RCPCfA5aq9ojSwk5Y2EmClBPs';

/** The key pair in the documentation of web-push. */
const PUBLIC =
  'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U';
const PRIVATE = 'UUxI4O8-FbRouAevSmBQ6o18hgE4nSG3qwvJTfKc-ls';
const CONTACT = 'mailto:ops@example.com';

/** What the clock says in the tests that care. */
const NOON = Date.UTC(2026, 11, 22, 12);
const HOUR = 60 * 60_000;
afterEach(() => void vi.useRealTimers());

describe('the readers this file checks with', () => {
  it('read the examples of the RFCs, and nothing that was changed on the way', async () => {
    expect(await read(RFC_BODY, RFC_BROWSER)).toMatchObject({ text: RFC_TEXT, recordSize: 4096 });
    for (const at of [0, 30, 90, RFC_BODY.length - 1]) {
      const changed = Buffer.from(RFC_BODY);
      changed[at]! ^= 1;
      await expect(read(changed, RFC_BROWSER)).rejects.toThrow();
    }
    expect(await readToken(RFC_TOKEN)).toMatchObject({
      good: true,
      claims: '{"aud":"https://push.example.net","exp":1453523768,"sub":"mailto:push@example.com"}',
    });
    expect((await readToken(RFC_TOKEN.replace('GkMlMuC', 'GkMlMuD'))).good).toBe(false);
  });
});

describe('encrypting a notification for one browser', () => {
  it('gives the bytes of the examples in RFC 8188 and RFC 8291', () => {
    // RFC 8188, 3.1: a key without a name.
    const [key, salt] = [raw('yqdlZ-tYemfogSmv7Ws5PQ'), raw('I1BsxtFttlv3u_Oo94xnmw')];
    expect(text64(encryptRecord(Buffer.from('I am the walrus'), key, salt, Buffer.alloc(0)))).toBe(
      'I1BsxtFttlv3u_Oo94xnmwAAEAAA-NAVub2qFgBEuQKRapoZu-IxkIva3MEB1PD-ly8Thjg',
    );
    const body = encryptFor(RFC_BROWSER.sub, Buffer.from(RFC_TEXT), rfcSender(), RFC_SALT);
    expect(text64(body.subarray(0, 86))).toBe(RFC_HEADER);
    expect(text64(body.subarray(86))).toBe(RFC_CIPHERTEXT);
  });

  it('gives the bytes web-push gave', () => {
    const encrypt = (text: string) =>
      encryptFor(RFC_BROWSER.sub, Buffer.from(text), rfcSender(), RFC_SALT);
    expect(text64(encrypt('{"title":"Ari","body":"漢字 😀"}').subarray(86))).toBe(
      '3t3PXBa-_zQbnpL8EPgJHf9q4Kz5D0hPWTH90Xb6YLQMPxwlQX6fBtvVVtnWEG9WrfKduoY',
    );
    const longest = encrypt('x'.repeat(3993));
    expect(longest).toHaveLength(4096);
    expect(createHash('sha256').update(longest).digest('base64url')).toBe(
      'g9DCkzuVnNTLCOg365AVwb-dbwNVLsgOJH6tkK7Z25M',
    );
  });

  it('can be read by that browser, whatever the text, and by no other', async () => {
    const vapid = vapidSigner(CONTACT, PUBLIC, PRIVATE);
    const [browser, other] = [await newBrowser(), await newBrowser()];
    const long = 'x'.repeat(WEB_PUSH_MAX_BYTES);
    for (const text of [
      'a',
      '{"body":"漢字 😀 \\u0001"}',
      'ends in \u0002\u0000\u0000',
      '',
      long,
    ]) {
      const { body } = webPushRequest(vapid, browser.sub, text);
      expect(await read(body, browser)).toMatchObject({ text, recordSize: 4096 });
      await expect(read(body, other)).rejects.toThrow();
      // Its public key is no secret, `auth` is.
      await expect(read(body, { ...browser, auth: other.auth })).rejects.toThrow();
    }
  });

  it('takes a new key and a new salt for every message', async () => {
    const vapid = vapidSigner(CONTACT, PUBLIC, PRIVATE);
    const browser = await newBrowser();
    const messages = await Promise.all(
      Array.from({ length: 20 }, () =>
        read(webPushRequest(vapid, browser.sub, 'Hi').body, browser),
      ),
    );
    expect(new Set(messages.map((m) => text64(m.salt))).size).toBe(20);
    expect(new Set(messages.map((m) => text64(m.senderKey))).size).toBe(20);
  });

  it('takes 3993 bytes of text, for a body of 4096, and not one more', async () => {
    const vapid = vapidSigner(CONTACT, PUBLIC, PRIVATE);
    const { sub } = await newBrowser();
    expect(WEB_PUSH_MAX_BYTES).toBe(3993);
    expect(webPushRequest(vapid, sub, 'x'.repeat(3993)).body).toHaveLength(4096);
    // 1331 characters of 3 bytes each make 3993.
    expect(webPushRequest(vapid, sub, '漢'.repeat(1331)).body).toHaveLength(4096);
    for (const text of ['x'.repeat(3994), `${'漢'.repeat(1331)}x`]) {
      expect(() => webPushRequest(vapid, sub, text)).toThrow(
        expect.objectContaining({ name: 'MessageTooLong' }),
      );
    }
  });

  it('reads keys as browsers write them, and as plain base64', async () => {
    const vapid = vapidSigner(CONTACT, PUBLIC, PRIVATE);
    for (let i = 0; i < 20; i++) {
      const browser = await newBrowser();
      const plain = {
        ...browser.sub,
        p256dh: browser.publicKey.toString('base64'),
        auth: browser.auth.toString('base64'),
      };
      expect(plain.p256dh.endsWith('=') && plain.auth.endsWith('==')).toBe(true);
      expect(await read(webPushRequest(vapid, plain, 'Hi').body, browser)).toMatchObject({
        text: 'Hi',
      });
    }
  });

  it('refuses keys no browser has, and says so without them', async () => {
    const vapid = vapidSigner(CONTACT, PUBLIC, PRIVATE);
    const { sub, publicKey: point, auth } = await newBrowser();
    const from = (first: number, rest: Buffer) =>
      text64(Buffer.concat([Buffer.from([first]), rest]));
    const offCurve = Buffer.from(point);
    offCurve[64]! ^= 1;
    const bad = [
      { p256dh: '' },
      { p256dh: 'p256dh-key' },
      { p256dh: text64(offCurve) },
      { p256dh: from(4, Buffer.alloc(64)) }, // 0, 0
      { p256dh: from(4, Buffer.concat([Buffer.alloc(32, 255), point.subarray(33)])) }, // past the field
      { p256dh: from(6 + (point[64]! % 2), point.subarray(1)) }, // the same point, in another form
      { p256dh: from(2 + (point[64]! % 2), point.subarray(1, 33)) }, // and in a shorter one
      { p256dh: text64(Buffer.alloc(1)) }, // the point at infinity
      { p256dh: text64(point.subarray(0, 64)) },
      { p256dh: text64(Buffer.concat([point, Buffer.alloc(1)])) },
      { p256dh: `${sub.p256dh}\n` },
      { p256dh: `${sub.p256dh.slice(0, 9)}!${sub.p256dh.slice(9)}` },
      { auth: '' },
      { auth: 'auth-secret' },
      { auth: text64(auth.subarray(1)) },
      { auth: text64(Buffer.concat([auth, Buffer.alloc(1)])) },
      { auth: `${sub.auth} ` },
    ];
    for (const key of bad) {
      let thrown: unknown;
      try {
        webPushRequest(vapid, { ...sub, ...key }, 'Hi');
      } catch (err) {
        thrown = err;
      }
      expect(thrown, JSON.stringify(key)).toMatchObject({ name: 'BadSubscription' });
      const said = String((thrown as Error).stack);
      for (const secret of [sub.endpoint, sub.p256dh, sub.auth, ...Object.values(key)]) {
        if (secret.length > 8) expect(said).not.toContain(secret);
      }
    }
  });
});

describe('saying which server a notification comes from', () => {
  it('names the push service, the end and the contact, signed with the server’s key', async () => {
    vi.useFakeTimers({ now: NOON + 999, toFake: ['Date'] });
    const header = vapidSigner(CONTACT, PUBLIC, PRIVATE)('https://push.example');
    expect(await readToken(header)).toEqual({
      good: true,
      head: '{"typ":"JWT","alg":"ES256"}',
      claims: `{"aud":"https://push.example","exp":${(NOON + 12 * HOUR) / 1000},"sub":"${CONTACT}"}`,
      k: PUBLIC,
    });
  });

  it('makes the request web-push made, but for the signature', async () => {
    vi.useFakeTimers({ now: 1797962400500, toFake: ['Date'] });
    const recorded =
      'vapid t=eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiJ9.eyJhdWQiOiJodHRwczovL3B1c2guZXhhbXBsZTo4NDQzIiwi' +
      'ZXhwIjoxNzk4MDA1NjAwLCJzdWIiOiJtYWlsdG86b3BzQGV4YW1wbGUuY29tIn0.upl155Tcsz-kaQrBA05ejKmxc-qd-' +
      '3KUDF59JEvYQaemy2tV3_H2ntkPiOAnFLlZR7UvaAuTOk9eMHpnpZBo3A, k=BEl62iUYgUivxIkv69yViEuiBIa-Ib9-' +
      'SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U';
    const sub = { ...RFC_BROWSER.sub, endpoint: 'https://push.example:8443/send/1?a=b' };
    const { headers } = webPushRequest(vapidSigner(CONTACT, PUBLIC, PRIVATE), sub, 'hi');
    const { Authorization, ...rest } = headers;
    expect(rest).toEqual({
      TTL: '2419200',
      Urgency: 'normal',
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'aes128gcm',
    });
    const unsigned = (header: string) => header.replace(/\.[\w-]+, /, '. ');
    expect(unsigned(Authorization!)).toBe(unsigned(recorded));
    expect((await readToken(Authorization!)).good).toBe(true);
    expect((await readToken(recorded)).good).toBe(true);
  });

  // web-push read an address in its own way, postPublic in another. For the
  // second of these the token was one for Google's push service, and it went
  // to evil.example.
  it('names the host the message goes to, however its address is written', async () => {
    const vapid = vapidSigner(CONTACT, PUBLIC, PRIVATE);
    const { sub } = await newBrowser();
    for (const [endpoint, origin] of [
      ['https://fcm.googleapis.com/fcm/send/a:b?c#d', 'https://fcm.googleapis.com'],
      ['https://fcm.googleapis.com%2eevil.example/a', 'https://fcm.googleapis.com.evil.example'],
      ['https://fcm.googleapis.com;evil.example/a', 'https://fcm.googleapis.com;evil.example'],
      ['https://fcm.googleapis.com@evil.example/a', 'https://evil.example'],
      ['https://evil.example\\@fcm.googleapis.com/a', 'https://evil.example'],
      ['https://PUSH.example:443/a', 'https://push.example'],
      ['https://push.example:8443/a', 'https://push.example:8443'],
    ] as const) {
      const { headers } = webPushRequest(vapid, { ...sub, endpoint }, 'Hi');
      expect(await audience(headers.Authorization!)).toBe(origin);
      expect(new URL(endpoint).origin).toBe(origin); // where postPublic goes
    }
    for (const endpoint of [
      'http://push.example/a',
      'ftp://push.example/a',
      'data:,a',
      'push.example',
      '',
    ]) {
      expect(() => webPushRequest(vapid, { ...sub, endpoint }, 'Hi')).toThrow(
        expect.objectContaining({ name: 'BadSubscription' }),
      );
    }
  });

  it('signs once an hour for each push service', async () => {
    vi.useFakeTimers({ now: NOON, toFake: ['Date'] });
    const vapid = vapidSigner(CONTACT, PUBLIC, PRIVATE);
    const [google, apple] = ['https://fcm.googleapis.com', 'https://web.push.apple.com'];
    const first = vapid(google);
    expect(await audience(vapid(apple))).toBe(apple);
    vi.setSystemTime(NOON + HOUR - 1);
    expect(vapid(google)).toBe(first);
    vi.setSystemTime(NOON + HOUR);
    const second = vapid(google);
    expect(second).not.toBe(first);
    expect((await readToken(second)).claims).toContain(`"exp":${(NOON + 13 * HOUR) / 1000},`);
    // The clock was wrong and is put right: that token would last too long.
    vi.setSystemTime(NOON - 24 * HOUR);
    expect((await readToken(vapid(google))).claims).toContain(
      `"exp":${(NOON - 12 * HOUR) / 1000},`,
    );
    // Another key pair signs for itself.
    const other = generateVapidKeys();
    expect(vapidSigner(CONTACT, other.publicKey, other.privateKey)(google)).toContain(
      other.publicKey,
    );
  });

  it('remembers only so many of them', () => {
    vi.useFakeTimers({ now: NOON, toFake: ['Date'] });
    const vapid = vapidSigner(CONTACT, PUBLIC, PRIVATE);
    const first = vapid('https://push.example');
    for (let i = 1; i < TOKENS_MAX; i++) vapid(`https://push-${i}.example`);
    expect(vapid('https://push.example')).toBe(first);
    vapid('https://one-more.example');
    expect(vapid('https://push.example')).not.toBe(first);
  });
});

describe('the server’s key pair', () => {
  const working = async (publicKey: string, privateKey: string) =>
    (await readToken(vapidSigner(CONTACT, publicKey, privateKey)('https://push.example'))).good;

  it('is taken in the forms web-push took it, and left as it is written', async () => {
    expect(await working(PUBLIC, PRIVATE)).toBe(true);
    // The last character holds two bits that belong to no byte.
    for (const [publicKey, privateKey] of [
      [PUBLIC.replace(/U$/, 'V'), PRIVATE],
      [PUBLIC, PRIVATE.replace(/s$/, 'v')],
    ] as const) {
      expect(raw(publicKey)).toEqual(raw(PUBLIC));
      expect(raw(privateKey)).toEqual(raw(PRIVATE));
      expect(await working(publicKey, privateKey)).toBe(true);
      // The browsers were given it like this.
      expect(vapidSigner(CONTACT, publicKey, privateKey)('https://push.example')).toMatch(
        new RegExp(`, k=${publicKey}$`),
      );
    }
  });

  it('is refused if it isn’t one, without a word of it', () => {
    const wrong = (key: string) => [
      '',
      `${key}=`,
      ` ${key}`,
      `${key}\n`,
      `"${key}"`,
      key.slice(1),
      `${key}A`,
      `${key.slice(0, 9)}+${key.slice(10)}`,
      raw(key).toString('hex'),
    ];
    const none = 'A'.repeat(43); // 0 is no private key
    const order = text64(
      Buffer.from('ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551', 'hex'),
    );
    const pairs = [
      ...wrong(PUBLIC).map((key) => [key, PRIVATE]),
      ...[...wrong(PRIVATE), none, order].map((key) => [PUBLIC, key]),
    ] as Array<[string, string]>;
    for (const [publicKey, privateKey] of pairs) {
      let said = '';
      try {
        vapidSigner(CONTACT, publicKey, privateKey);
      } catch (err) {
        said = String((err as Error).stack);
      }
      expect(said, `${publicKey} ${privateKey}`).toMatch(/key/i);
      if (publicKey) expect(said).not.toContain(publicKey.trim());
      if (privateKey) expect(said).not.toContain(privateKey.trim());
    }
  });

  // One private key in 256 starts with a zero, and so does one x and one y.
  it('comes out whole every time a new one is made', async () => {
    const made = Array.from({ length: 1000 }, () => generateVapidKeys());
    for (const { publicKey, privateKey } of made) {
      expect(publicKey).toMatch(/^B[\w-]{86}$/);
      expect(privateKey).toMatch(/^[\w-]{43}$/);
    }
    const zero = made.find(({ privateKey }) => raw(privateKey)[0] === 0);
    for (const { publicKey, privateKey } of [made[0]!, made[1]!, zero ?? made[2]!]) {
      expect(await working(publicKey, privateKey)).toBe(true);
    }
    expect(new Set(made.map((pair) => pair.privateKey)).size).toBe(1000);
  });

  it('can be made by hand with scripts/vapid-keys.ts, on a server that has nothing set', async () => {
    const run = spawnSync(process.execPath, ['--import', '@zekktris/tsconfig/run', 'scripts/vapid-keys.ts'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { PATH: process.env.PATH },
      encoding: 'utf8',
    });
    expect(run.status).toBe(0);
    const lines = /^VAPID_PUBLIC_KEY=([\w-]+)\nVAPID_PRIVATE_KEY=([\w-]+)\n$/.exec(run.stdout);
    expect(await working(lines![1]!, lines![2]!)).toBe(true);
  });

  // install.sh runs where there is no Node, so it cuts a pair out of what
  // openssl prints. Its own lines, so that this can't fall behind them.
  it.runIf(hasOpenssl())('can be made by install.sh', async () => {
    const installer = readFileSync(new URL('../../../install.sh', import.meta.url), 'utf8');
    const lines = /^if \[\[ -z "\$\(env_get VAPID_PUBLIC_KEY\)".*\n([\s\S]*?)^fi$/m.exec(
      installer,
    )![1]!;
    const around = 'set -eu; env_set() { echo "$1=$2"; }; ok() { :; }; warn() { echo "$1"; };';
    for (let i = 0; i < 5; i++) {
      const printed = execFileSync('bash', ['-c', `${around}\n${lines}`], { encoding: 'utf8' });
      const pair = /^VAPID_PRIVATE_KEY=([\w-]+)\nVAPID_PUBLIC_KEY=([\w-]+)\n$/.exec(printed);
      expect(pair, printed).not.toBeNull();
      expect(await working(pair![2]!, pair![1]!)).toBe(true);
    }
  });
});
