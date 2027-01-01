/** Signing in without a password: with a passkey, which a device keeps. */
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  AT, b64, BE, BS, CHALLENGE, coseMap, Device, ED, hex, map, ODD_KEYS, oddKey, toCbor, UP, UV, withPart, wrongToAdd, wrongToSignIn, type Alg, type Said,
} from '../../test/helpers/passkeyDevice';
import { change, device, from, kept, PASSWORD, passwords, sealed, SECRET, secondFactor, shown, signedIn, type Device as Browser } from '../browser';
import type { Json } from '../json';
import type { Row } from '../side';
import type { Options, Story, Twin } from '../twin';
import type { Person, World } from '../world';

const HOUR = 3_600_000;
const PASSKEYS = '/auth/passkey';
const [TO_ADD, ADD] = [`${PASSKEYS}/register/options`, `${PASSKEYS}/register/verify`];
const [TO_SIGN_IN, SIGN_IN] = [`${PASSKEYS}/login/options`, `${PASSKEYS}/login/verify`];
const SESSIONS = '/users/@me/sessions';
const LIMITS = ['passkey-options-ip', 'passkey-login-ip', 'step-up-verify', 'login-2fa-user'];
const currentPassword = PASSWORD;
const NONE = '123456789012345678';

/** Everyone who can hold a token. */
function anyone(world: World, town: Twin['town']): Array<Person | null> {
  const nobody = { ...town.nick, id: '12345', name: 'gone', token: `Bearer ${world.token('12345', '12345')}` };
  return [...town.everyone, ...town.bots, ...Object.values(town.family), nobody, null];
}

/** A device of theirs, with a passkey for this site. */
const deviceOf = (who: Person, alg: Alg = -8, id?: Buffer) => Object.assign(new Device(alg, id), { host: 'twin.test', user: BigInt(who.id) });

/** As it is sent: without what is undefined. */
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Json;

/** They have added it a while ago. */
function hasAdded(world: World, who: Person, one: Device, more: Row = {}): Device {
  world.add('webauthn_credentials', { id: world.id(), user_id: who.id, credential_id: b64(one.id), public_key: b64(one.key), counter: 0, created_at: world.at(world.tick()), ...more });
  return one;
}

/** What a device is asked, and its answer. Each side makes a question of its own. */
function ways({ post, forB }: Twin) {
  async function answered(who: Person | null, [ask, tell]: readonly [string, string], answer: (challenge: string) => object, more: object, options: Options = {}) {
    const question = (await post(who, ask)).json as { challengeId?: string; options?: { challenge: string } };
    const { challengeId = 'none', options: { challenge } = { challenge: CHALLENGE } } = question;
    const body = (id: string, asked: string) => json({ challengeId: id, response: answer(asked), ...more });
    return post(who, tell, body(challengeId, challenge), { bodyForB: body(forB(challengeId), forB(challenge)), ...options });
  }
  return {
    add: (who: Person | null, one: Device, said: Said = {}, more: object = {}, self = false) =>
      answered(who, [TO_ADD, ADD], (challenge) => one.create({ challenge, ...said }, self), { currentPassword, ...more }),
    signIn: (one: Device, said: Said = {}, options: Options = {}) => answered(null, [TO_SIGN_IN, SIGN_IN], (challenge) => one.get({ challenge, ...said }), {}, options),
  };
}

const MANY = 1500;

/** So many questions wait for an answer. It is always the same one: what a device
 *  has answered once fits all of them. */
function questions(world: World): void {
  for (let n = 0; n < MANY; n++) world.redis.push(['SET', `zekktris:webauthn:challenge:w${world.number}-${n}`, CHALLENGE]);
}

/** Each is good once. */
function answering({ post, again, world }: Twin) {
  let n = 0;
  const next = () => {
    if (n === MANY) throw new Error('more questions have to wait');
    return `w${world.number}-${n++}`;
  };
  const anew = (body: string) => body.replace(/"w\d+-\d+"/, () => `"${next()}"`);
  const ask = (who: Person | null, path: string, response: unknown, more: object, options?: Options) => {
    again(...LIMITS);
    return post(who, path, json({ challengeId: next(), response, ...more }), options);
  };
  return {
    next, anew,
    add: (who: Person | null, response: unknown, more: object = {}, options?: Options) => ask(who, ADD, response, { currentPassword, ...more }, options),
    signIn: (response: unknown, more: object = {}, options?: Options) => ask(null, SIGN_IN, response, more, options),
  };
}

const wholeWay: Story = {
  name: 'passkeys: added, used and taken away',
  more(world, { otto, family }) {
    passwords(world);
    // One that is over, and one that isn't.
    change(world, otto, { banned_at: world.at(-2 * HOUR), banned_until: world.at(-1000) });
    change(world, family.gus, { banned_at: world.at(-2 * HOUR), banned_until: world.at(HOUR) });
  },
  async tell(twin) {
    const { get, delete: remove, again, world, town } = twin;
    const { add, signIn } = ways(twin);
    for (const [i, who] of anyone(world, town).entries()) {
      again(...LIMITS);
      await get(who, PASSKEYS);
      const one = deviceOf(who ?? town.nick, ([-8, -7, -257] as const)[i % 3]);
      await add(who, one, { counter: 3 * (i % 2) }, { deviceName: ` ${who?.name} ` });
      const { passkeys = [] } = (await get(who, PASSKEYS)).json as { passkeys?: Array<{ id: string }> };
      const answer = await signIn(one, { counter: 4 * (i % 2) });
      if (answer.status === 200) await get(signedIn(who!, answer), PASSKEYS);
      await remove(who, `${PASSKEYS}/${passkeys[0]?.id ?? NONE}`, { currentPassword });
      await signIn(one, { counter: 9 });
      await get(who, PASSKEYS);
    }
  },
};

const several = new WeakMap<World, Record<'mine' | 'hers' | 'banned' | 'gone' | 'later' | 'over', Device>>();
const browsers = new WeakMap<World, Browser[]>();

const ofOnes: Story = {
  name: 'passkeys: several, and all kinds of them',
  more(world, { nick, nora, bea, ban, dan, hush, mute }) {
    passwords(world);
    questions(world);
    change(world, hush, { banned_at: world.at(-HOUR), banned_until: world.at(HOUR) });
    change(world, mute, { banned_at: world.at(-HOUR), banned_until: world.at(-1000) });
    several.set(world, {
      mine: hasAdded(world, nick, deviceOf(nick), { device_name: 'Phone', transports: '["internal","hybrid"]', backed_up: true, last_used_at: world.at(-1000) }),
      hers: hasAdded(world, nora, deviceOf(nora, -7), { created_at: world.at(0) }),
      banned: hasAdded(world, ban, deviceOf(ban)), gone: hasAdded(world, dan, deviceOf(dan)), later: hasAdded(world, hush, deviceOf(hush)), over: hasAdded(world, mute, deviceOf(mute)),
    });
    for (const transports of [null, '', '[]', '"usb"', '{"a":1}', '["usb",5,"A B",null,"ble"]', JSON.stringify(Array(12).fill('usb'))]) hasAdded(world, nick, deviceOf(nick), { transports, device_name: '' });
    // At the same moment.
    for (const id of [world.id(), world.id(), world.id()].map((_, i, all) => all[(i + 1) % 3]!)) hasAdded(world, nora, deviceOf(nora), { id, created_at: world.at(0) });
    browsers.set(world, [device(world, bea), device(world, bea)]);
  },
  async tell(twin) {
    const { get, post, delete: remove, world, town } = twin;
    const { nick, nora, bea, kid } = town;
    const { add, signIn } = answering(twin);
    const all = several.get(world)!;
    await get(nick, PASSKEYS);
    await post(nick, TO_ADD);
    await post(nick, TO_ADD, { any: 'thing' });
    // What a device may say about itself.
    for (const deviceName of ['', ' ', 'x'.repeat(60), 'x'.repeat(61), ` ${'x'.repeat(60)}\n`, '😀'.repeat(60), '😀'.repeat(61), 'é "q" \\', null]) await add(nora, deviceOf(nora).create(), { deviceName });
    for (const transports of [undefined, null, 'internal', { length: 5 }, [], ['usb', 'smart-card', 'telepathy'], ['usb', 5, null, {}, 'A B', '<b>', 'x'.repeat(33)], ['x'.repeat(32), 'USB', '-', 'usb\n'], Array(1000).fill('usb')]) {
      await add(nora, withPart(deviceOf(nora).create(), 'transports', transports));
    }
    const rich = { flags: UP | BE | BS | AT | ED | 0x22, counter: 2 ** 32 - 1, extensions: toCbor(map(['credProtect', 2], ['uvm', [[2, 4, 2]]])) };
    const junk = map(['alg', -7], ['sig', randomBytes(70)], ['x5c', [randomBytes(500)]]);
    for (const alg of [-8, -7, -257] as const) {
      for (const self of [false, true]) {
        for (const said of [{}, rich, { flags: UP | BE | AT }]) await add(bea, deviceOf(bea, alg).create(said, self));
      }
      // A manufacturer's word is not read.
      for (const fmt of ['packed', 'fido-u2f', 'new']) await add(bea, deviceOf(bea, alg).create({ fmt, statement: fmt === 'new' ? [junk] : junk }));
    }
    for (const length of [1, 16, 1023, 1024]) await add(kid, deviceOf(kid, -8, randomBytes(length)).create());
    for (const who of [nora, bea, kid]) await get(who, PASSKEYS);
    await post(nora, TO_ADD);
    // Mine already, and somebody else's.
    for (const who of [nick, nora]) await add(who, all.mine.create());
    // Whose it is.
    for (const one of Object.values(all)) await signIn(one.get());
    await get(nick, PASSKEYS);
    // In a browser in which somebody else was signed in.
    const [first, second] = browsers.get(world)!;
    const answer = await signIn(all.mine.get(), {}, from(first!, { 'x-ended-session': first!.session, 'user-agent': 'Mozilla/5.0 (é)' }));
    await signIn(all.hers.get(), {}, from(second!));
    await get(signedIn(nick, answer), SESSIONS);
    await get(bea, SESSIONS);
    // Somebody else's, none at all, one's own, and that again.
    const { passkeys } = (await get(nora, PASSKEYS)).json as { passkeys: Array<{ id: string }> };
    for (const [who, id, password] of [[nick, passkeys[0]!.id, PASSWORD], [nora, NONE, PASSWORD], [nora, passkeys[0]!.id, 'wrong'], [nora, passkeys[0]!.id, PASSWORD], [nora, passkeys[0]!.id, PASSWORD]] as const) {
      await remove(who, `${PASSKEYS}/${id}`, { currentPassword: password });
    }
    await get(nora, PASSKEYS);
  },
};

const wrongOnes: Story = {
  name: 'passkeys: a new one that is wrong',
  more(world) {
    passwords(world);
    questions(world);
  },
  async tell(twin) {
    const { get, post, world, town } = twin;
    const { nick, nora, bea, otto } = town;
    const { next, anew, add } = answering(twin);
    for (const [, message] of wrongToAdd(deviceOf(nick, -7))) await add(nick, message);
    await add(nick, deviceOf(nick, -7).create({ by: new Device(-7) }, true));
    for (const origin of ['http://twin.test', 'https://twin.test/', 'https://TWIN.test', 'https://twin.test:443', 'https://www.twin.test', 'null', ['https://twin.test'], 'android:apk-key-hash:0123456789012345678901234567890123456789012']) {
      await add(nick, deviceOf(nick).create({ client: { origin } }));
    }
    // Whether it was inside another page: whatever is not nothing says yes.
    for (const inside of [0, 1, '', 'x', null, [], {}, -0]) {
      await add(nick, deviceOf(nick).create({ client: { crossOrigin: inside } }));
      await add(nick, deviceOf(nick).create({ client: { topOrigin: inside } }));
    }
    const text = (more = '') => `{"type":"webauthn.create","challenge":"${CHALLENGE}","origin":"https://twin.test"${more}}`;
    for (const clientData of [
      text(), `\ufeff${text()}`, `\ufeff\ufeff${text()}`, ` ${text()}\n`, `${text()}x`, text(',"origin":"https://evil.example"'), text(',"__proto__":{"crossOrigin":true}'), text(',"crossOrigin":true,"crossOrigin":false'), text(',"x":"\ud83c"'),
      text().replaceAll('/', '\\/'), text().replace('type', '\\u0074ype'), '[]', '"x"', '', `[${text()}]`,
    ]) await add(nick, deviceOf(nick).create({ clientData: Buffer.from(clientData) }));
    await add(nick, deviceOf(nick).create({ clientData: Buffer.concat([Buffer.from(text(',"x":"')).subarray(0, -1), hex('ff'), Buffer.from('"}')]) }));
    // How it is written.
    const good = deviceOf(nora).create();
    const part = good.response.attestationObject as string;
    const padded = part.padEnd(Math.ceil(part.length / 4) * 4, '=');
    for (const written of [`${padded}=`, `${part.slice(0, 40)}\n${part.slice(40)}`, `${part.slice(0, 40)}+${part.slice(41)}`, `${part.slice(0, 40)}/${part.slice(41)}`, `${part} `, `=${part}`, 'A'.repeat(64 * 1024), 'A'.repeat(64 * 1024 + 1), 'é', '']) {
      await add(nora, withPart(good, 'attestationObject', written));
    }
    // CBOR that no device writes: one for each reason.
    for (const bytes of ['', '00', '0000', '1c', '9fff', '1800', '190018', '1b0020000000000000', '61ff', '8181818100', '818181818100', '9865', 'a1410102', 'a1f401', 'a201020103', 'a10102', 'f4', 'f5', 'f6', 'fb3ff199999999999a', 'c11a514b67b0']) {
      await add(nora, withPart(good, 'attestationObject', b64(hex(bytes))));
    }
    for (const length of [1, 2, 3]) await add(nora, withPart(good, 'clientDataJSON', `${b64(Buffer.alloc(length, 0x20))}${'='.repeat(length)}`));
    await add(nora, withPart(good, 'attestationObject', padded));
    for (const [alg, changes] of ODD_KEYS) {
      const one = deviceOf(bea, alg);
      await add(bea, one.create({ passkey: one.passkey({ key: oddKey(one, changes) }) }));
    }
    for (const [modulusLength, publicExponent] of [[2047, 65537], [2048, 3], [3072, 65537]] as const) {
      const { publicKey } = generateKeyPairSync('rsa', { modulusLength, publicExponent });
      const one = deviceOf(bea);
      await add(bea, one.create({ passkey: one.passkey({ key: toCbor(coseMap(-257, publicKey)) }) }));
    }
    for (const key of [toCbor([1, 2]), hex(''), hex('f6'), Buffer.alloc(40, 0x81), toCbor(new Map(Array.from({ length: 101 }, (_, i) => [i, 0])))]) {
      const one = deviceOf(bea);
      await add(bea, one.create({ passkey: one.passkey({ key }) }));
    }
    await get(bea, PASSKEYS);
    await get(bea, `${PASSKEYS}?a=1`, { shaken: true });
    await post(otto, TO_ADD, { any: 'thing' }, { shaken: true });
    const whole = { challengeId: next(), response: json(deviceOf(otto).create({}, true)), deviceName: 'x', currentPassword, code: '123456' };
    await post(otto, ADD, whole, { shaken: true, fresh: LIMITS, anew });
  },
};

const wrongAnswers = new WeakMap<World, Record<'eddsa' | 'es256' | 'rs256' | 'counts' | 'hers' | 'spoilt' | 'swapped' | 'small' | 'even' | 'shaken', Device>>();

const notIn: Story = {
  name: 'passkeys: signing in with something wrong',
  more(world, { nick, nora, bea }) {
    passwords(world);
    questions(world);
    const [eddsa, es256] = [hasAdded(world, nick, deviceOf(nick)), hasAdded(world, nick, deviceOf(nick, -7))];
    const withKey = (key: Buffer) => hasAdded(world, nick, deviceOf(nick), { public_key: b64(key) });
    wrongAnswers.set(world, {
      eddsa, es256, rs256: hasAdded(world, nick, deviceOf(nick, -257)), counts: hasAdded(world, nick, deviceOf(nick), { counter: 7 }), hers: hasAdded(world, nora, deviceOf(nora)), shaken: hasAdded(world, bea, deviceOf(bea)),
      spoilt: withKey(eddsa.key.subarray(1)), swapped: withKey(es256.key),
      // Kept from before anybody looked what a key is, and one that fits nothing.
      small: withKey(toCbor(map([1, 1], [3, -8], [-1, 6], [-2, Buffer.alloc(32)]))), even: withKey(toCbor(map([1, 3], [3, -257], [-1, Buffer.alloc(256, 0xfe)], [-2, hex('010001')]))),
    });
  },
  async tell(twin) {
    const { get, post, world, town } = twin;
    const { nick, nora } = town;
    const { next, anew, signIn } = answering(twin);
    const { eddsa, es256, rs256, counts, hers, spoilt, swapped, small, even, shaken } = wrongAnswers.get(world)!;
    for (const [, message] of wrongToSignIn(eddsa, es256)) await signIn(message);
    for (const one of [eddsa, es256, rs256]) {
      await signIn(one.get());
      await signIn(one.get({ flags: UP | UV | BE | BS | ED, extensions: toCbor(map(['x', true])) }));
      await signIn(one.get({ by: new Device(one.alg) }));
      for (const signature of ['', 'AA', b64(Buffer.alloc(64)), b64(Buffer.alloc(256, 0xff)), 'not one!']) await signIn(withPart(one.get(), 'signature', signature));
      await signIn({ ...hers.get(), id: b64(one.id), rawId: b64(one.id) });
    }
    for (const one of [spoilt, swapped, small, even, deviceOf(nick)]) await signIn(one.get());
    // With a passkey inside, which changes nothing.
    await signIn(eddsa.get({ flags: UP | UV | AT, extensions: eddsa.passkey() }));
    // The account need not be named.
    for (const userHandle of [undefined, null, '', 0, false, true, {}, b64(nora.id), b64(`${nick.id}=`), `${b64(nick.id)}=`, `${b64(nick.id)}==`]) await signIn(withPart(eddsa.get(), 'userHandle', userHandle));
    // It only goes up. None at all is fine as long as there never was one.
    for (const counter of [7, 6, 0, 8, 8, 2 ** 32 - 1, 0]) await signIn(counts.get({ counter }));
    for (const counter of [0, 1, 1, 0, 2]) await signIn(eddsa.get({ counter }));
    for (const id of ['\0', '', 5, 'a b', 'A'.repeat(1364), 'A'.repeat(1365), null, undefined, [b64(eddsa.id)], `${b64(eddsa.id)}=`, `${b64(eddsa.id)}\n`, 'é']) await signIn({ ...eddsa.get(), id, rawId: id });
    await get(nick, PASSKEYS);
    // For a new passkey, or nobody has asked at all.
    for (const challengeId of ['nothing', 'x'.repeat(64), 'x'.repeat(65), '', '\0', 'w*', `w${world.number}-0`]) await signIn(eddsa.get({ counter: 9 }), { challengeId });
    await post(null, TO_SIGN_IN, { any: 'thing' }, { shaken: true, fresh: LIMITS });
    await post(null, SIGN_IN, { challengeId: next(), response: json(shaken.get()) }, { shaken: true, fresh: LIMITS, anew });
  },
};

const WRITTEN = ['ABCD-EFGH-IJKL-MNOP', 'QRST-UVWX-YZ23-4567'];

const guarded = new WeakMap<World, Device>();

const whoItIs: Story = {
  name: 'passkeys: a new one takes the password, and the second factor',
  more(world, town) {
    passwords(world);
    questions(world);
    const { nick, nora, bea, otto, kid, mona } = town;
    secondFactor(world, nick, {}, ...WRITTEN);
    secondFactor(world, nora, { totp_enabled: false });
    secondFactor(world, bea, { totp_secret: null });
    world.add('user_recovery_codes', { user_id: bea.id, code_hash: sealed(kept(WRITTEN[0]!)), used_at: world.at(-HOUR) });
    change(world, otto, { password_hash: 'bot-account-no-password-login' });
    for (const who of [mona, kid]) secondFactor(world, who);
    guarded.set(world, hasAdded(world, kid, deviceOf(kid)));
  },
  async tell(twin) {
    const { get, post, delete: remove, again, world, town } = twin;
    const { nick, nora, bea, otto, kid, mona } = town;
    const { next, add, signIn } = answering(twin);
    for (const who of [nick, nora, bea, otto]) await get(who, PASSKEYS);
    // Who has one of these wrong may try again: the answer isn't used up.
    const challengeId = next();
    const response = json(deviceOf(nick).create());
    const tries = (more: object) => post(nick, ADD, json({ challengeId, response, currentPassword, ...more }));
    for (const more of [{ currentPassword: 'wrong' }, { currentPassword: 'wrong', code: await shown(SECRET) }, { currentPassword: '' }, { currentPassword: 'x'.repeat(1025) }, {}, { code: '' }, { code: ' ' }, { code: '12' }, { code: '000000' }, { code: 'x'.repeat(33) }, { code: WRITTEN[0]!.slice(1) }]) {
      again(...LIMITS);
      await tries(more);
    }
    const code = await shown(SECRET);
    await tries({ code: `${code.slice(0, 3)} ${code.slice(3)}\n` });
    await get(nick, PASSKEYS);
    // Each code once, and it is used whatever comes of the passkey.
    await add(nick, deviceOf(nick).create(), { code });
    await add(nick, null, { code: WRITTEN[0]!.toLowerCase() });
    await add(nick, deviceOf(nick).create(), { code: WRITTEN[0]! });
    await add(nick, deviceOf(nick).create({ rpId: 'evil.example' }), { code: WRITTEN[1]! });
    await add(nick, deviceOf(nick).create(), { code: WRITTEN[1]! });
    // It counts only if it was confirmed.
    await add(nora, deviceOf(nora).create(), { code: 'whatever' });
    for (const code of [await shown(SECRET), WRITTEN[0]!]) await add(bea, deviceOf(bea).create(), { code });
    await add(otto, deviceOf(otto).create());
    // Who signs in with one isn't asked for the second factor.
    await get(signedIn(kid, await signIn(guarded.get(world)!.get())), PASSKEYS);
    // To take one away the password is enough.
    const { passkeys } = (await get(kid, PASSKEYS)).json as { passkeys: Array<{ id: string }> };
    await remove(kid, `${PASSKEYS}/${passkeys[0]!.id}`, { currentPassword }, { shaken: true, fresh: LIMITS });
    // All these tries are counted together, and those with a code once more.
    again(...LIMITS);
    for (let n = 0; n < 6; n++) {
      await post(mona, ADD, json({ challengeId: next(), response, currentPassword, code: '000000' }));
      await remove(mona, `${PASSKEYS}/${NONE}`, { currentPassword: n % 2 ? 'wrong' : PASSWORD });
    }
    again('step-up-verify');
    for (let n = 0; n < 3; n++) await post(mona, ADD, json({ challengeId: next(), response, currentPassword, code: '000000' }));
  },
};

const moment = new WeakMap<World, Record<'mine' | 'hers' | 'twice' | 'counts' | 'reset' | 'banned' | 'left' | 'taken' | 'fine', Device>>();

const atOnceStory: Story = {
  name: 'passkeys: at the same moment',
  more(world, town) {
    const { nick, nora, bea, otto, timo, pete, kid, mona } = town;
    passwords(world);
    questions(world);
    secondFactor(world, pete);
    moment.set(world, {
      mine: hasAdded(world, nick, deviceOf(nick)), hers: hasAdded(world, nora, deviceOf(nora)), twice: deviceOf(otto), counts: hasAdded(world, otto, deviceOf(otto), { counter: 3 }),
      reset: hasAdded(world, bea, deviceOf(bea)), banned: hasAdded(world, timo, deviceOf(timo)), left: hasAdded(world, kid, deviceOf(kid)), taken: deviceOf(pete), fine: hasAdded(world, mona, deviceOf(mona)),
    });
  },
  async tell(twin) {
    const { get, atOnce, meanwhile, redisIsSlow, world, town } = twin;
    const { nick, otto, bea, pete } = town;
    const { next, anew, add, signIn } = answering(twin);
    const { mine, twice, counts, reset, banned, left, taken, fine } = moment.get(world)!;
    // One question is answered once, whoever is the first: even if they all ask for it
    // before the first one hears it.
    redisIsSlow(/webauthn/);
    await atOnce(4, null, 'POST', SIGN_IN, json({ challengeId: next(), response: mine.get() }));
    await get(nick, SESSIONS);
    await atOnce(4, otto, 'POST', ADD, json({ challengeId: next(), response: twice.create(), currentPassword }));
    await atOnce(4, null, 'POST', SIGN_IN, json({ challengeId: next(), response: counts.get({ counter: 4 }) }));
    redisIsSlow(null);
    // Each has a question of its own, and all have read the count before the first one
    // writes: as they say the same, only one gets in.
    const fifth = json({ challengeId: next(), response: counts.get({ counter: 5 }) });
    await meanwhile('UPDATE ON webauthn_credentials', 'PERFORM pg_sleep(0.5); RETURN NEW', () => atOnce(4, null, 'POST', SIGN_IN, fifth, { anew }));
    for (const who of [otto, nick]) await get(who, PASSKEYS);
    // While the session begins, something happens to the account.
    const asTheyBegin = (what: string, one: Device) => meanwhile('INSERT ON sessions', `UPDATE users SET ${what} WHERE id = NEW.user_id; RETURN NEW`, () => signIn(one.get()));
    await asTheyBegin("password_hash = 'another'", reset);
    await asTheyBegin('banned_at = now()', banned);
    await asTheyBegin('deleted_at = now()', left);
    await asTheyBegin("bio = 'hello'", fine);
    await get(bea, SESSIONS);
    // Another device was faster, or its owner has taken it away.
    await meanwhile('UPDATE ON webauthn_credentials', 'RETURN NULL', () => signIn(fine.get()));
    // Somebody else gets the account right after its owner has shown who they are.
    const code = await shown(SECRET);
    await meanwhile('UPDATE ON users', "NEW.password_hash = 'another'; RETURN NEW", () => add(pete, taken.create(), { code }));
    await get(pete, PASSKEYS);
  },
};

const tooOften: Story = {
  name: 'passkeys: too often, and when something fails',
  more(world, { nick }) {
    passwords(world);
    questions(world);
    hasAdded(world, nick, deviceOf(nick, -8, Buffer.alloc(16, world.number)));
  },
  async tell(twin) {
    const { get, post, delete: remove, again, redisRefuses, databaseRefuses, world, town } = twin;
    const { nick, nora } = town;
    const { add, signIn } = answering(twin);
    for (let n = 0; n < 52; n++) await post(null, TO_SIGN_IN);
    // What can't be read at all doesn't count.
    for (let n = 0; n < 5; n++) await post(null, SIGN_IN, { challengeId: '' });
    for (let n = 0; n < 52; n++) await post(null, SIGN_IN, { challengeId: 'x', response: n % 2 ? {} : { id: 'x' } });
    await post(null, TO_SIGN_IN, undefined, { headers: { 'x-forwarded-for': '198.51.100.9' } });
    again(...LIMITS);
    const { passkeys } = (await get(nick, PASSKEYS)).json as { passkeys: Array<{ id: string }> };
    const everything = async () => {
      await post(nick, TO_ADD);
      await post(null, TO_SIGN_IN);
      const one = deviceOf(nora);
      await add(nora, one.create());
      await signIn(one.get());
      await get(nora, PASSKEYS);
      await remove(nora, `${PASSKEYS}/${passkeys[0]!.id}`, { currentPassword });
    };
    for (const names of [/webauthn/, /ratelimit/]) {
      redisRefuses(names);
      await everything();
    }
    redisRefuses(null);
    for (const what of ['INSERT ON webauthn_credentials', 'UPDATE ON webauthn_credentials', 'INSERT ON sessions']) {
      await databaseRefuses(what);
      await everything();
    }
    await databaseRefuses('DELETE ON webauthn_credentials', '53100');
    for (const password of [PASSWORD, 'wrong']) await remove(nick, `${PASSKEYS}/${passkeys[0]!.id}`, { currentPassword: password });
    await databaseRefuses(null);
    await everything();
    await get(nick, PASSKEYS);
  },
};

export default [wholeWay, ofOnes, wrongOnes, notIn, whoItIs, atOnceStory, tooOften] satisfies Story[];
