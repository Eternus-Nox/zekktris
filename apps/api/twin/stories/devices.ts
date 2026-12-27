import { createHash } from 'node:crypto';
import type { Json } from '../json';
import { subscriber } from '../post-office';
import type { Story } from '../twin';
import type { Person, Town, World } from '../world';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const BROWSERS = '/users/@me/push-subscriptions';
const PHONES = '/users/@me/device-tokens';
const LIMITS = ['push-subscribe', 'device-token'];
const { p256dh, auth } = subscriber;
const keys = { p256dh, auth };
const at = (name: string) => `https://push.203-0-113-7.test/201/${name}`;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

/** The same person, signed in once more. */
function signIn(world: World, who: Person, more = {}): Person {
  const session = world.id();
  world.add('sessions', { id: session, user_id: who.id, refresh_token_hash: `h${session}`, expires_at: world.at(DAY), ...more });
  return { ...who, session, token: `Bearer ${world.token(who.id, session)}` };
}

const seconds = new WeakMap<World, Record<string, Person>>();
/** Sign-ins the database knows to be over, though nobody has told Redis. */
function overs(world: World, { nora, bea, otto, mona }: Town): void {
  seconds.set(world, {
    nora: signIn(world, nora),
    ended: signIn(world, nora, { revoked_at: world.at(-60_000) }),
    expired: signIn(world, bea, { expires_at: world.at(-60_000) }),
    unknown: { ...otto, session: '12345', token: `Bearer ${world.token(otto.id, '12345')}` },
    borrowed: { ...otto, session: mona.session, token: `Bearer ${world.token(otto.id, mona.session)}` },
  });
}

const browsers: Story = {
  name: 'devices: browsers sign up',
  more: overs,
  async tell({ get, post, delete: remove, world, town }) {
    const { nick, nora, bea, otto, pete, dan, ban, mute, kid, bob, lena, stan } = town;
    const again = seconds.get(world)!;
    await get(null, '/users/push/public-key');
    await get(nick, '/users/push/public-key?x=1');
    for (const who of [nick, nora, bea, otto, pete, dan, ban, mute, kid, bob, lena, stan, ...Object.values(again), null]) {
      const name = `${who?.name}-${who?.session}`;
      await post(who, BROWSERS, { endpoint: at(name), keys, label: 'Mine' });
      await post(who, BROWSERS, { endpoint: at(name), keys: { p256dh: 'other', auth: 'one' } });
      // The first one keeps it.
      await post(who, BROWSERS, { endpoint: at('shared'), keys, label: name });
      await post(who, BROWSERS, { endpoint: at(`of-${who?.name}`), keys });
      await get(who, BROWSERS);
    }
    const { subscriptions } = (await get(nora, BROWSERS)).json as { subscriptions: Array<{ id: string }> };
    for (const who of [nick, dan, bob, null]) await remove(who, `${BROWSERS}/${subscriptions[0]!.id}`);
    for (const { id } of [...subscriptions, subscriptions[0]!]) await remove(nora, `${BROWSERS}/${id}`);
    await get(nora, BROWSERS);
    for (const id of ['x', '0', '12345', '-1', '99999999999999999999']) await remove(nora, `${BROWSERS}/${id}`);
  },
};

const phones: Story = {
  name: 'devices: phones sign up',
  more: overs,
  async tell({ get, post, delete: remove, world, town }) {
    const { nick, nora, bea, otto, pete, dan, ban, mute, kid, bob, lena, stan } = town;
    const again = seconds.get(world)!;
    for (const who of [nick, nora, bea, otto, pete, dan, ban, mute, kid, bob, lena, stan, ...Object.values(again), null]) {
      const name = `${who?.session}`;
      await post(who, PHONES, { token: `aa${name}`, platform: 'ios', label: 'Mine' });
      await post(who, PHONES, { token: `aa${name}`, platform: 'ios_voip' });
      await post(who, PHONES, { token: `bb${name}` });
      await post(who, PHONES, { token: `${name}:x`, platform: 'android', label: '' });
      await post(who, PHONES, { token: 'shared', label: name });
      await post(who, PHONES, { token: `of${who?.id}` });
      await get(who, PHONES);
    }
    for (const platform of ['ios', 'ios_voip', 'android', undefined]) {
      for (const token of ['a:b', 'ab', ':', 'zkE2EE/', '']) await post(nick, PHONES, platform ? { token, platform } : { token });
    }
    const { deviceTokens } = (await get(nora, PHONES)).json as { deviceTokens: Array<{ id: string }> };
    for (const who of [nick, dan, bob, null]) await remove(who, `${PHONES}/${deviceTokens[0]!.id}`);
    for (const { id } of [...deviceTokens.slice(1), deviceTokens[1]!]) await remove(nora, `${PHONES}/${id}`);
    for (const who of [nora, pete, null]) {
      await remove(who, `${PHONES}/aa${who?.session}`);
      await remove(who, `${PHONES}/${encodeURIComponent(`${who?.session}:x`)}`);
      await get(who, PHONES);
    }
    // The first one has it.
    await remove(nora, `${PHONES}/shared`);
    await get(nick, PHONES);
    // A number that is a token, and no row's.
    await post(nora, PHONES, { token: '12345' });
    for (const token of ['12345', '12345', '0', 'x'.repeat(256), 'x'.repeat(257), 'a%2Fb', '%F0%9F%98%80'.repeat(20), '%00', '%20']) await remove(nora, `${PHONES}/${token}`);
    await get(nora, PHONES);
  },
};

const wrong: Story = {
  name: 'devices: with something wrong',
  async tell({ post, delete: remove, again, town }) {
    const { nick, pete } = town;
    const endpoints = [
      'not an address', '', 'http://push.example.test/x', 'ftp://x.test/', 'https://user:word@x.test/', ' https://x.test/with-space ', 'https://x.test/a\tb', 'HTTPS://X.TEST/Big', 'https://ü.test/',
      'javascript:alert(1)', `https://x.test/${'y'.repeat(2048 - 15)}`, `https://x.test/${'y'.repeat(2049 - 15)}`, 'https://x.test/\u0000', 'https://x.test/😀', 'mailto:x@x.test', 'https://', 'x.test/path',
    ];
    for (const endpoint of endpoints) await post(nick, BROWSERS, { endpoint, keys });
    const others: Json[] = [{ p256dh, auth: '' }, { p256dh: 'x'.repeat(256), auth: 'x'.repeat(256) }, { p256dh: 'x'.repeat(257), auth: 'x'.repeat(257) }, { p256dh }, {}, null, [], 'x', { p256dh: 1, auth: true }, { ...keys, more: 1 }];
    for (const other of others) await post(nick, BROWSERS, { endpoint: at('keys'), keys: other });
    for (const label of ['x'.repeat(120), 'x'.repeat(121), null, 5, '', '😀'.repeat(120), '\u0000']) {
      await post(nick, BROWSERS, { endpoint: at('label'), keys, label });
      await post(nick, PHONES, { token: 'cc', label });
    }
    again(...LIMITS);
    await post(nick, BROWSERS, { endpoint: at('shaken'), keys, label: 'x' }, { shaken: true });
    again(...LIMITS);
    for (const token of ['x'.repeat(512), 'x'.repeat(513), 5, null, '\u0000', '😀']) await post(nick, PHONES, { token });
    for (const platform of ['IOS', '', null, 'windows', 1]) await post(nick, PHONES, { token: 'dd', platform });
    await post(nick, PHONES, { token: 'dd:x', platform: 'android', label: 'x' }, { shaken: true });
    again(...LIMITS);
    await remove(nick, `${PHONES}/dd:x`, undefined, { shaken: true });
    await remove(nick, `${BROWSERS}/12345`, undefined, { shaken: true });
    // An hour's worth, and those that are over the limit.
    for (let n = 0; n < 62; n++) {
      await post(pete, BROWSERS, { endpoint: at(`often-${n % 3}`), keys });
      await post(pete, PHONES, { token: `ee${n % 3}` });
    }
  },
};

const many: Story = {
  name: 'devices: more than are kept',
  more(world, { nick, olga, pete }) {
    // As many as an account keeps, from other sign-ins and from none, some of
    // them as long unused as each other.
    for (const [n, who] of [...Array(99).keys()].flatMap((n) => [[n, olga], [n, pete]] as const)) {
      const more = { session_id: null, last_used_at: world.at(-HOUR * (1 + Math.floor(n / 4))) };
      world.browser(who, '201', more);
      world.phone(who, n % 2 ? 'ios' : 'android', `${who.name}${n}${n % 2 ? 'x' : ':'}`, more);
    }
    // And one who has used all of theirs since.
    for (let n = 0; n < 11; n++) world.browser(nick, '201', { last_used_at: world.at(60_000) });
  },
  async tell({ get, post, town }) {
    const { nick, olga, pete } = town;
    for (const who of [olga, pete, nick]) {
      for (let n = 0; n < 12; n++) {
        await post(who, BROWSERS, { endpoint: at(`${who.name}-${n}`), keys, label: String(n) });
        await post(who, PHONES, { token: `ff${who.name}${n}` });
      }
      await get(who, BROWSERS);
      await get(who, PHONES);
    }
  },
};

const dropped: Story = {
  name: 'devices: what a sign-out took away',
  more(world, town) {
    overs(world, town);
    const { nick, nora, bea, otto } = town;
    const drop = (who: Person, name: string, ms: number) => world.add('dropped_push_endpoints', { user_id: who.id, endpoint_hash: hash(at(name)), dropped_at: world.at(ms) });
    for (let n = 0; n < 205; n++) drop(nora, `old-${n}`, -DAY * (n / 4));
    for (const who of [nick, nora, bea]) drop(who, 'shared', -HOUR);
    drop(nick, 'nearly', -60 * DAY + HOUR);
    drop(nick, 'over', -60 * DAY - HOUR);
    for (const name of ['c', 'a', 'b']) drop(otto, name, -DAY);
  },
  async tell({ get, post, delete: remove, databaseRefuses, world, town }) {
    const { nick, nora, bea, otto, kid } = town;
    const again = seconds.get(world)!;
    for (const who of [nick, nora, bea, otto, kid]) await get(who, BROWSERS);
    // Whoever takes it, it is taken.
    await post(kid, BROWSERS, { endpoint: at('shared'), keys });
    for (const who of [nick, nora, bea]) await get(who, BROWSERS);
    const { json } = await post(otto, BROWSERS, { endpoint: at('a'), keys });
    // Too late: remembered for the next sign-in.
    for (const [who, name] of [[again.ended!, 'x'], [again.ended!, 'old-3'], [again.expired!, 'y'], [again.unknown!, 'z'], [again.borrowed!, 'b']] as const) {
      await post(who, BROWSERS, { endpoint: at(name), keys });
      await get(who, BROWSERS);
    }
    await remove(otto, `${BROWSERS}/${(json as { subscription: { id: string } }).subscription.id}`);
    await get(otto, BROWSERS);
    // It goes also when it can't be remembered.
    await databaseRefuses('INSERT ON dropped_push_endpoints');
    await post(again.ended!, BROWSERS, { endpoint: at('forgotten'), keys });
    await get(again.ended!, BROWSERS);
    await databaseRefuses(null);
  },
};

/** Takes half a minute: a browser's push service that is slow is waited for. */
const slow: Story = {
  name: 'devices: a browser that is slow',
  alone: 'each program counts for itself how often a push service was slow',
  more(world, { kid, bea, nick, nora }) {
    world.browser(kid, '201-after-4900');
    world.browser(kid, '201-after-100');
    world.browser(nick, '404-after-4900');
    world.browser(bea, '201-after-10500', {}, 'other.203-0-113-7.test');
    world.browser(nora, '500-after-1000');
  },
  async tell({ post, again, town }) {
    const { nora, kid, nick, bea, dms } = town;
    // The fourth time it isn't asked any more.
    for (let n = 0; n < 4; n++) {
      again('poke-user', 'poke-target');
      await post(bea, `/channels/${dms.childFriend}/poke`, { pokeType: 'poke' });
    }
    await post(nora, `/channels/${dms.open}/poke`, { pokeType: 'heart' });
    await post(nick, `/channels/${dms.open}/poke`, { pokeType: 'heart' });
    await post(kid, `/channels/${dms.childFriend}/poke`, { pokeType: 'heart' });
  },
};

export default [browsers, phones, wrong, many, dropped, slow] satisfies Story[];
