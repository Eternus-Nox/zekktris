/** How somebody shows themselves: their name, pictures, status, and whether
 *  they are here at all. And the birthday, the username, and the end of it. */
import { change, device, from, leftBehind, mail, PASSWORD, passwords, SECRET, secondFactor, shown, type Device } from '../browser';
import type { Json } from '../json';
import { KEY, type Person, type Town, type World } from '../world';
import type { Row } from '../side';
import type { Story } from '../twin';
import { NAMES } from './small-changes-of-people';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ME = '/users/@me';
const OLD_IPHONE = 'Zekktris/71 CFNetwork/3860.300.31 Darwin/25.2.0';
/** All that ever asked: old phones and the old desktop app set Away by themselves. */
const AGENTS = [undefined, OLD_IPHONE, 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/142 Electron/39.2.0 Safari/537.36', 'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Safari/604.1', 'ktor-client', 'okhttp/5.3.0'];

/** Everyone who can hold a token. */
function anyone(world: World, town: Town): Array<Person | null> {
  const nobody = { ...town.nick, name: 'gone', token: `Bearer ${world.token('12345', '12345')}` };
  return [...town.everyone, ...town.bots, ...Object.values(town.family), nobody, null];
}

/** All that can be changed at once, but the status. */
const ALL: { [key: string]: Json } = {
  displayName: 'somebody new', bio: 'Two lines\nof it', customStatus: 'planting', customStatusEmoji: '🌷', customStatusExpiresAt: '2031-01-02T03:04:05.678Z', locale: 'nl-BE', avatarDecoration: 'glow',
  achievementsPublic: true, notifyAchievements: true, notifyReactions: false, showSubscriptionTier: false, dmReadReceiptsEnabled: false, allowDmsFromServerMembers: true,
  publicKey: `${'A9+/'.repeat(10)}abc=`, tagLabel: ' é1 ', tagColor: '#A0b1C2', staffColor: '#0a0B0c', staffGlow: true,
};

/** Asks with each of these agents in turn. */
const by = (agent: string | undefined) => (agent === undefined ? {} : { headers: { 'user-agent': agent } });

const stored = new WeakMap<World, string[]>();

const all: Story = {
  name: 'profile: everyone changes all of it',
  more(world, town) {
    for (const who of [town.nora, town.bea]) change(world, who, { avatar_url: world.picture(), banner_url: world.picture() });
    stored.set(world, [world.picture(), world.picture()]);
  },
  async tell({ get, patch, world, town }) {
    const { nick, nora, bea, stan, moda, olga, garden, channels } = town;
    for (const who of anyone(world, town)) {
      await patch(who, ME, ALL);
      await patch(who, ME, { staffColor: null });
      await patch(who, ME, { staffGlow: false, status: 'dnd' });
      await get(who, ME);
    }
    // Each alone, there and gone again.
    for (const who of [nora, stan, moda, olga]) {
      for (const [name, value] of Object.entries(ALL)) {
        await patch(who, ME, { [name]: value });
        if (typeof value === 'boolean') await patch(who, ME, { [name]: !value });
        else if (name !== 'displayName' && name !== 'locale') await patch(who, ME, { [name]: null });
      }
      await get(who, ME);
      await get(nick, `/users/${who.id}`);
      await get(nick, `/guilds/${garden}/members`);
    }
    // Their pictures. The old ones go, unless something else shows them.
    const [mine, theirs] = stored.get(world)! as [string, string];
    const other = `/cdn/77/${KEY}/a.png`;
    for (const pictures of [
      { avatarUrl: mine }, { avatarUrl: mine, bannerUrl: mine }, { avatarUrl: theirs }, { bannerUrl: null }, { avatarUrl: null, bannerUrl: other }, { bannerUrl: `${other}?x=1` }, { avatarUrl: '/cdn/avatars/olga.webp' },
      { avatarUrl: '/cdn/' }, { avatarUrl: '/cdn/../a' }, { avatarUrl: 'https://example.test/a.png' }, { bannerUrl: 'cdn/a' }, { bannerUrl: `/cdn/${'x'.repeat(2043)}` }, { bannerUrl: `/cdn/${'x'.repeat(2044)}` }, { avatarUrl: '' }, { avatarUrl: null, bannerUrl: null },
    ] as Json[]) for (const who of [nora, bea]) await patch(who, ME, pictures);
    await get(nora, `/channels/${channels.general}/messages`);
  },
};

const wrong: Story = {
  name: 'profile: with something wrong',
  alone: 'each program looks at the list of words a few times a minute, unless it has changed it itself',
  async tell({ get, post, patch, town }) {
    const { nick, nora, stan, dan } = town;
    for (const [word, severity] of [['weeds', 'blocked'], ['nettle', 'watch']] as const) await post(stan, '/admin/security/words', { word, severity });
    for (const name of [...NAMES, 'nett', 'net', 'ne\u00adt', 'tag', 'tags\u200b', 'a\nb', 'x'.repeat(1024), '5']) {
      await patch(nora, ME, { displayName: name });
      await patch(nora, ME, { tagLabel: name });
      await patch(nora, ME, { bio: name, customStatus: name });
      await patch(nora, ME, { customStatusEmoji: name, avatarDecoration: name });
      await get(nora, ME);
    }
    for (const word of ['ass', 'ASS', 'a\u00adss', 'ａｓｓ', 'fag', 'F A G']) {
      await patch(nora, ME, { tagLabel: word });
      await patch(nora, ME, { displayName: word, tagLabel: word });
    }
    for (const long of [128, 129, 200, 201, 5000]) for (const text of ['x', '🌷', '\u200b']) await patch(nora, ME, { bio: text.repeat(long), customStatus: text.repeat(long) });
    for (const text of ['x', '🌷']) for (const long of [200, 201]) await patch(nora, ME, { bio: text.repeat(long) });
    // What Node reads from the database of the first hundred years is in ours.
    for (const customStatusExpiresAt of ['2026-02-30T00:00:00Z', '2020-01-01T00:00:00Z', '2026-12-31T23:59:59.9999999Z', '0000-01-01T00:00:00Z', '0100-01-01T00:00:00Z', '9999-12-31T23:59:59Z', '2026-12-31T23:59:59+01:00', '2026-12-31', '', 5]) {
      await patch(nora, ME, { customStatusExpiresAt });
    }
    for (const locale of ['', 'x', 'xx', ' ', 'x'.repeat(35), 'x'.repeat(36), '🌷', '🌷🌷', null]) await patch(nora, ME, { locale });
    for (const avatarDecoration of ['', 'none', 'None', ' ', '🌷'.repeat(32), '🌷'.repeat(33)]) await patch(nora, ME, { avatarDecoration });
    for (const publicKey of ['A'.repeat(39), 'A'.repeat(40), 'A'.repeat(64), 'A'.repeat(65), `${'A'.repeat(43)}-`, `${'A'.repeat(43)}\n`, '', '=']) await patch(nora, ME, { publicKey });
    for (const colour of ['#abcdef', '#ABCDEF', 'abcdef', '#abc', '#abcdeg', '#abcdef\n', '', '#１23456']) await patch(stan, ME, { tagColor: colour, staffColor: colour });
    for (const body of [{}, { other: 1 }, { statusSource: 'manual' }, { statusSource: 'auto' }, { status: 'offline' }, { status: 'Online' }, { displayName: undefined }, { displayName: 'x', status: 'gone', locale: 5 }] as Json[]) await patch(nick, ME, body);
    await patch(dan, ME, { displayName: 'back again' });
    await patch(nora, ME, { ...ALL, status: 'idle', statusSource: 'manual', avatarUrl: '/cdn/a', bannerUrl: '/cdn/b' }, { shaken: true });
    await get(nora, ME);
  },
};

/** What the programs that hold connections say about somebody's devices. A time
 *  that is still to come never gets old. */
function connected(world: World, who: Person, ...entries: Array<{ [key: string]: number }>): void {
  for (const [n, entry] of entries.entries()) world.redis.push(['HSET', `zekktris:presence:u:${who.id}`, `gateway-${n}`, JSON.stringify({ t: world.now + DAY, ...entry })]);
}

/** Everyone who says where they are, by what is connected of them. */
function devices(world: World, { olga, adam, mona, nora, pete, otto, bea, timo, kid, pam, stan }: Town): void {
  connected(world, olga, { l: 1, a: 1, r: 1 });
  connected(world, adam, { l: 1, a: 0 });
  connected(world, mona, { l: 1, a: 0 }, { l: 2, a: 1, r: 1 });
  // An old phone that may have set Away by itself, alone and with others.
  connected(world, nora, { l: 1, a: 1, g: 1 });
  connected(world, pete, { l: 2, a: 1, g: 1 });
  connected(world, otto, { l: 2, a: 2, r: 1, g: 1 });
  // Has just closed the last one.
  connected(world, bea, { l: 1, a: 0, h: 1, ha: 1, hr: 1 });
  connected(world, timo, { l: 1, a: 0, h: 1, ha: 1 }, { l: 1, a: 0 });
  // Long ago, and in a way that nobody writes.
  connected(world, kid, { l: 1, a: 1, t: world.now - DAY });
  world.redis.push(['HSET', `zekktris:presence:u:${pam.id}`, 'x', 'nothing', 'y', '{"l":1}', 'z', `{"l":1,"a":1,"t":${world.now + DAY}}`]);
  world.redis.push(['SET', `zekktris:presence:u:${stan.id}`, 'of another kind']);
}

const status: Story = {
  name: 'profile: a status',
  more: devices,
  async tell({ get, patch, town }) {
    const { olga, adam, mona, nick, nora, pete, otto, bea, timo, kid, pam, stan, garden } = town;
    const people = [olga, adam, mona, nick, nora, pete, otto, bea, timo, kid, pam, stan];
    for (const who of people) {
      for (const [n, wanted] of ['idle', 'online', 'idle', 'idle', 'dnd', 'idle', 'invisible', 'invisible', 'idle', 'online'].entries()) {
        for (const statusSource of [undefined, 'manual', 'auto']) {
          await patch(who, ME, { status: wanted, ...(statusSource && { statusSource }) }, by(AGENTS[(n + people.indexOf(who)) % AGENTS.length]));
        }
      }
      await get(who, ME);
    }
    // An old phone goes away by itself and comes back, whatever was picked in between.
    for (const who of [olga, nora, otto, nick]) {
      for (const agent of AGENTS) {
        await patch(who, ME, { status: 'online', statusSource: 'manual' });
        await patch(who, ME, { status: 'idle' }, by(agent));
        await patch(who, ME, { status: 'online', statusSource: 'manual' }, by(agent));
        await patch(who, ME, { status: 'idle' }, by(agent));
        await patch(who, ME, { status: 'dnd', statusSource: 'manual', displayName: 'Busy' });
        await patch(who, ME, { status: 'idle' }, by(agent));
        await patch(who, ME, { status: 'online' }, by(agent));
      }
    }
    await get(nick, `/guilds/${garden}/members`);
  },
};

const away: Story = {
  name: 'profile: a status while something is amiss',
  more: devices,
  async tell({ get, patch, atOnce, redisRefuses, town }) {
    const { olga, mona, nick, nora, pete } = town;
    redisRefuses(/presence:u:/);
    for (const who of [olga, mona, nick, nora, pete]) {
      for (const wanted of ['dnd', 'idle', 'invisible', 'online']) await patch(who, ME, { status: wanted }, by(OLD_IPHONE));
      await get(who, ME);
    }
    redisRefuses(null);
    for (const who of [olga, mona, nick, nora, pete]) await patch(who, ME, { status: 'online' }, by(OLD_IPHONE));
    // Twice the same, in one moment.
    await atOnce(2, olga, 'PATCH', ME, { status: 'invisible', statusSource: 'manual' });
    await atOnce(2, mona, 'PATCH', ME, { status: 'dnd', statusSource: 'manual' });
    for (const who of [olga, mona]) await get(who, ME);
  },
};

const NAME = `${ME}/username`;
const TRIES = 'step-up-verify';

const names: Story = {
  name: 'profile: another username',
  alone: 'each program looks at the list of words a few times a minute, unless it has changed it itself',
  more(world, { nora, bea, otto, mona, timo }) {
    passwords(world);
    for (const [who, days] of [[nora, 91], [bea, 89], [otto, 0.5], [mona, 90], [timo, -1]] as const) change(world, who, { username_changed_at: world.at(-days * DAY + 60_000) });
  },
  async tell({ get, post, patch, again, atOnce, change, world, town }) {
    const { nick, nora, olga, adam, stan, dan, pete, garden } = town;
    for (const [n, who] of anyone(world, town).entries()) {
      await patch(who, NAME, { username: `new_${n}`, currentPassword: PASSWORD });
      await patch(who, NAME, { username: `newer_${n}`, currentPassword: PASSWORD });
      await get(who, `${NAME}-change-eligibility`);
      await get(who, ME);
    }
    const eligible = () => change('UPDATE users SET username_changed_at = NULL');
    await eligible();
    for (const [word, severity] of [['weeds', 'blocked'], ['nettle', 'watch']] as const) await post(stan, '/admin/security/words', { word, severity });
    const taken = [`olga_${world.number}`, `dan_${world.number}`, `Pete_${world.number}`];
    for (const username of [...NAMES, ...taken, 'new_0', ' NEW_0 ', 'a', 'ab', 'a..b', '.a', 'a.', '..', '_', '__', 'A.B_c', 'é', 'a b', 'a-b', 'x'.repeat(32), 'x'.repeat(33), 'İx', 'weeds', 'nettle', 'my.weeds', '', 5]) {
      again(TRIES);
      await patch(nick, NAME, { username, currentPassword: PASSWORD });
      await eligible();
    }
    await get(olga, `/users/${nick.id}`);
    await get(olga, `/guilds/${garden}/members`);
    again(TRIES);
    // Which is complained about first.
    for (const [username, currentPassword] of [['ok_name', 'wrong'], ['ok_name', ''], ['ok_name', 'x'.repeat(200)], ['ok_name', 'x'.repeat(201)], [taken[0]!, 'wrong'], ['x', 'wrong'], [`adam_${world.number}`, PASSWORD]]) await patch(adam, NAME, { username: username!, currentPassword: currentPassword! });
    for (let n = 0; n < 11; n++) await patch(pete, NAME, { username: `guess_${n}`, currentPassword: 'wrong' });
    await patch(pete, NAME, { username: 'x', currentPassword: 'wrong' });
    await atOnce(3, nora, 'PATCH', NAME, { username: 'at_once', currentPassword: PASSWORD });
    await get(nora, ME);
    await patch(dan, NAME, { username: 'back_again', currentPassword: PASSWORD });
    again(TRIES);
    await patch(adam, NAME, { username: 'shaken_name', currentPassword: PASSWORD }, { shaken: true, fresh: [TRIES] });
  },
};

const born = (world: World, years: number, days = 0) => {
  const day = new Date(world.now);
  return new Date(Date.UTC(day.getUTCFullYear() - years, day.getUTCMonth(), day.getUTCDate() + days)).toISOString().slice(0, 10);
};

const birthday: Story = {
  name: 'profile: a birthday',
  async tell({ get, patch, change, atOnce, world, town }) {
    const { nick, nora } = town;
    const BIRTHDAY = `${ME}/date-of-birth`;
    const unlock = () => change('UPDATE users SET dob_locked = false');
    for (const [n, who] of anyone(world, town).entries()) {
      if (n % 3) await patch(who, BIRTHDAY, { dateOfBirth: born(world, 20) });
      await unlock();
      await patch(who, BIRTHDAY, { dateOfBirth: born(world, 12 + (n % 8), n % 2) });
      await patch(who, BIRTHDAY, { dateOfBirth: born(world, 20) });
      await get(who, ME);
      await get(who, '/family/me');
    }
    for (const dateOfBirth of [
      '1900-01-01', '1899-12-31', '2000-02-29', '1900-02-29', '2001-02-29', '2012-02-30', '2012-13-01', '2012-00-10', '2012-01-00', '0000-01-01', '9999-12-31', '2012-1-1', '2012-01-01T00:00:00Z', ' 2000-01-01', '２０００-01-01', '2000-01-01\n', '', 'x', 5, null,
      ...[12, 13, 14, 17, 18, 19, 125, 126, 127].flatMap((years) => [-1, 0, 1].map((days) => born(world, years, days))),
    ] as Json[]) {
      await unlock();
      await patch(nick, BIRTHDAY, { dateOfBirth });
      await get(nick, ME);
    }
    await unlock();
    await patch(nora, BIRTHDAY, { dateOfBirth: '1990-01-02' }, { shaken: true });
    await unlock();
    await atOnce(2, nora, 'PATCH', BIRTHDAY, { dateOfBirth: '1991-01-02' });
    await get(nora, ME);
  },
};

// ── And the end of it ───────────────────────────────────────────────────────

const ended = new WeakMap<World, Record<'nick' | 'nora' | 'otto', Device>>();

/** A row of everything that somebody can have, of their own and with others.
 *  What the town has already stays. */
function everything(world: World, town: Town, who: Person, other: Person): void {
  const { garden, meadow, channels, messages, olga } = town;
  const soon = world.at(HOUR);
  const have = (table: string, key: Row, more: Row = {}) => {
    const has = world.tables.get(table)?.some((row) => Object.entries(key).every(([column, value]) => row[column] === value));
    if (!has) world.add(table, { ...key, ...more });
  };
  const theirs = { user_id: who.id };
  have('dropped_push_endpoints', { ...theirs, endpoint_hash: `h${who.id}` });
  have('webauthn_credentials', theirs, { id: world.id(), credential_id: `c${who.id}`, public_key: 'k' });
  have('user_recovery_codes', theirs, { code_hash: 'h' });
  have('email_verifications', theirs, { id: world.id(), token_hash: `v${who.id}`, expires_at: soon });
  have('password_resets', theirs, { id: world.id(), token_hash: `r${who.id}`, expires_at: soon });
  have('saved_messages', { ...theirs, message_id: messages.hello });
  have('notification_overrides', { ...theirs, target_type: 'guild', target_id: garden }, { level: 'nothing' });
  have('user_achievements', { ...theirs, achievement_id: 'newcomer' });
  have('user_voice_stats', theirs, { joins: 3, total_seconds: 60 });
  have('kept_restrictions', { ...theirs, guild_id: meadow }, { timed_out_until: soon });
  have('subscriptions', theirs, { tier: 'scout', source: 'gift' });
  have('child_restrictions', { child_id: who.id });
  have('child_watch_words', { child_id: who.id, word: 'roses' });
  have('child_blocked_guilds', { child_id: who.id, guild_id: meadow });
  have('flagged_messages', { child_id: who.id, message_id: messages.hello }, { id: world.id(), channel_id: channels.general, matched_word: 'x', direction: 'received' });
  for (const [a, b] of [[who, other], [other, who]] as const) {
    have('dm_nicknames', { owner_id: a.id, target_id: b.id }, { nickname: 'Known' });
    have('poke_tallies', { initiator_id: a.id, recipient_id: b.id }, { poke_count: 4 });
    have('child_requests', { child_id: a.id, target_user_id: b.id }, { id: world.id(), type: 'friend', note: 'please' });
    have('parent_child_links', { parent_id: a.id, child_id: b.id }, { status: 'pending', initiated_by: 'child' });
  }
  world.add('scheduled_messages', { id: world.id(), author_id: who.id, channel_id: channels.general, content: 'later', scheduled_for: soon });
  world.add('reports', { id: world.id(), guild_id: garden, reporter_id: who.id, target_type: 'user', target_user_id: other.id, reason: 'spam' });
  world.add('reports', { id: world.id(), guild_id: garden, reporter_id: olga.id, target_type: 'user', target_user_id: who.id, reason: 'spam' });
  // More than go in one step, some with files.
  const places = [channels.general, channels.empty, channels.lobby, channels.general];
  for (let n = 0; n < 1010; n++) {
    const message = world.message(places[n % 4]!, n % 7 ? who : other, `the ${n}th`, n % 50 ? {} : { type: 'reply', reply_to_id: messages.hello });
    if (n % 101 === 0) {
      const id = world.id();
      const url = world.picture(id);
      world.add('attachments', { id, message_id: message, filename: 'a.png', content_type: 'image/png', size: 9, url, created_at: world.at(-HOUR) });
    }
  }
  world.react(messages.hello, 'q', who, other);
}

const gone: Story = {
  name: 'profile: an account is deleted',
  more(world, town) {
    passwords(world);
    const { nick, nora, otto, bea, bob, garden, channels, adam } = town;
    everything(world, town, nick, nora);
    for (const [who, more] of [[nick, { banner_url: world.picture(), avatar_url: world.picture() }], [otto, { staff_color: '#aabbcc', avatar_url: '/cdn/avatars/olga.webp' }]] as const) change(world, who, more);
    ended.set(world, { nick: device(world, nick), nora: device(world, nora), otto: device(world, otto) });
    for (const at of Object.values(ended.get(world)!)) leftBehind(world, at);
    // They are in a call, and a bot of theirs is in another.
    const robot = world.person('robot', { is_bot: true, bot_owner_id: nick.id, bot_token_hash: `h${nick.id}` });
    world.member(garden, robot);
    world.talks(robot, channels.clubVoice);
    for (const who of [nick, robot, adam, bea]) world.sits(who, channels.stage, { is_speaker: who !== bea });
    secondFactor(world, nora, {}, 'ABCD-EFGH-IJKL-MNOP');
    // Deleted when that was only a mark, and once more in the way of today.
    for (const [n, begun] of [false, true].entries()) {
      const id = world.guild(`Old ${n}`, nick, { deleted_at: world.at(-DAY), icon_url: world.picture() });
      const channel = world.channel(id, 'guild_text', 'old', { deleted_at: world.at(-DAY) });
      world.message(channel, bea, 'old words');
      world.member(id, bea, [], { avatar_url: world.picture() });
      world.add('reports', { id: world.id(), guild_id: id, reporter_id: bea.id, target_type: 'user', target_user_id: bob.id, reason: 'spam' });
      if (begun) world.add('guild_removals', { guild_id: id });
    }
  },
  async tell({ get, post, delete: remove, again, world, town }) {
    const { olga, nick, nora, bea, bob, kid, pam, stan, dan, mona, channels, dms, garden, family } = town;
    const at = ended.get(world)!;
    const yes = { password: PASSWORD };
    // Not without showing that it is them.
    for (const [who, body] of [[nick, { password: 'wrong' }], [nick, { password: '' }], [nick, {}], [nick, { ...yes, totpCode: '1' }], [nora, yes], [nora, { ...yes, totpCode: '000000' }], [nora, { password: 'wrong', totpCode: 'ABCD-EFGH-IJKL-MNOP' }], [olga, yes], [olga, { password: 'wrong' }]] as Array<[Person, Json]>) await remove(who, ME, body);
    for (const who of [bob, dan, null]) await remove(who, ME, yes);
    again(TRIES);
    const see = async () => {
      for (const who of [bea, nora, olga]) {
        await get(who, `/users/${nick.id}`);
        await get(who, '/users/@me/channels');
        await get(who, '/users/@me/relationships');
      }
      for (const channel of [channels.general, channels.empty, channels.stage]) await get(olga, `/channels/${channel}/messages`);
      for (const dm of [dms.open, dms.shy, dms.group]) await get(dm === dms.shy ? bea : nora, `/channels/${dm}/messages`);
      await get(olga, `/guilds/${garden}/members`);
      await get(olga, `/channels/${channels.stage}/stage`);
    };
    await see();
    await remove(at.nick, ME, yes, from(at.nick));
    await see();
    await get(at.nick, ME);
    await post(null, '/auth/login', { email: mail(world, nick), password: PASSWORD });
    await post(null, '/auth/refresh', undefined, from(at.nick));
    await remove(at.nick, ME, yes, from(at.nick));
    // By a written code, by one of the authenticator, with a cookie of nobody.
    await remove(at.nora, ME, { ...yes, totpCode: ' abcd-efgh-ijkl-mnop ' }, from(at.nora));
    await remove(at.otto, ME, yes);
    for (const who of [mona, kid, family.kim, pam, family.gina, bea, stan, ...town.clerks, ...Object.values(family)]) {
      await remove(who, ME, yes, { headers: { cookie: 'zekktris_refresh=x' } });
      await get(who, ME);
    }
    await see();
    await get(family.gil, '/family/me');
  },
};

const lastTry: Story = {
  name: 'profile: how to delete an account',
  more(world, town) {
    passwords(world);
    secondFactor(world, town.nora);
  },
  async tell({ delete: remove, databaseRefuses, again, town }) {
    const { nick, nora, bea } = town;
    await remove(nick, ME, { password: 'wrong', totpCode: 'x'.repeat(8) }, { shaken: true, fresh: [TRIES] });
    again(TRIES);
    // Something goes wrong on the way, and the next try ends it.
    for (const what of ['DELETE ON sessions', 'DELETE ON dm_pets']) {
      await databaseRefuses(what);
      await remove(bea, ME, { password: PASSWORD });
      await databaseRefuses(null);
    }
    await remove(nora, ME, { password: PASSWORD, totpCode: await shown(SECRET) });
  },
};

export default [all, wrong, status, away, names, birthday, gone, lastTry];
