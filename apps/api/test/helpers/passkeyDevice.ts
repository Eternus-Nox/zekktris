/** A device with a passkey, in software: what it sends, right or wrong. */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { decodeCbor, type Cbor } from '../../src/lib/cbor';

export const hex = (text: string): Buffer => Buffer.from(text, 'hex');
export const b64 = (bytes: Buffer | string): string => Buffer.from(bytes).toString('base64url');
export const unb64 = (text: string): Buffer => Buffer.from(text, 'base64url');
export const sha256 = (data: Buffer | string): Buffer => createHash('sha256').update(data).digest();

export type Label = number | string;
export type Labels = Map<Label, Cbor>;
export const map = (...entries: Array<[Label, Cbor]>): Labels => new Map(entries);

export function toCbor(item: Cbor): Buffer {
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

export const [UP, UV, BE, BS, AT, ED] = [0x01, 0x04, 0x08, 0x10, 0x40, 0x80] as const;

export type Alg = -7 | -8 | -257;
function newKeys(alg: Alg): { publicKey: KeyObject; privateKey: KeyObject } {
  if (alg === -7) return generateKeyPairSync('ec', { namedCurve: 'P-256' });
  if (alg === -8) return generateKeyPairSync('ed25519');
  return generateKeyPairSync('rsa', { modulusLength: 2048 });
}

export function coseMap(alg: number, publicKey: KeyObject): Labels {
  const { x, y, n, e } = publicKey.export({ format: 'jwk' });
  if (n && e) return map([1, 3], [3, alg], [-1, unb64(n)], [-2, unb64(e)]);
  if (y) return map([1, 2], [3, alg], [-1, 1], [-2, unb64(x!)], [-3, unb64(y)]);
  return map([1, 1], [3, alg], [-1, 6], [-2, unb64(x!)]);
}

export const CHALLENGE = b64(Buffer.alloc(32, 0xc5));
export const USER = 1234567890123456789n;

/** What a message says other than the right thing. */
export interface Said {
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

interface Message {
  id: string;
  rawId: string;
  type: string;
  response: Record<string, unknown>;
  clientExtensionResults: object;
}
/** The same message with one of its parts exchanged. */
export const withPart = (message: Message, name: string, value: unknown): Message => ({
  ...message,
  response: { ...message.response, [name]: value },
});

export class Device {
  readonly alg: Alg;
  readonly id: Buffer;
  readonly keys: ReturnType<typeof newKeys>;
  /** The site its passkey is for, and the account there. */
  host = 'chat.example';
  user = USER;
  constructor(alg: Alg, id: Buffer = randomBytes(32)) {
    this.alg = alg;
    this.id = id;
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
      origin: `https://${this.host}`,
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
        sha256(said.rpId ?? this.host),
        Buffer.from([said.flags ?? usual]),
        counter,
        passkey,
        said.extensions ?? Buffer.alloc(0),
      ]);
    const signature = (said.by ?? this).sign(Buffer.concat([authData, sha256(clientData)]));
    return { clientData, authData, signature };
  }
  private message(response: Record<string, unknown>): Message {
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
      userHandle: b64(this.user.toString()),
    });
  }
  /** Its row in the table. */
  stored(counter = 0) {
    return { userId: this.user, credentialId: b64(this.id), publicKey: b64(this.key), counter };
  }
}

/** What is wrong, what is sent, and the reason that goes into the log. */
type Wrong = [what: string, message: unknown, reason: string];

/** New passkeys, each with one thing wrong about it. */
export function wrongToAdd(d: Device): Wrong[] {
  // One that signs for itself, to take apart.
  const signed = d.create({}, true);
  const object = decodeCbor(unb64(signed.response.attestationObject as string)) as Labels;
  const authData = object.get('authData') as Buffer;
  const statement = object.get('attStmt') as Labels;
  const withObject = (...entries: Array<[Label, Cbor]>) =>
    withPart(signed, 'attestationObject', b64(toCbor(map(...entries))));
  const [fmt, attStmt, data] = [...object] as Array<[Label, Cbor]>;
  const longer = Buffer.concat([toCbor(object), hex('00')]);
  const other = b64(Buffer.alloc(32, 1));
  // prettier-ignore
  return [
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
    ['an array', withPart(signed, 'attestationObject', 'gA'), 'attestation: not a map'],
    ['a byte after it', withPart(signed, 'attestationObject', b64(longer)), 'CBOR: bytes after the end'],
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
}

/** Sign-ins, each with one thing wrong about it. */
export function wrongToSignIn(d: Device, another = new Device(-7)): Wrong[] {
  const right = d.get();
  const authData = unb64(right.response.authenticatorData as string);
  // prettier-ignore
  return [
    ['someone else’s challenge', d.get({ challenge: b64(Buffer.alloc(32)) }), 'client data: another challenge'],
    ['a registration', d.get({ client: { type: 'webauthn.create' } }), 'client data: for something else'],
    ['another origin', d.get({ client: { origin: 'https://evil.example' } }), 'client data: another origin'],
    ['in a frame', d.get({ client: { crossOrigin: true } }), 'client data: inside another site'],
    ['another rpID', d.get({ rpId: 'evil.example' }), 'authenticator data: another site'],
    ['nobody there', d.get({ flags: UV }), 'authenticator data: nobody present'],
    ['nobody checked', d.get({ flags: UP }), 'authenticator data: person not checked'],
    ['a byte after it', d.get({ authData: Buffer.concat([authData, hex('00')]) }), 'authenticator data: bytes after the end'],
    ['another account', withPart(right, 'userHandle', b64(`${d.user - 1n}`)), 'response: for another account'],
    ['a number for the account', withPart(right, 'userHandle', Number(d.user)), 'response: part missing or too long'],
    ['no signature', withPart(right, 'signature', undefined), 'response: part missing or too long'],
    ['no authenticator data', withPart(right, 'authenticatorData', ''), 'authenticator data: cut short'],
    ['another passkey', another.get(), 'response: ID of another passkey'],
  ];
}

/** What a key may not be, and some things that it may. Each on top of a right one. */
// prettier-ignore
export const ODD_KEYS: Array<[Alg, Array<[number, Cbor | null]>]> = [
  ...[-35, -36, -37, -47, -258, -65535, 7, null].flatMap((alg): typeof ODD_KEYS => [[-8, [[3, alg]]], [-7, [[3, alg]]]]),
  [-7, [[3, -8]]], [-8, [[3, -7]]], [-257, [[3, -7]]], [-7, [[3, 'ES256']]],
  ...[1, 2, 3, null].flatMap((kind): typeof ODD_KEYS => [[-8, [[1, kind]]], [-7, [[1, kind]]], [-257, [[1, kind]]]]),
  ...[1, 2, 3, 4, 6, 7, 8].flatMap((curve): typeof ODD_KEYS => [[-8, [[-1, curve]]], [-7, [[-1, curve]]]]),
  [-8, [[1, 'OKP'], [-1, 'Ed25519']]], [-7, [[2, hex('0102')], [4, [2]], [-4, true]]],
  ...[Buffer.alloc(31, 1), Buffer.alloc(33, 1), 'x', 4_000_000_000, true, null].flatMap((part): typeof ODD_KEYS => [[-8, [[-2, part]]], [-7, [[-2, part]]], [-7, [[-3, part]]], [-257, [[-1, part]]], [-257, [[-2, part]]]]),
  // P-256: no point, x = 0, and the same one written as p.
  [-7, [[-2, Buffer.alloc(32, 1)]]],
  ...['00'.repeat(32), 'ffffffff00000001000000000000000000000000ffffffffffffffffffffffff'].map((x): typeof ODD_KEYS[0] => [-7, [[-2, hex(x)], [-3, hex('66485c780e2f83d72433bd5d84a06bb6541c2af31dae871728bf856a174f93f4')]]]),
  // Ed25519: y = 3, which is one, and as 3 + p; y = 2, which isn't; and those of small order, with both signs of x.
  ...[
    '03', `f0${'ff'.repeat(30)}7f`, '02', '01', `01${'00'.repeat(30)}80`, '00', `00${'00'.repeat(30)}80`, `ec${'ff'.repeat(30)}7f`, `ec${'ff'.repeat(31)}`, 'ff'.repeat(32),
    '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05', '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85',
    'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a', 'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa',
  ].map((y): typeof ODD_KEYS[0] => [-8, [[-2, hex(y.padEnd(64, '0'))]]]),
  // RSA: another exponent, too long, too short in truth, even, with a zero in front.
  [-257, [[-2, hex('010003')]]], [-257, [[-2, hex('000003')]]],
  ...[Buffer.alloc(512, 0xff), Buffer.alloc(513, 0xff), Buffer.alloc(256), Buffer.alloc(256, 0x7f), Buffer.alloc(256, 0x80), Buffer.concat([hex('00'), Buffer.alloc(256, 0xff)]), Buffer.alloc(300, 0xfe)].map((n): typeof ODD_KEYS[0] => [-257, [[-1, n]]]),
];

/** The device's key with these changes in it. */
export function oddKey({ alg, keys }: Device, changes: Array<[number, Cbor | null]>): Buffer {
  const key = coseMap(alg, keys.publicKey);
  for (const [label, value] of changes) {
    if (value === null) key.delete(label);
    else key.set(label, value);
  }
  return toCbor(key);
}

/** Random numbers, the same ones for the same seed. */
export function numbers(seed: number) {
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
