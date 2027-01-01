// What Node says of passkeys, right ones and wrong ones, for the tests of crates/zk-accounts/src/areas/passkeys.
// In apps/api, with DATABASE_URL, JWT_SECRET and JWT_REFRESH_SECRET:
//   node --import @zekktris/tsconfig/run ../../rust/tools/passkey-vectors.mjs ../../rust/crates/zk-accounts/tests/vectors/passkeys.json
// The keys are new ones each time.
import { constants, generateKeyPairSync, privateEncrypt, sign } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const api = (file) => import(new URL(`../../apps/api/${file}`, import.meta.url).href);
const { env } = await api('src/env.ts');
const { decodeCbor, readCbor } = await api('src/lib/cbor.ts');
const { readCoseKey, verifySignature } = await api('src/lib/cose.ts');
const d = await api('test/helpers/passkeyDevice.ts');
const known = await api('test/helpers/passkeyAnswers.ts');
const { AT, b64, BE, BS, CHALLENGE, coseMap, Device, ED, hex, map, toCbor, unb64, UP, USER, UV, withPart } = d;

/** The module as it is on a server with this address. */
async function onSite(address) {
  env.PUBLIC_URL = address;
  return import(`${new URL('../../apps/api/src/lib/webauthn.ts', import.meta.url).href}?${encodeURIComponent(address)}`);
}

/** What comes of it, or why not. Where Node's own words come through, ours stand for them. */
function outcome(attempt) {
  try {
    return attempt();
  } catch ({ message }) {
    if (message.startsWith('The encoded data was not valid')) return 'CBOR: not UTF-8';
    return message === 'Invalid JWK EC key' ? 'COSE key: not a point to use' : message;
  }
}

// ── CBOR ────────────────────────────────────────────────────────────────────

const shown = (item) => {
  if (typeof item === 'number') return item;
  if (Buffer.isBuffer(item)) return { bytes: item.toString('hex') };
  if (typeof item === 'string') return { text: item };
  return item instanceof Map ? { map: [...item].map(([key, value]) => [typeof key === 'number' ? key : { text: key }, shown(value)]) } : null;
};
const read = (bytes) =>
  outcome(() => {
    const { value, end } = readCbor(bytes);
    return { item: shown(value), end };
  });
const r = d.numbers(3);
const texts = [
  ...known.CBOR_EXAMPLES.map(([bytes]) => bytes), ...Object.keys(known.CBOR_REFUSED).flatMap((list) => list.split(' ')),
  '', '0000', '61ff', '62c328', '63eda080', 'a162c32801', '8181818100', 'a101a101a101a10102', `9864${'00'.repeat(100)}`, `b864${Array.from({ length: 100 }, (_, i) => toCbor(i).toString('hex') + '00').join('')}`,
  ...Array.from({ length: 800 }, () => r.bytes(1 + r.below(20)).toString('hex')),
];
const cbor = texts.map((bytes) => [bytes, read(hex(bytes))]);

// ── Keys ────────────────────────────────────────────────────────────────────

const taken = (key) => outcome(() => readCoseKey(key) && 'taken');
const [es256, eddsa, rs256] = [-7, -8, -257].map((alg) => new Device(alg));
const devices = [es256, eddsa, rs256];
const rsa = (modulusLength, publicExponent = 65537) => toCbor(coseMap(-257, generateKeyPairSync('rsa', { modulusLength, publicExponent }).publicKey));
const keys = [
  ...devices.map((device) => device.key), ...d.ODD_KEYS.map(([alg, changes]) => d.oddKey(devices.find((device) => device.alg === alg), changes)),
  rsa(3072), rsa(4096), rsa(2047), rsa(2048, 3), toCbor([1, 2]), toCbor('x'), Buffer.concat([es256.key, hex('00')]), es256.key.subarray(1), es256.key.subarray(0, -1), hex(''),
].map((key) => [b64(key), taken(key)]);

const P = 2n ** 255n - 19n;
const low = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex').reverse();
const heights = [
  ...Array.from({ length: 60 }, (_, i) => BigInt(i)), ...Array.from({ length: 60 }, (_, i) => P - 30n + BigInt(i)).filter((n) => n < 2n ** 255n), 2n ** 255n - 1n,
  ...Array.from({ length: 20 }, (_, i) => 2n ** BigInt(64 * (1 + (i % 3)) - 2 + i % 5) - BigInt(i % 2)),
].flatMap((n) => [low(n), low(n + 2n ** 255n)]);
const points = { on: [], off: [] };
for (const y of [...heights, ...Array.from({ length: 400 }, () => r.bytes(32)), ...Array.from({ length: 40 }, () => coseMap(-8, new Device(-8).keys.publicKey).get(-2))]) {
  points[taken(toCbor(map([1, 1], [3, -8], [-1, 6], [-2, y]))) === 'taken' ? 'on' : 'off'].push(b64(y));
}

// ── Signatures ──────────────────────────────────────────────────────────────

const data = Buffer.from('what is signed');
const other = Buffer.from('something else');
// Until both halves have a zero in front.
let der = es256.sign(data);
while (der.length !== 72) der = es256.sign(data);
const [rPart, sPart] = [der.subarray(5, 37), der.subarray(40)];
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const big = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
/** As good as the other: with the order of the curve less its second half. */
const mirrored = big(N - BigInt(`0x${sPart.toString('hex')}`));
const inDer = (...numbers) => {
  const parts = numbers.flatMap((n) => {
    let at = 0;
    while (n[at] === 0 && n[at + 1] < 0x80) at++;
    const least = n[at] < 0x80 ? n.subarray(at) : Buffer.concat([hex('00'), n.subarray(at)]);
    return [Buffer.from([2, least.length]), least];
  });
  const all = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([0x30, all.length]), all]);
};
const L = 2n ** 252n + 27742317777372353535851937790883648493n;
const ed = eddsa.sign(data);
const s = BigInt(`0x${Buffer.from(ed.subarray(32)).reverse().toString('hex')}`);
const RSA = rs256.keys.privateKey;
const rsaSigned = rs256.sign(data);
const withZero = d.oddKey(rs256, [[-1, Buffer.concat([hex('00'), coseMap(-257, rs256.keys.publicKey).get(-1)])]]);
const tried = [
  ...devices.flatMap((device) => {
    const signature = device.sign(data);
    const changed = Buffer.from(signature);
    changed[changed.length - 1] ^= 1;
    const wrong = [
      changed, signature.subarray(1), signature.subarray(0, -1), Buffer.concat([signature, hex('00')]), Buffer.concat([hex('00'), signature]),
      hex(''), hex('00'), Buffer.alloc(64), Buffer.alloc(256), Buffer.alloc(256, 0xff), new Device(device.alg).sign(data),
    ];
    return [data, other, hex('')].map((data) => [device.key, data, signature]).concat(wrong.map((signature) => [device.key, data, signature]));
  }),
  ...[
    der, inDer(rPart, sPart), inDer(rPart, mirrored), inDer(hex('00'), sPart), inDer(rPart, hex('00')), inDer(rPart, big(N)),
    // Not in DER, without the zeros, with too many of them, with its length written too long.
    Buffer.concat([rPart, sPart]), Buffer.concat([hex('30440220'), rPart, hex('0220'), sPart]), Buffer.concat([hex('304802220000'), rPart, hex('02220000'), sPart]), Buffer.concat([hex('308146'), der.subarray(2)]),
    sign('sha384', data, es256.keys.privateKey), sign('sha1', data, es256.keys.privateKey),
  ].map((signature) => [es256.key, data, signature]),
  ...[ed.subarray(32), low(s + L), low(L), Buffer.alloc(32)].map((half) => [eddsa.key, data, Buffer.concat([ed.subarray(0, 32), half])]),
  ...[
    rsaSigned, sign('sha1', data, RSA), sign('sha512', data, RSA), privateEncrypt(RSA, data),
    sign('sha256', data, { key: RSA, padding: constants.RSA_PKCS1_PSS_PADDING }),
    // The name of the hash as it has to be, and without the NULL behind it.
    ...['3031300d060960864801650304020105000420', '302f300b06096086480165030402010420'].map((name) => privateEncrypt(RSA, Buffer.concat([hex(name), d.sha256(data)]))),
  ].map((signature) => [rs256.key, data, signature]),
  [withZero, data, rsaSigned], [withZero, other, rsaSigned], [d.oddKey(rs256, [[-1, Buffer.alloc(256, 0xfe)]]), data, rsaSigned],
  ...known.SIGNATURES.flatMap(([cose, data, signature]) => [data, other].map((data) => [toCbor(cose), data, signature])),
];
const signatures = tried.map(([key, data, signature]) => [b64(key), b64(data), b64(signature), verifySignature(readCoseKey(key), data, signature)]);

// ── Whole messages ──────────────────────────────────────────────────────────

const sites = {};
/** Everything that is asked of one site. */
async function at(address, tell) {
  const lib = await onSite(address);
  const [added, signed] = [[], []];
  await tell({
    added: (message, challenge = CHALLENGE) => added.push([message, challenge, outcome(() => lib.verifyRegistration(message, challenge))]),
    signed(message, { userId, credentialId, publicKey, counter }, challenge = CHALLENGE) {
      // Whose it is, is found by its ID. Nobody asks with another one.
      const row = { userId, credentialId: typeof message.id === 'string' ? message.id : credentialId, publicKey, counter };
      signed.push([message, challenge, String(userId), publicKey, counter, outcome(() => ({ counter: lib.verifyAuthentication(message, challenge, row) }))]);
    },
  });
  sites[address] = { added, signed };
}

await at('https://chat.example', ({ added, signed }) => {
  for (const device of devices) {
    for (const self of [false, true]) {
      for (const said of [{}, { counter: 2 ** 32 - 1, flags: UP | BE | BS | AT }, { flags: UP | BE | AT }, { extensions: toCbor(map(['credProtect', 2])) }]) added(device.create(said, self));
    }
    for (const said of [{}, { counter: 8 }, { flags: UP | UV | BE | BS }, { by: new Device(device.alg) }]) signed(device.get(said), device.stored(7 * (said.counter ? 1 : 0)));
    for (const counter of [7, 6, 0]) signed(device.get({ counter }), device.stored(7));
  }
  for (const [, message] of d.wrongToAdd(es256)) if (message) added(message);
  for (const [, message] of d.wrongToSignIn(eddsa, es256)) signed(message, eddsa.stored());
  for (const length of [1, 16, 1023]) added(new Device(-8, r.bytes(length)).create());
  const good = eddsa.create();
  for (const transports of [undefined, null, 'usb', {}, [], ['usb', 5, null, {}, 'A B', 'x'.repeat(33), 'x'.repeat(32), '-', 'smart-card'], Array(12).fill('usb')]) added(JSON.parse(JSON.stringify(withPart(good, 'transports', transports))));
  for (const statement of [map(), map(['alg', -8], ['x5c', [r.bytes(50)]]), ['x'], 5]) for (const fmt of ['none', 'packed', 'fido-u2f', 5]) added(eddsa.create({ fmt, statement }));
  const said = (more = '') => `{"type":"webauthn.get","challenge":"${CHALLENGE}","origin":"https://chat.example"${more}}`;
  for (const clientData of [
    said(), `\ufeff${said()}`, `\ufeff\ufeff${said()}`, `\t${said()} \n`, `${said()};`, said().replaceAll('/', '\\/'), '[]', 'null', '5', '"x"', '', `[${said()}]`,
    said(',"crossOrigin":true,"crossOrigin":false'), said(',"__proto__":{"topOrigin":"x"}'),
    ...['true', 'false', '0', '-0', '1e-999', '0.5', '""', '"x"', 'null', '[]', '{}'].flatMap((inside) => [said(`,"crossOrigin":${inside}`), said(`,"topOrigin":${inside}`)]),
    ...['https://evil.example', 'http://chat.example', 'https://chat.example/', 'https://chat.example:443', 'https://CHAT.example', 'null'].map((origin) => said(`,"origin":"${origin}"`)),
  ]) signed(eddsa.get({ clientData: Buffer.from(clientData) }), eddsa.stored());
  signed(eddsa.get({ clientData: Buffer.concat([Buffer.from(said(',"x":"').slice(0, -1)), hex('ff'), Buffer.from('"}')]) }), eddsa.stored());
  const right = eddsa.get();
  const signature = right.response.signature;
  for (const written of [
    `${signature}==`, `${signature}=`, `${signature}===`, `${signature}\n`, ` ${signature}`, `${signature}A`, `${signature.slice(0, -1)}B`, signature.replace(/.$/, '+'), signature.slice(0, -1),
    '=', 'A', 'AB', 'é', 5, null,
  ]) signed(withPart(right, 'signature', written), eddsa.stored());
  for (const userHandle of ['', 0, false, null, true, {}, 1, b64(`${USER}0`), b64(`0${USER}`), `${b64(String(USER))}=`, `${b64(String(USER))}==`]) signed(withPart(right, 'userHandle', userHandle), eddsa.stored());
  for (const [id, rawId] of [['A', 'A'], ['AA', 'AA'], ['AA', 'AB'], ['A'.repeat(1364), 'A'.repeat(1364)], ['A'.repeat(1365), 'A'.repeat(1365)], ['', ''], ['a b', 'a b'], ['é', 'é'], ['AA=', 'AA='], [5, 5], [null, null]]) {
    signed({ ...right, id, rawId }, eddsa.stored());
    added({ ...good, id, rawId });
  }
  for (const type of ['public-key ', 'Public-Key', null, 5]) signed({ ...right, type }, eddsa.stored());
  for (const response of [[], null, 'x', 5, {}]) signed({ ...right, response }, eddsa.stored());
  signed(right, { ...eddsa.stored(), publicKey: b64(es256.key) });
  signed(right, { ...eddsa.stored(), publicKey: `${b64(eddsa.key)}=` });
  signed(right, { ...eddsa.stored(), publicKey: 'not one!' });
  // Some bytes changed, left out or put in.
  const damage = (text) => {
    const bytes = unb64(text);
    const at = r.below(bytes.length + 1);
    return b64(Buffer.concat([bytes.subarray(0, at), r.bytes(r.below(4)), bytes.subarray(Math.min(bytes.length, at + r.below(4)))]));
  };
  const [made, used] = [eddsa.create({ extensions: toCbor(map(['x', true])) }, true), eddsa.get({ counter: 5 })];
  for (let i = 0; i < 160; i++) {
    added(withPart(made, 'attestationObject', damage(made.response.attestationObject)));
    if (i % 2) continue;
    const part = ['clientDataJSON', 'authenticatorData', 'signature'][r.below(3)];
    signed(withPart(used, part, damage(used.response[part])), eddsa.stored(4));
  }
});

const message = (id, response) => ({ id, rawId: id, type: 'public-key', response });
await at('https://example.org', ({ added, signed }) => {
  const [none, used, self] = [known.W3C.none, known.W3C.used, known.W3C.self].map((vector) => Object.fromEntries(Object.entries(vector).map(([key, value]) => [key, b64(hex(value))])));
  for (const one of [none, self]) added(message(one.id, one), one.challenge);
  const key = decodeCbor(unb64(none.attestationObject)).get('authData').subarray(-77);
  signed(message(none.id, used), { userId: 1n, credentialId: none.id, publicKey: b64(key), counter: 0 }, used.challenge);
});
await at('http://localhost:41973', ({ added, signed }) => {
  for (const { row, made, used } of Object.values(known.CHROME)) {
    if (made) added(message(row.credentialId, { ...made, transports: row.transports }), made.challenge);
    if (used) signed(message(row.credentialId, used), { userId: USER, ...row }, used.challenge);
  }
});

writeFileSync(process.argv[2], JSON.stringify({ cbor, keys, points, signatures, sites }));
process.exit();
