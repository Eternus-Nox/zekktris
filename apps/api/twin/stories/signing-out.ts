import { device, from, leftBehind, signedIn, type Device } from '../browser';
import type { Story } from '../twin';
import type { Person, World } from '../world';

const HOUR = 3_600_000;
const SESSIONS = '/users/@me/sessions';
const LOGOUT = '/auth/logout';
const BEACON = '/auth/disconnect-beacon';
const REFRESH = '/auth/refresh';

const devices = new WeakMap<World, Record<string, Device>>();

const byCookie: Story = {
  name: 'signing out: by the cookie',
  more(world, { nick, nora, bea, otto, dan, ban, kid }) {
    const all = {
      phone: device(world, nick), browser: device(world, nick), tab: device(world, nora), other: device(world, nora), revoked: device(world, bea, { revoked_at: world.at(-HOUR) }), expired: device(world, bea, { expires_at: world.at(-HOUR) }),
      deleted: device(world, dan), banned: device(world, ban), refused: device(world, otto), late: device(world, kid),
    };
    devices.set(world, all);
    for (const one of Object.values(all)) leftBehind(world, { ...one, id: one.id });
  },
  async tell({ get, post, change, redisRefuses, world, town }) {
    const { phone, browser, tab, other, revoked, expired, deleted, banned, refused, late } = devices.get(world)! as Record<string, Device> & Record<'phone' | 'browser' | 'tab' | 'other' | 'revoked' | 'expired' | 'deleted' | 'banned' | 'refused' | 'late', Device>;
    const logout = (who: Device, ended?: string) => post(null, LOGOUT, undefined, from(who, ended === undefined ? {} : { 'x-ended-session': ended }));
    await post(null, LOGOUT);
    await post(town.nick, LOGOUT);
    for (const cookie of ['zekktris_refresh=', 'zekktris_refresh=x', `zekktris_refresh=${'y'.repeat(43)}`]) await post(null, LOGOUT, undefined, { headers: { cookie } });
    await logout(phone);
    await logout(phone);
    await get(phone, SESSIONS);
    await get(browser, SESSIONS);
    await post(null, REFRESH, undefined, from(phone));
    // The page names the one it means.
    for (const named of [phone.session, '', 'x', '0', ` ${browser.session}`]) await logout(browser, named);
    await logout(browser, browser.session);
    // A renewal was on its way.
    const renewed = signedIn(tab, await post(null, REFRESH, undefined, from(tab)));
    await logout(tab, other.session);
    await logout(tab, tab.session);
    for (const one of [tab, renewed, other]) await post(null, REFRESH, undefined, from(one));
    // Also long after that.
    await post(null, REFRESH, undefined, from(late));
    await change(`UPDATE sessions SET last_used_at = '${world.at(-HOUR)}' WHERE id = ${late.session}`);
    await logout(late);
    for (const one of [revoked, expired, deleted, banned]) await logout(one);
    redisRefuses(/revoked/);
    await logout(refused);
    redisRefuses(null);
    await get(refused, SESSIONS);
    await post(null, REFRESH, undefined, from(refused));
    await post(null, LOGOUT, { any: 'thing' }, { shaken: true, ...from(other) });
  },
};

const closedTab: Story = {
  name: 'signing out: a tab that is closed',
  more(world, { nick, nora, bea, dan, ban }) {
    devices.set(world, { open: device(world, nick), renewed: device(world, nora), revoked: device(world, bea, { revoked_at: world.at(-HOUR) }), expired: device(world, bea, { expires_at: world.at(-HOUR) }), deleted: device(world, dan), banned: device(world, ban) });
  },
  async tell({ post, world, town }) {
    const all = devices.get(world)!;
    await post(null, BEACON);
    await post(town.nick, BEACON);
    for (const cookie of ['zekktris_refresh=', 'zekktris_refresh=x', `zekktris_refresh=${'y'.repeat(43)}`]) await post(null, BEACON, undefined, { headers: { cookie } });
    for (const one of Object.values(all)) await post(null, BEACON, undefined, from(one));
    const next = signedIn(all.renewed!, await post(null, REFRESH, undefined, from(all.renewed!)));
    for (const one of [all.renewed!, next]) await post(null, BEACON, undefined, from(one));
    await post(null, BEACON, { any: 'thing' }, { shaken: true, ...from(all.open!) });
  },
};

const one: Story = {
  name: 'signing out: one of the list',
  more(world, { nick, nora, bea, otto }) {
    const all = {
      here: device(world, nick, { user_agent: 'Mozilla/5.0 (é)', ip_address: '203.0.113.1' }), there: device(world, nick, { user_agent: '', ip_address: '::1' }), old: device(world, nick, { last_used_at: world.at(-90 * 24 * HOUR), ip_address: 'unknown' }),
      revoked: device(world, nick, { revoked_at: world.at(-HOUR) }), expired: device(world, nick, { expires_at: world.at(-1000) }), hers: device(world, nora), many: device(world, bea), refused: device(world, otto), second: device(world, otto),
    };
    devices.set(world, all);
    for (const name of ['here', 'there', 'hers', 'refused'] as const) leftBehind(world, all[name]);
    // Some at the same moment.
    for (let n = 0; n < 40; n++) device(world, bea, { last_used_at: world.at(-HOUR * (1 + Math.floor(n / 4))) });
    world.turn('sessions');
  },
  async tell({ get, post, delete: remove, redisRefuses, world, town }) {
    const { here, there, old, revoked, expired, hers, many, refused, second } = devices.get(world)! as Record<string, Device> & Record<'here' | 'there' | 'old' | 'revoked' | 'expired' | 'hers' | 'many' | 'refused' | 'second', Device>;
    for (const who of [...town.everyone, ...town.bots, null, here, there, revoked, expired, many]) await get(who, SESSIONS);
    await get(here, `${SESSIONS}?a=1`, { shaken: true });
    const end = (who: Person | null, { session }: Person) => remove(who, `${SESSIONS}/${session}`);
    for (const who of [town.nora, town.lena, town.dan, town.bob, null]) await end(who, there);
    await end(here, there);
    await end(here, there);
    await get(there, SESSIONS);
    await post(null, REFRESH, undefined, from(there));
    for (const which of [revoked, expired, hers, { ...hers, session: '12345' }]) await end(here, which);
    await get(town.nick, '/users/@me/push-subscriptions');
    await remove(here, `${SESSIONS}/${old.session}`, undefined, { shaken: true });
    // The one it is asked from.
    await end(here, here);
    await get(here, SESSIONS);
    await get(town.nick, SESSIONS);
    redisRefuses(/quicklogin|revoked/);
    await end(second, refused);
    redisRefuses(null);
    await get(refused, SESSIONS);
    await get(second, SESSIONS);
  },
};

const others: Story = {
  name: 'signing out: all the others',
  more(world, { nick, nora, bea, dan, otto, kid, timo, mona, pete }) {
    const all = {
      here: device(world, nick), there: device(world, nick), revoked: device(world, nick, { revoked_at: world.at(-HOUR) }), expired: device(world, nick, { expires_at: world.at(-1000) }),
      hers: device(world, nora), hers2: device(world, nora), beas: device(world, bea), gone: device(world, dan), gone2: device(world, dan), refused: device(world, otto), alone: device(world, kid), over: device(world, timo, { revoked_at: world.at(-HOUR) }), left: device(world, timo),
      kept: device(world, mona), lost: device(world, mona), petes: device(world, pete), petes2: device(world, pete),
    };
    devices.set(world, all);
    for (const name of ['here', 'there', 'hers', 'hers2', 'beas', 'gone', 'gone2', 'refused', 'alone', 'left', 'kept', 'lost', 'petes', 'petes2'] as const) {
      if (name !== 'there' && name !== 'hers2' && name !== 'gone2') leftBehind(world, all[name]);
      else world.browser(all[name], '201');
    }
    // From before they belonged to a session.
    for (const [who, token] of [[nick, 'cafe'], [nora, 'cafe1'], [timo, 'cafe2']] as const) {
      world.phone(who, 'ios', token, { session_id: null });
      world.browser(who, '201', { session_id: null });
    }
    // As many as are remembered, and more.
    for (let n = 0; n < 199; n++) world.add('dropped_push_endpoints', { user_id: nora.id, endpoint_hash: String(n).padStart(64, '0'), dropped_at: world.at(-HOUR * (n + 1)) });
    for (let n = 0; n < 203; n++) world.browser(bea, '201', { session_id: null });
  },
  async tell({ get, post, delete: remove, databaseRefuses, redisRefuses, world, town }) {
    const { here, there, hers, beas, gone, refused, over, left, kept, lost, petes, petes2 } = devices.get(world)! as Record<string, Device> & Record<'here' | 'there' | 'hers' | 'beas' | 'gone' | 'refused' | 'over' | 'left' | 'kept' | 'lost' | 'petes' | 'petes2', Device>;
    for (const who of [town.lena, town.bob, null]) await remove(who, SESSIONS);
    await remove(here, SESSIONS);
    await remove(here, SESSIONS);
    for (const who of [here, there]) {
      await get(who, SESSIONS);
      await post(null, REFRESH, undefined, from(who));
    }
    for (const [who, query] of [[hers, 'registersPushAgain=true'], [beas, 'registersPushAgain=false&registersPushAgain=true'], [gone, 'registersPushAgain=TRUE'], [over, 'registersPushAgain'], [left, 'registersPushAgain=true&registersPushAgain=no']] as const) {
      await remove(who, `${SESSIONS}?${query}`);
      await get(who, '/users/@me/push-subscriptions');
      await get(who, '/users/@me/device-tokens');
    }
    redisRefuses(/quicklogin|revoked/);
    await remove(refused, SESSIONS);
    redisRefuses(null);
    await remove(town.kid, SESSIONS, undefined, { shaken: true });
    // They go also when they can't be remembered, whatever the reason.
    for (const [who, other, why] of [[kept, lost, undefined], [petes, petes2, '53100']] as const) {
      await databaseRefuses('INSERT ON dropped_push_endpoints', why);
      for (const which of [`/${other.session}`, '', '?registersPushAgain=true']) {
        await remove(who, SESSIONS + which);
        await get(who, '/users/@me/push-subscriptions');
        await get(who, '/users/@me/device-tokens');
      }
      await databaseRefuses(null);
    }
  },
};

export default [byCookie, closedTab, one, others] satisfies Story[];
