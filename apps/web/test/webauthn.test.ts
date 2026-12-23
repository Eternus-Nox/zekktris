/**
 * lib/webauthn, over a made-up browser: with and without the conversions that
 * newer ones have, and with a password manager's passkeys in place of its own.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startAuthentication, startRegistration } from '../src/lib/webauthn';

const bytes = (...values: number[]): ArrayBuffer => Uint8Array.from(values).buffer;
const plain = (data: BufferSource | undefined): number[] =>
  Array.from(new Uint8Array(ArrayBuffer.isView(data) ? data.buffer : data!));

// What the API sends (see its lib/webauthn).
const CREATE = {
  challenge: '-_8AAQ',
  rp: { name: 'Zekktris', id: 'chat.example' },
  user: { id: 'MTIz', name: 'ada', displayName: 'Ada L.' },
  pubKeyCredParams: [{ alg: -8, type: 'public-key' }],
  timeout: 60000,
  attestation: 'none',
  excludeCredentials: [
    { id: 'AQ', transports: ['internal'], type: 'public-key' },
    { id: 'AQI', type: 'public-key' },
  ],
  authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
  extensions: { credProps: true },
};
const GET = {
  rpId: 'chat.example',
  challenge: '-_8AAQ',
  timeout: 60000,
  userVerification: 'required',
};

type Ask = (options: { publicKey: any; signal: AbortSignal }) => Promise<unknown>;

/** Puts a browser in place that answers with `ask`, and keeps what it was asked. */
function browser(ask: Ask, passkeys: object = {}) {
  const asked: Array<Parameters<Ask>[0]> = [];
  const answer: Ask = (options) => {
    asked.push(options);
    return ask(options);
  };
  vi.stubGlobal('PublicKeyCredential', passkeys);
  vi.stubGlobal('navigator', { credentials: { create: answer, get: answer } });
  return asked;
}

/** A passkey as an older browser gives it, without toJSON. */
const made = {
  id: '-_8',
  rawId: bytes(0xfb, 0xff),
  type: 'public-key',
  response: {
    clientDataJSON: bytes(1),
    attestationObject: bytes(1, 2, 3),
    getTransports: () => ['internal', 'hybrid'],
  },
};
const MADE = {
  id: '-_8',
  rawId: '-_8',
  type: 'public-key',
  response: { clientDataJSON: 'AQ', attestationObject: 'AQID', transports: ['internal', 'hybrid'] },
};
const used = {
  id: '-_8',
  rawId: bytes(0xfb, 0xff),
  type: 'public-key',
  response: {
    clientDataJSON: bytes(1),
    authenticatorData: bytes(1, 2),
    signature: bytes(1, 2, 3, 4),
    userHandle: bytes(0x31, 0x32, 0x33) as ArrayBuffer | null,
  },
};
const USED = {
  id: '-_8',
  rawId: '-_8',
  type: 'public-key',
  response: {
    clientDataJSON: 'AQ',
    authenticatorData: 'AQI',
    signature: 'AQIDBA',
    userHandle: 'MTIz',
  },
};

/** What the API gets of it. */
const sent = async (result: Promise<unknown>): Promise<unknown> =>
  JSON.parse(JSON.stringify(await result));

afterEach(() => vi.unstubAllGlobals());

describe('passkeys in a browser that knows no JSON', () => {
  it('are made with every part in its place', async () => {
    const asked = browser(async () => made);
    expect(await sent(startRegistration(CREATE))).toStrictEqual(MADE);
    const { publicKey, signal } = asked[0]!;
    expect(plain(publicKey.challenge)).toEqual([0xfb, 0xff, 0, 1]);
    expect(plain(publicKey.user.id)).toEqual([0x31, 0x32, 0x33]);
    expect(publicKey.excludeCredentials.map((c: { id: BufferSource }) => plain(c.id))).toEqual([
      [1],
      [1, 2],
    ]);
    // The rest goes along as it is.
    expect(publicKey).toMatchObject({
      rp: CREATE.rp,
      user: { name: 'ada', displayName: 'Ada L.' },
      pubKeyCredParams: CREATE.pubKeyCredParams,
      timeout: 60000,
      attestation: 'none',
      excludeCredentials: [
        { transports: ['internal'], type: 'public-key' },
        { type: 'public-key' },
      ],
      authenticatorSelection: CREATE.authenticatorSelection,
      extensions: { credProps: true },
    });
    expect(signal.aborted).toBe(false);
  });

  it('are used with every part in its place', async () => {
    const asked = browser(async () => used);
    expect(await sent(startAuthentication(GET))).toStrictEqual(USED);
    const { challenge, ...rest } = asked[0]!.publicKey;
    expect(plain(challenge)).toEqual([0xfb, 0xff, 0, 1]);
    expect(rest).toEqual({ rpId: 'chat.example', timeout: 60000, userVerification: 'required' });
  });

  it('may lack what is not always there', async () => {
    const { getTransports: _, ...response } = made.response;
    browser(async () => ({ ...made, response }));
    const { transports: __, ...parts } = MADE.response;
    expect(await sent(startRegistration(CREATE))).toStrictEqual({ ...MADE, response: parts });

    browser(async () => ({ ...used, response: { ...used.response, userHandle: null } }));
    const { userHandle: ___, ...others } = USED.response;
    expect(await sent(startAuthentication(GET))).toStrictEqual({ ...USED, response: others });
  });

  it('keep every byte', async () => {
    const all = Uint8Array.from({ length: 1000 }, (_, i) => (i * 7) & 255);
    for (const length of [997, 998, 999, 1000]) {
      const some = all.slice(0, length);
      const text = Buffer.from(some).toString('base64url');
      const response = { ...used.response, signature: some.buffer };
      const asked = browser(async () => ({ ...used, response }));
      const result = (await sent(startAuthentication({ ...GET, challenge: text }))) as typeof USED;
      expect(result.response.signature).toBe(text);
      expect(plain(asked[0]!.publicKey.challenge)).toEqual([...some]);
    }
  });
});

describe('passkeys in a browser that knows JSON', () => {
  it('are left to it both ways', async () => {
    const passkeys = {
      parseCreationOptionsFromJSON: (json: unknown) => ({ creation: json }),
      parseRequestOptionsFromJSON: (json: unknown) => ({ request: json }),
    };
    const asked = browser(async () => ({ toJSON: () => ({ ...MADE, extra: 1 }) }), passkeys);
    expect(await startRegistration(CREATE)).toEqual({ ...MADE, extra: 1 });
    expect(await startAuthentication(GET)).toEqual({ ...MADE, extra: 1 });
    expect(asked.map((options) => options.publicKey)).toEqual([
      { creation: CREATE },
      { request: GET },
    ]);
  });

  it('are converted by hand if they are a password manager’s and only look like its own', async () => {
    const illegal = () => {
      throw new TypeError('Illegal invocation');
    };
    for (const toJSON of [
      illegal,
      () => undefined,
      () => ({}),
      () => ({ response: {} }),
      () => MADE.id,
    ]) {
      browser(async () => ({ ...made, toJSON }));
      expect(await sent(startRegistration(CREATE))).toStrictEqual(MADE);
      browser(async () => ({ ...used, toJSON }));
      expect(await sent(startAuthentication(GET))).toStrictEqual(USED);
    }
  });
});

describe('what goes wrong', () => {
  /** As the pages read it (SettingsView, AuthScreens). */
  const nameOf = (attempt: Promise<unknown>): Promise<string> =>
    attempt.then(
      () => 'nothing',
      (e: unknown) => (e instanceof Error ? e.name : ''),
    );

  it('keeps the name the browser gave it', async () => {
    // Said no or too late; ended from outside; there is one already; not this address.
    for (const name of ['NotAllowedError', 'AbortError', 'InvalidStateError', 'SecurityError']) {
      browser(() => Promise.reject(new DOMException('…', name)));
      expect(await nameOf(startRegistration(CREATE))).toBe(name);
      expect(await nameOf(startAuthentication(GET))).toBe(name);
    }
  });

  it('is worth a message if no passkey comes back', async () => {
    browser(async () => null);
    for (const attempt of [startRegistration(CREATE), startAuthentication(GET)]) {
      const name = await nameOf(attempt);
      expect(['nothing', 'NotAllowedError', 'AbortError']).not.toContain(name);
    }
  });

  it('ends an attempt when the next one starts, and only then', async () => {
    // Waits for the person until it is told to stop, like a browser.
    const waiting: Ask = ({ signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason as Error));
      });
    const asked = browser(waiting);
    const first = nameOf(startAuthentication(GET));
    const second = nameOf(startRegistration(CREATE));
    expect(await first).toBe('AbortError');
    expect(asked.map((options) => options.signal.aborted)).toEqual([true, false]);
    const third = nameOf(startAuthentication(GET));
    expect(await second).toBe('AbortError');
    expect(asked[2]!.signal.aborted).toBe(false);

    // One that is over is out of the way.
    browser(async () => used);
    expect(await nameOf(startAuthentication(GET))).toBe('nothing');
    expect(await third).toBe('AbortError');
    expect(await nameOf(startAuthentication(GET))).toBe('nothing');
  });
});
