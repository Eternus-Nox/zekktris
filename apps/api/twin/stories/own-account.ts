/** What somebody changes about the account itself: the second factor, the
 *  password. (The name and the address wait for their turn.) */
import { change, device, from, leftBehind, mail, PASSWORD, passwords, sealed, SECRET, secondFactor, shown, type Device } from '../browser';
import type { Json } from '../json';
import type { Story, Twin } from '../twin';
import type { Person, World } from '../world';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FACTOR = '/users/@me/totp';
const NEW_PASSWORD = '/users/@me/password';
const ELIGIBLE = '/users/@me/username-change-eligibility';
/** Shared by all that ask who somebody is once more. */
const TRIES = 'step-up-verify';
const WRITTEN = ['ABCD-EFGH-IJKL-MNOP', 'QRST-UVWX-YZ23-4567', '2222-3333-4444-5555'];
const LOST = `enc:v1:${'A'.repeat(16)}:${'A'.repeat(22)}:AAAA`;

const devices = new WeakMap<World, Record<string, Device>>();

/** Everyone who can hold a token. */
function anyone(world: World, town: Parameters<Story['tell']>[0]['town']): Array<Person | null> {
  const nobody = { ...town.nick, name: 'gone', token: `Bearer ${world.token('12345', '12345')}` };
  return [...town.everyone, ...town.bots, ...Object.values(town.family), nobody, null];
}

/** Sends the code that each side's own secret has at this moment. */
function byCode({ post, forB }: Twin) {
  return async (who: Person | null, path: string, secret: string, steps = 0, more: Record<string, Json> = {}) => {
    const [code, other] = [await shown(secret, steps), await shown(forB(secret), steps)];
    return post(who, `${FACTOR}/${path}`, { code, ...more }, { bodyForB: { code: other, ...more } });
  };
}

const currentPassword = PASSWORD;

const onAndOff: Story = {
  name: 'own account: a second factor, on and off',
  more(world, town) {
    passwords(world);
    const { nora, bea, otto, pete, kid, timo, adam, olga } = town;
    // From before it was sealed; with nothing to go by; with a key that is lost.
    secondFactor(world, nora, { totp_secret: SECRET }, WRITTEN[0]!);
    secondFactor(world, bea, { totp_secret: null });
    secondFactor(world, pete, { totp_secret: LOST });
    // Has begun, and has written codes of an earlier time.
    secondFactor(world, otto, { totp_enabled: false, totp_verified_at: null }, ...WRITTEN);
    secondFactor(world, olga, { totp_enabled: false, totp_secret: LOST });
    // Has used a code of the future. One of the written ones is used, too.
    secondFactor(world, kid, { totp_last_step: String(Math.floor(world.now / 30_000) + 1000) }, WRITTEN[0]!);
    world.add('user_recovery_codes', { user_id: kid.id, code_hash: sealed('used'), used_at: world.at(-HOUR) });
    secondFactor(world, adam, {}, WRITTEN[1]!);
    world.add('user_recovery_codes', { user_id: adam.id, code_hash: LOST });
    // One more badge comes with it.
    for (const n of [1, 2]) world.add('webauthn_credentials', { id: world.id(), user_id: timo.id, credential_id: `${timo.id}-${n}`, public_key: 'k' });
    world.phone(timo, 'ios', 'abc1');
  },
  async tell(twin) {
    const { get, post, again, atOnce, forB, databaseRefuses, world, town } = twin;
    const { mona, nora, bea, otto, pete, kid, timo, adam, olga, nick } = town;
    const send = byCode(twin);
    const begin = async (who: Person | null) => ((await post(who, `${FACTOR}/begin`)).json as { secret?: string }).secret ?? SECRET;
    // Those who have one already, first.
    for (const who of [nora, bea, otto, pete, kid, adam, olga]) await get(who, FACTOR);
    for (const who of [bea, pete]) {
      await begin(who);
      await send(who, 'confirm', SECRET, 0, { currentPassword });
      await send(who, 'disable', SECRET);
    }
    await send(olga, 'confirm', SECRET, 0, { currentPassword });
    await send(nora, 'disable', SECRET, -1);
    await get(nora, FACTOR);
    await send(kid, 'disable', SECRET);
    await post(kid, `${FACTOR}/disable`, { code: WRITTEN[0]!.toLowerCase().replaceAll('-', ' ') });
    await get(kid, FACTOR);
    // More than one at a time.
    await atOnce(3, otto, 'POST', `${FACTOR}/confirm`, { code: await shown(SECRET), currentPassword });
    await get(otto, FACTOR);
    await post(otto, `${FACTOR}/disable`, { code: WRITTEN[0]! });
    // It goes wrong in the end. The code has been used by then.
    await databaseRefuses('DELETE ON user_recovery_codes');
    await send(adam, 'disable', SECRET);
    await databaseRefuses(null);
    await send(adam, 'disable', SECRET);
    await get(adam, FACTOR);
    await post(adam, `${FACTOR}/disable`, { code: WRITTEN[0]! });
    await send(adam, 'disable', SECRET, 1);
    // From the beginning.
    await send(mona, 'confirm', SECRET, 0, { currentPassword });
    const [old, secret] = [await begin(mona), await begin(mona)];
    for (const [which, steps, password] of [[old, 0, PASSWORD], [secret, 0, 'wrong'], [secret, 2, PASSWORD], [secret, -2, PASSWORD]] as const) {
      await send(mona, 'confirm', which, steps, { currentPassword: password });
    }
    const confirmed = await send(mona, 'confirm', secret, 0, { currentPassword });
    await get(mona, FACTOR);
    await begin(mona);
    again(TRIES);
    await send(mona, 'confirm', secret, 1, { currentPassword });
    // Not the one it was confirmed with, nor an older one, nor somebody else's.
    for (const steps of [0, -1, 2]) await send(mona, 'disable', secret, steps);
    for (const code of ['abcdef', '１２３４５６', '-', ' ', WRITTEN[0]!]) await post(mona, `${FACTOR}/disable`, { code });
    again(TRIES);
    await send(mona, 'disable', secret, 1);
    await send(mona, 'disable', secret, 1);
    await get(mona, FACTOR);
    const written = (confirmed.json as { recoveryCodes: string[] }).recoveryCodes;
    await post(mona, `${FACTOR}/disable`, { code: written[0]! });
    // And once more, off with a written one this time.
    const next = await begin(mona);
    const { recoveryCodes } = (await send(mona, 'confirm', next, 1, { currentPassword })).json as { recoveryCodes: string[] };
    const typed = (code: string) => ` ${code.toLowerCase().replaceAll('-', '')}\n`;
    await post(mona, `${FACTOR}/disable`, { code: written[1]! });
    await post(mona, `${FACTOR}/disable`, { code: typed(recoveryCodes[9]!) }, { bodyForB: { code: typed(forB(recoveryCodes[9]!)) } });
    await get(mona, FACTOR);
    await post(null, '/auth/login', { email: mail(world, mona), password: PASSWORD });
    // Whoever may.
    for (const who of anyone(world, town)) {
      again(TRIES);
      await get(who, FACTOR);
      const theirs = await begin(who);
      const spaced = (code: string) => `${code.slice(0, 3)} ${code.slice(3)} `;
      const [code, other] = [await shown(theirs, -1), await shown(forB(theirs), -1)];
      await post(who, `${FACTOR}/confirm`, { code: spaced(code), currentPassword }, { bodyForB: { code: spaced(other), currentPassword } });
      await get(who, FACTOR);
      await send(who, 'disable', theirs);
      await get(who, FACTOR);
    }
    // All of these share their tries, and looking costs none.
    again(TRIES);
    for (let n = 0; n < 4; n++) {
      await post(nick, `${FACTOR}/confirm`, { code: '000000', currentPassword: 'wrong' });
      await post(nick, `${FACTOR}/disable`, { code: '000000' });
      await post(nick, NEW_PASSWORD, { currentPassword: 'wrong', newPassword: 'another one' });
    }
    await get(nick, FACTOR);
    await begin(nick);
    await begin(timo);
  },
};

const wrong: Story = {
  name: 'own account: something is wrong with it',
  more(world, { otto, bea, nora }) {
    passwords(world);
    secondFactor(world, otto, { totp_enabled: false });
    secondFactor(world, bea);
    change(world, nora, { password_hash: 'bot-account-no-password-login' });
  },
  async tell({ get, post, town }) {
    const { nick, nora, otto, bea } = town;
    const fresh = [TRIES];
    await get(bea, `${FACTOR}?a=1`, { shaken: true });
    await get(nick, `${ELIGIBLE}?a=1`, { shaken: true });
    await post(nick, `${FACTOR}/begin`, { any: 'thing' }, { shaken: true });
    await post(otto, `${FACTOR}/confirm`, { code: '000000', currentPassword }, { shaken: true, fresh });
    await post(bea, `${FACTOR}/disable`, { code: '000000' }, { shaken: true, fresh });
    // Were it another one, it would be right only once.
    await post(nick, NEW_PASSWORD, { currentPassword, newPassword: PASSWORD, revokeOtherSessions: true, registersPushAgain: false }, { shaken: true, fresh });
    await post(nora, NEW_PASSWORD, { currentPassword, newPassword: 'another one' });
  },
};

const anotherPassword: Story = {
  name: 'own account: another password',
  more(world, { nick, nora, bea, otto, mona, timo }) {
    passwords(world);
    const all = {
      here: device(world, nick), there: device(world, nick), revoked: device(world, nick, { revoked_at: world.at(-HOUR) }), noras: device(world, nora), noras2: device(world, nora), beas: device(world, bea), beas2: device(world, bea),
      refused: device(world, otto), refused2: device(world, otto), monas: device(world, mona), monas2: device(world, mona), alone: device(world, timo),
    };
    devices.set(world, all);
    for (const [name, one] of Object.entries(all)) {
      if (name.endsWith('2') || name === 'there') world.browser(one, '201');
      else leftBehind(world, one);
    }
  },
  async tell({ get, post, again, atOnce, redisRefuses, world, town }) {
    const { here, there, revoked, noras, noras2, beas, beas2, refused, refused2, monas, monas2, alone } = devices.get(world)! as Record<
      'here' | 'there' | 'revoked' | 'noras' | 'noras2' | 'beas' | 'beas2' | 'refused' | 'refused2' | 'monas' | 'monas2' | 'alone', Device
    >;
    const set = (who: Person | null, newPassword: string, more: Record<string, Json> = {}) => {
      again(TRIES, 'login-ip', 'login-email');
      return post(who, NEW_PASSWORD, { currentPassword, newPassword, ...more });
    };
    const signIn = (who: Person, password: string) => post(null, '/auth/login', { email: mail(world, who), password });
    const renew = (who: Device) => post(null, '/auth/refresh', undefined, from(who));
    // What it may be.
    for (const [password, current] of [
      ['1234567', PASSWORD], [PASSWORD, PASSWORD], [PASSWORD, 'wrong'], ['another one', 'wrong'], ['another one', ` ${PASSWORD}`], ['😀'.repeat(7), PASSWORD], ['x'.repeat(201), PASSWORD], ['😀'.repeat(201), PASSWORD], ['another one', 'x'.repeat(1025)],
    ] as const) await set(here, password, { currentPassword: current });
    // The others are out, and what they left is good for nothing.
    await set(here, 'another one');
    await set(here, 'yet another one');
    for (const password of [PASSWORD, 'another one']) await signIn(here, password);
    await get(there, '/users/@me/sessions');
    await get(here, '/users/@me/sessions');
    for (const one of [there, revoked, here]) await renew(one);
    await post(null, '/auth/quick-login/redeem', { code: `90${here.id.slice(-14)}` });
    // As it is typed: neither shorter nor put in order.
    let before = PASSWORD;
    for (const password of [' two words ', 'Bu\u0308ro-Büro', '😀'.repeat(8), 'é'.repeat(200)]) {
      await set(alone, password, { currentPassword: before });
      before = password;
    }
    await signIn(alone, before);
    await signIn(alone, before.normalize('NFD'));
    // They may stay.
    await set(noras, 'another one', { revokeOtherSessions: false, registersPushAgain: true });
    await get(noras2, '/users/@me/sessions');
    for (const one of [noras, noras2]) await renew(one);
    await set(beas, 'another one', { registersPushAgain: true });
    for (const one of [beas, beas2]) await renew(one);
    // Two at once: the first counts.
    await atOnce(2, monas, 'POST', NEW_PASSWORD, { currentPassword, newPassword: 'another one' });
    await signIn(monas, 'another one');
    await renew(monas2);
    // Everything but Redis.
    redisRefuses(/quicklogin|revoked/);
    await set(refused, 'another one');
    redisRefuses(null);
    await get(refused2, '/users/@me/sessions');
    await renew(refused2);
    // Whoever may.
    for (const who of [...anyone(world, town), revoked]) await set(who, 'another one');
    for (const { id, name } of [town.kid, town.dan, town.ban, town.mute]) await signIn({ id, name } as Person, 'another one');
  },
};

const nextName: Story = {
  name: 'own account: when it may have another name',
  more(world, { nick, nora, bea, otto, mona, timo }) {
    for (const [who, ago] of [[nick, 1000], [nora, 89 * DAY + 23 * HOUR], [bea, 90 * DAY - HOUR / 2], [otto, 90 * DAY], [mona, 400 * DAY], [timo, -HOUR]] as const) change(world, who, { username_changed_at: world.at(-ago) });
  },
  async tell({ get, world, town }) {
    for (const who of anyone(world, town)) await get(who, ELIGIBLE);
  },
};

export default [onAndOff, wrong, anotherPassword, nextName] satisfies Story[];
