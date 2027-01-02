import { device, from, leftBehind, mail, PASSWORD, passwords, signedIn, type Device } from '../browser';
import type { Story, Twin } from '../twin';
import type { Person, Town, World } from '../world';

const HOUR = 3_600_000;
const REFRESH = '/auth/refresh';
const SESSIONS = '/users/@me/sessions';

const devices = new WeakMap<World, Record<string, Device>>();
const put = <T extends Record<string, Device>>(world: World, all: T): T => {
  devices.set(world, all);
  return all;
};

const refresh = (twin: Twin, at: Device, more: Record<string, string> = {}) => twin.post(null, REFRESH, undefined, from(at, more));
/** Goes on with what it got. */
async function renew(twin: Twin, at: Device, more: Record<string, string> = {}): Promise<Device> {
  const answer = await refresh(twin, at, more);
  return answer.status === 200 ? signedIn(at, answer) : at;
}
const renewedAgo = (twin: Twin, { session }: Person, seconds: number) => twin.change(`UPDATE sessions SET last_used_at = '${new Date(Date.now() - seconds * 1000).toISOString()}' WHERE id = ${session}`);

const again: Story = {
  name: 'renewing: again and again',
  more(world, { nick, nora }) {
    put(world, { phone: device(world, nick), browser: device(world, nora) });
  },
  async tell(twin) {
    const { get, town, world } = twin;
    const { phone, browser } = devices.get(world)!;
    let at = phone!;
    for (let n = 0; n < 5; n++) {
      at = await renew(twin, at, n % 2 ? { 'user-agent': `Phone ${n}`, 'x-forwarded-for': `203.0.113.${n}` } : {});
      await get(at, SESSIONS);
    }
    // The first token of that chain is nobody's any more.
    await refresh(twin, phone!);
    await renew(twin, at);
    // Another one of the same person is not touched by it.
    await get(town.nick, SESSIONS);
    for (const cookie of [
      '', 'zekktris_refresh', 'zekktris_refresh=', 'zekktris_refresh="', 'other=1', 'zekktris_refresh=x', `zekktris_refresh=${'x'.repeat(43)}`, `zekktris_refresh=${'é'.repeat(43)}`, `zekktris_refresh=${'%C3%A9'.repeat(9)}`,
      browser!.cookie.replace('zekktris_refresh', 'Zekktris_refresh'), browser!.cookie.replace('=', '=,'), `${browser!.cookie},`, `${browser!.cookie}x`, `x${browser!.cookie}`,
    ]) await twin.post(null, REFRESH, undefined, { headers: { cookie } });
    await twin.post(null, REFRESH);
    // Any of these is right. (The first token is the same on both sides, so it
    // can be written in another way.)
    const [name, token] = browser!.cookie.split('=') as [string, string];
    let now = token;
    for (const written of [
      (t: string) => `${name}=${t.replace('_', '%5F')}`, (t: string) => ` ${name} = ${t} ;`, (t: string) => `a=1; ${name}="${t}"; b=2`, (t: string) => `${name}="x y"; ${name}=é; ${name}=${t}; ${name}=other`,
      (t: string) => `;;=;${name};${name}=${t}`, (t: string) => `\t${name}\t=\t${t}\t`,
    ]) {
      const answer = await twin.post(null, REFRESH, undefined, { headers: { cookie: written(now) } });
      if (answer.status === 200) now = signedIn(browser!, answer).cookie.split('=')[1]!;
    }
    await twin.post(null, REFRESH, undefined, { headers: { cookie: ['a=1', `${name}=${now}`] } });
    await twin.post(null, REFRESH, { any: 'thing' }, { shaken: true, ...from(at) });
    await get(town.nora, SESSIONS);
  },
};

/** Has renewed its session and comes with the token before. What was kept for
 *  that can't be read. */
function unreadable(world: World, who: Person, kept: string): Device {
  const at = device(world, who);
  const row = world.tables.get('sessions')!.find(({ id }) => id === at.session)!;
  const before = String(row.refresh_token_hash);
  Object.assign(row, { previous_refresh_token_hash: before, refresh_token_hash: `after ${before}`.slice(0, 64), last_used_at: world.at(0) });
  world.redis.push(['HSET', `zekktris:refreshreplay:${before}`, 'v', kept, 'n', '0']);
  return at;
}

const lost: Story = {
  name: 'renewing: an answer that was lost',
  more(world, { nick, nora, otto, bea, pete, kid }) {
    put(world, {
      often: device(world, nick), accented: device(world, nora), moved: device(world, otto), other: device(world, bea), late: device(world, pete), chain: device(world, kid), unsealed: device(world, nick), taken: device(world, nora), counted: device(world, otto),
      ...Object.fromEntries(['', 'AAAA', 'A'.repeat(36), 'A'.repeat(38) + '==', 'A'.repeat(200), 'é'].map((kept, i) => [`unreadable${i}`, unreadable(world, kid, kept)])),
    });
    const { other, late, taken } = devices.get(world)!;
    for (const one of [other!, late!, taken!]) leftBehind(world, one);
  },
  async tell(twin) {
    const { get, town, world } = twin;
    const { often, accented, moved, other, late, chain, unsealed, taken, counted } = devices.get(world)! as Record<'often' | 'accented' | 'moved' | 'other' | 'late' | 'chain' | 'unsealed' | 'taken' | 'counted', Device>;
    // Three times, and what comes back is good.
    await refresh(twin, often);
    const back = await renew(twin, often);
    await get(back, SESSIONS);
    for (let n = 0; n < 4; n++) await refresh(twin, often);
    await refresh(twin, back);
    // By the same browser only.
    const agent = { 'user-agent': 'Browser (é ü ß)' };
    await refresh(twin, accented, agent);
    await refresh(twin, accented, { 'user-agent': 'Browser' });
    await refresh(twin, accented);
    await renewedAgo(twin, accented, 10);
    await refresh(twin, await renew(twin, accented, agent), agent);
    // What is behind the 512th character isn't looked at.
    const long = 'é'.repeat(512);
    await refresh(twin, moved, { 'user-agent': `${long}1` });
    // From another place, and at once: that is noted.
    await refresh(twin, moved, { 'user-agent': `${long}2`, 'x-forwarded-for': '203.0.113.77' });
    await refresh(twin, moved, { 'user-agent': long, 'x-forwarded-for': '203.0.113.77' });
    // From another browser it can't be opened, and later it counts as stolen.
    await refresh(twin, other);
    await renewedAgo(twin, other, 117);
    await refresh(twin, other, { 'user-agent': 'x' });
    await renewedAgo(twin, other, 121);
    await get(town.bea, '/users/@me/push-subscriptions');
    await refresh(twin, other);
    await refresh(twin, other);
    await get(other, SESSIONS);
    await get(town.bea, SESSIONS);
    for (let i = 0; i < 6; i++) await refresh(twin, devices.get(world)![`unreadable${i}`]!);
    // Nobody has it any more.
    const next = await renew(twin, late);
    twin.forget(/^zekktris:refreshreplay:/);
    await refresh(twin, late);
    await renew(twin, next);
    await refresh(twin, late);
    await renewedAgo(twin, late, 200);
    await refresh(twin, next);
    // Redis is away.
    twin.redisRefuses(/refreshreplay/);
    const renewed = await renew(twin, unsealed);
    await refresh(twin, unsealed);
    await renewedAgo(twin, unsealed, 10);
    await refresh(twin, unsealed);
    twin.redisRefuses(null);
    await refresh(twin, renewed);
    // Only when one of the three times is spent, or when somebody should be told.
    await refresh(twin, counted);
    await renewedAgo(twin, counted, 10);
    for (const names of [/HINCRBY/, /SADD/, null]) {
      twin.redisRefuses(names);
      await refresh(twin, counted);
    }
    twin.redisRefuses(/quicklogin|revoked/);
    await refresh(twin, taken);
    await renewedAgo(twin, taken, 300);
    await refresh(twin, taken);
    twin.redisRefuses(null);
    // Again and again the answer gets lost: somebody should look at that. Once.
    let at = chain;
    for (let n = 0; n < 8; n++) {
      await refresh(twin, at);
      await renewedAgo(twin, at, 3);
      await refresh(twin, at);
      at = await renew(twin, at);
    }
    await get(at, SESSIONS);
  },
};

const together: Story = {
  name: 'renewing: several tabs at the same instant',
  more(world, { nick, nora, bea }) {
    put(world, { two: device(world, nick), three: device(world, nora), many: device(world, bea) });
  },
  async tell(twin) {
    const { get, world } = twin;
    for (const [who, tabs] of [['two', 2], ['three', 3], ['many', 6]] as const) {
      let at = devices.get(world)![who]!;
      for (let n = 0; n < 6; n++) {
        const answers = await twin.atOnce(tabs, null, 'POST', REFRESH, undefined, from(at));
        at = signedIn(at, answers[0]!);
        await get(at, SESSIONS);
      }
    }
  },
};

const notAnyMore: Story = {
  name: 'renewing: whoever may not any more',
  more(world, town: Town) {
    const { nick, nora, bea, otto, ban, dan, lena, kid, pete, mona, timo } = town;
    const change = (who: Person, more: Record<string, unknown>) => Object.assign(world.tables.get('users')!.find(({ id }) => id === who.id)!, more);
    change(otto, { banned_at: world.at(-HOUR), banned_until: world.at(-1000) });
    change(town.family.gus, { banned_at: world.at(-HOUR), banned_until: world.at(HOUR) });
    change(kid, { email_verified: false });
    put(world, {
      banned: device(world, ban), deleted: device(world, dan), free: device(world, otto), fora: device(world, town.family.gus), unproven: device(world, kid), signedout: device(world, lena), revoked: device(world, nick, { revoked_at: world.at(-HOUR) }),
      expired: device(world, nora, { expires_at: world.at(-1000) }), soon: device(world, nora), then: device(world, bea), gone: device(world, pete), ended: device(world, mona), last: device(world, timo),
    });
  },
  async tell(twin) {
    const { get, change, world, delete: remove } = twin;
    const all = devices.get(world)!;
    for (const name of ['banned', 'deleted', 'free', 'fora', 'unproven', 'signedout', 'revoked', 'expired']) {
      await refresh(twin, all[name]!);
      await refresh(twin, all[name]!);
    }
    const { soon, then, gone, ended, last } = all as Record<'soon' | 'then' | 'gone' | 'ended' | 'last', Device>;
    // Is over between the two.
    await refresh(twin, soon);
    await change(`UPDATE sessions SET expires_at = '${world.at(-1000)}' WHERE id = ${soon.session}`);
    await refresh(twin, soon);
    // Was banned between the two.
    await refresh(twin, then);
    await change(`UPDATE users SET banned_at = now() WHERE id = ${then.id}`);
    await refresh(twin, then);
    await change(`UPDATE users SET banned_until = '${world.at(-1000)}' WHERE id = ${then.id}`);
    await refresh(twin, then);
    await refresh(twin, gone);
    await change(`UPDATE users SET deleted_at = now() WHERE id = ${gone.id}`);
    await refresh(twin, gone);
    const now = await renew(twin, ended);
    await remove(twin.town.mona, `${SESSIONS}/${ended.session}`);
    for (const one of [ended, now]) await refresh(twin, one);
    await get(now, SESSIONS);
    // Stolen, though its time is over.
    await refresh(twin, last);
    await renewedAgo(twin, last, 500);
    await change(`UPDATE sessions SET expires_at = '${world.at(-1000)}' WHERE id = ${last.session}`);
    await refresh(twin, last);
  },
};

/** What happens after the session was found, and before its token is replaced. */
const IN_THIS_MOMENT = {
  banned: 'UPDATE users SET banned_at = now() WHERE id = NEW.user_id; RETURN NEW',
  deleted: 'UPDATE users SET deleted_at = now() WHERE id = NEW.user_id; RETURN NEW',
  signedOut: 'UPDATE sessions SET revoked_at = now() WHERE id = OLD.id; RETURN NULL',
  expired: "UPDATE sessions SET expires_at = '2026-01-01' WHERE id = OLD.id; RETURN NULL",
  // Another tab was faster, and what it got can't be found.
  overtaken: 'RETURN NULL',
};

const inThisMoment: Story = {
  name: 'renewing: over in this moment',
  more(world, { nora, kid, nick, bea, mona }) {
    put(world, { banned: device(world, nora), deleted: device(world, kid), signedOut: device(world, nick), expired: device(world, bea), overtaken: device(world, mona) });
  },
  async tell(twin) {
    for (const [name, what] of Object.entries(IN_THIS_MOMENT)) {
      const at = devices.get(twin.world)![name]!;
      await twin.meanwhile('UPDATE OF refresh_token_hash ON sessions', what, () => refresh(twin, at));
      await refresh(twin, at);
      await twin.get(at, SESSIONS);
    }
  },
};

/** As of its last renewal: an app is updated and stays signed in. */
const whatItIs: Story = {
  name: 'renewing: an app says what it is',
  more(world, { nick }) {
    passwords(world);
    put(world, { phone: device(world, nick) });
  },
  async tell(twin) {
    const { get, post, town, world } = twin;
    const app = (said: string) => ({ 'x-zekktris-app': said });
    let at = devices.get(world)!.phone!;
    for (const more of [{}, app('ios/6.0.18'), {}, app('ios/6.1.20; more'), app(''), app('ios'), app('iOS/7'), app('ios/é'), app('ios/7, ios/8')]) {
      at = await renew(twin, at, more);
      await get(at, SESSIONS);
    }
    for (const said of ['web/20270101.2035', 'x']) {
      const { nick } = town;
      await get(signedIn(nick, await post(null, '/auth/login', { email: mail(world, nick), password: PASSWORD }, { headers: app(said) })), SESSIONS);
    }
  },
};

export default [again, lost, together, notAnyMore, inThisMoment, whatItIs] satisfies Story[];
