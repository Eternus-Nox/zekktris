import type { Story } from '../twin';
import type { Person, Town, World } from '../world';

const [MINUTE, HOUR] = [60_000, 3_600_000];

/** Guardians, their children, and people who have nothing to do with it. */
export const everybody = ({ family, kid, pam, mona, bea, nora, nick, olga, stan, bob, lena, ban }: Town): Person[] =>
  [pam, family.gina, family.gil, family.gus, mona, bea, kid, family.kim, family.unsaid, family.alone, nora, nick, olga, stan, bob, lena, ban];
const children = ({ family, kid, nora, garden }: Town): string[] =>
  [kid.id, family.kim.id, family.unsaid.id, family.toby.id, family.almost.id, family.grown.id, family.alone.id, family.tiny.id, nora.id, garden];

/** Everything that has ever been written to a child. */
function letters(world: World, town: Town): void {
  const { bea, kid, nick, nora, dan, pam, olga, adam, dms } = town;
  const { kim } = town.family;
  const say = world.message.bind(world, dms.childFriend);
  say(bea, 'hello');
  say(kid, 'as it was before', { edited_at: world.at(-MINUTE) });
  say(bea, 'taken back', { deleted_at: world.at(-MINUTE) });
  say(kid, '', { deleted_at: world.at(-MINUTE) });
  say(bea, 'gone by itself', { expire_after_seconds: 60, viewed_at: world.at(-HOUR), expires_at: world.at(-MINUTE) });
  say(kid, 'gone in an hour', { expire_after_seconds: 3600, viewed_at: world.at(-MINUTE), expires_at: world.at(HOUR) });
  say(null, 'from somebody who has left');
  say(dan, 'from an account that is closed');
  say(bea, '', { type: 'system_disappearing', metadata: { seconds: 60 } });
  const pictures = say(bea, '');
  world.attachment(pictures, 'large.png', { width: 640, height: 480, thumbnail_url: '/cdn/1/small.webp' });
  world.attachment(pictures, 'small.webp', { is_thumbnail: true });
  world.attachment(pictures, 'old é "x".mp4', { content_type: 'video/mp4', size: '5000000000', duration_seconds: 9, blob_expired_at: world.at(-MINUTE) });
  world.attachment(say(kid, 'listen'), 'voice.m4a', { content_type: 'audio/mp4', is_voice_message: true, duration_seconds: 3, waveform: 'AAEC' });
  world.attachment(say(kid, 'no more', { deleted_at: world.at(-MINUTE) }), 'gone.png');
  // From before somebody watched over them.
  world.message(dms.child, nick, '{"v":1,"iv":"x","ct":"y"}');
  world.message(dms.home, pam, '{"v":1,"iv":"x","ct":"z"}');
  world.message(dms.childGroup, nora, 'to all of you');
  world.message(dms.kim, kim, 'hers');
  for (let n = 0; n < 60; n++) world.message(dms.childOpen, n % 2 ? kid : nora, `${n}`);
  // Nothing yet.
  for (const other of [olga, adam]) world.dm([other, kid]);
  // Nobody knows how a third one got into this.
  world.message(world.dm([nick, kid, nora]), nora, 'all three of us');
}

/** Messages with a word in them that a guardian listens for. */
function flags(world: World, town: Town): string {
  const { bea, kid, nora, dms, family } = town;
  const flag = (child: Person, message_id: string, channel_id: string, direction: string, more = {}): string =>
    world.add('flagged_messages', { id: world.id(), child_id: child.id, message_id, channel_id, matched_word: `é "x", ${direction}`, direction, created_at: world.at(-MINUTE), ...more }).id;
  const say = (by: Person | null, text: string, more = {}) => world.message(dms.childFriend, by, text, more);
  flag(kid, say(kid, 'mine'), dms.childFriend, 'sent');
  flag(kid, say(bea, 'to them'), dms.childFriend, 'received');
  flag(kid, say(null, 'of nobody'), dms.childFriend, 'received');
  flag(kid, say(bea, ''), dms.childFriend, 'received');
  flag(kid, say(bea, 'taken back', { deleted_at: world.at(-MINUTE) }), dms.childFriend, 'received');
  // The flower is on the edge.
  for (const [before, after] of [[279, 'x'], [278, 'x'], [280, '']] as const) flag(kid, say(kid, `${'x'.repeat(before)}🌷${after}`), dms.childFriend, 'sent');
  const seen = flag(kid, say(kid, 'seen'), dms.childFriend, 'sent', { reviewed_at: world.at(-MINUTE) });
  // Hours later, and written down before.
  flag(kid, say(kid, 'the newest'), dms.childFriend, 'sent', { created_at: world.at(-1000) });
  // In a chat that they have left.
  const left = world.dm([bea, nora], 'group_dm');
  flag(kid, world.message(left, kid, 'before I went'), left, 'sent');
  flag(family.unsaid, world.message(dms.unsaid, family.unsaid, 'theirs'), dms.unsaid, 'sent');
  flag(family.grown, world.message(dms.grown, family.grown, 'of age'), dms.grown, 'sent');
  // Those who want to be the guardians of this one aren't yet.
  flag(family.alone, world.message(dms.childAlone, family.alone, 'alone'), dms.childAlone, 'sent');
  for (let n = 0; n < 100; n++) flag(family.kim, world.message(dms.kim, family.kim, `${n}`), dms.kim, 'sent', { created_at: world.at(n % 2 ? -HOUR : -MINUTE) });
  flag(family.kim, world.message(dms.kim, family.kim, 'the oldest'), dms.kim, 'sent', { created_at: world.at(-2 * HOUR) });
  world.turn('flagged_messages');
  return seen;
}

/** Whom a child knows, and where it is. */
function friends(world: World, town: Town): void {
  const { kid, olga, adam, timo, otto, ban, dan, mona, meadow, lost, family } = town;
  const knows = (other: Person, type: string, more = {}) => world.add('relationships', { user_id: kid.id, target_id: other.id, type, created_at: world.at(-MINUTE), ...more });
  for (const other of [family.gina, dan, ban, olga, adam, mona]) knows(other, 'friend');
  knows(timo, 'blocked', { created_at: world.at(-1000) });
  knows(otto, 'incoming_request', { created_at: world.at(-HOUR) });
  world.turn('relationships');
  for (const guild of [lost, meadow]) world.member(guild, kid);
  const pictured = world.guild('with "a" é picture', olga, { icon_url: '/cdn/1/icon.webp' });
  world.member(pictured, kid, [], { joined_at: world.at(-2 * HOUR) });
  for (const guild_id of [meadow, lost, town.garden]) world.add('child_blocked_guilds', { child_id: guild_id === town.garden ? family.unsaid.id : kid.id, guild_id });
}

const everyone: Story = {
  name: 'family: everyone looks at every child',
  more(world, town) {
    letters(world, town);
    flags(world, town);
    friends(world, town);
  },
  async tell({ get, town }) {
    const { dms, channels, garden } = town;
    for (const who of [...everybody(town), null]) {
      for (const child of children(town)) {
        for (const what of ['channels', 'friends', 'guilds', 'flags']) await get(who, `/family/children/${child}/${what}`);
        for (const channel of [dms.childFriend, dms.child, dms.childGroup, dms.kim, dms.unsaid, dms.open, channels.general]) await get(who, `/family/children/${child}/channels/${channel}/messages`);
      }
    }
    const { pam, kid } = town;
    for (const what of ['channels', 'friends', 'guilds', 'flags']) await get(pam, `/family/children/${kid.id}/${what}`, { shaken: true });
    for (const channel of [...Object.values(dms), garden, '1']) await get(pam, `/family/children/${kid.id}/channels/${channel}/messages`);
  },
};

const pages: Story = {
  name: 'family: what was written to a child, page by page',
  more: letters,
  async tell({ get, town }) {
    const { pam, kid, dms } = town;
    const list = `/family/children/${kid.id}/channels/${dms.childOpen}/messages`;
    let before: string | undefined;
    // The second time one by one: some have nobody who wrote them.
    for (const [channel, limit, times] of [[dms.childOpen, 25, 5], [dms.childFriend, 1, 20]] as const) {
      before = undefined;
      for (let page = 0; page < times; page++) {
        const { messages } = (await get(pam, `/family/children/${kid.id}/channels/${channel}/messages?limit=${limit}${before ? `&before=${before}` : ''}`)).json as { messages: Array<{ id: string }> };
        before = messages.at(-1)?.id ?? before;
      }
    }
    for (const query of ['', '?limit=1', '?limit=100', '?limit=0', '?limit=101', '?limit=', '?limit=%205%20', '?limit=1e1', '?limit=0x10', '?limit=1.5', '?before=1', '?before=', '?before=9223372036854775807', '?before=9223372036854775808', '?after=1']) await get(pam, `${list}${query}`);
    await get(pam, `${list}?limit=2&before=${before}`, { shaken: true });
  },
};

const seen: Story = {
  name: 'family: a guardian has seen a flag',
  more: flags,
  async tell({ get, post, town, world }) {
    const { pam, kid, garden, family } = town;
    const all = world.tables.get('flagged_messages')!;
    const of = (child: Person) => all.filter((one) => one.child_id === child.id).map((one) => one.id as string);
    for (const who of [...everybody(town).toReversed(), null]) for (const flag of [of(kid)[0], of(kid)[1], of(family.unsaid)[0], of(family.grown)[0], of(family.kim)[0], of(family.alone)[0], garden]) await post(who, `/family/flags/${flag}/reviewed`);
    for (const flag of [of(kid)[0], of(kid)[3]]) await post(pam, `/family/flags/${flag}/reviewed`);
    await post(pam, `/family/flags/${of(kid)[2]}/reviewed`, { any: 'thing' }, { shaken: true });
    for (const who of [pam, family.gil]) for (const child of [kid, family.kim]) await get(who, `/family/children/${child.id}/flags`);
  },
};

const people: Story = {
  name: 'family: everyone blocks people for a child',
  more: friends,
  async tell({ get, post, delete: remove, town }) {
    const { pam, kid, bea, nick, timo, otto, dan, ban, bob, mona, olga, garden, family, dms } = town;
    for (const who of [...everybody(town), null]) {
      for (const child of children(town)) {
        const blocks = `/family/children/${child}/blocked-users`;
        await post(who, blocks, { userId: timo.id });
        await remove(who, `${blocks}/${timo.id}`);
      }
    }
    const blocks = `/family/children/${kid.id}/blocked-users`;
    // A friend who has poked them, one they have asked, one who has asked them.
    const some = [bea.id, nick.id, otto.id, timo.id, kid.id, pam.id, dan.id, ban.id, bob.id, olga.id, garden, '1'];
    for (const userId of [...some, bea.id]) await post(pam, blocks, { userId });
    for (const who of [bea, nick, otto, kid]) await get(who, '/users/@me/relationships');
    await get(bea, '/users/@me/channels');
    await get(pam, `/family/children/${kid.id}/channels`);
    await get(pam, `/family/children/${kid.id}/channels/${dms.childFriend}/messages`);
    for (const other of [...some, bea.id]) await remove(pam, `${blocks}/${other}`);
    await get(pam, `/family/children/${kid.id}/friends`);
    // What was between them stays over.
    for (const who of [bea, kid]) await get(who, '/users/@me/relationships');
    await post(family.gina, `/family/children/${family.kim.id}/blocked-users`, { userId: mona.id }, { shaken: true });
    await remove(family.gina, `/family/children/${family.kim.id}/blocked-users/${mona.id}`, { any: 'thing' }, { shaken: true });
    // What a child has blocked itself, whoever watches over it takes back, and nobody else.
    for (const child of [kid, family.kim, family.alone]) {
      await post(child, '/users/@me/relationships/blocks', { targetId: mona.id });
      await remove(child, `/users/@me/relationships/friends/${mona.id}`);
      await remove(child, `/users/@me/relationships/blocks/${mona.id}`);
      await get(child, '/users/@me/relationships');
      for (const who of [child, mona, olga, family.gina, pam]) {
        await remove(who, `/family/children/${child.id}/blocked-users/${mona.id}`);
        await get(child, '/users/@me/relationships');
      }
    }
  },
};

const HIDDEN = ['Nobody knows', 'Of pam', 'Of gus', 'Was in', 'Asked for'];

const servers: Story = {
  name: 'family: everyone keeps a child out of servers',
  more(world, { family, garden, meadow, lost, kid, pam, olga }) {
    for (const child of [family.unsaid, family.toby]) world.add('child_blocked_guilds', { child_id: child.id, guild_id: garden });
    // One that is no more, some that they are in, and one of their own.
    for (const guild_id of [lost, meadow]) world.add('child_blocked_guilds', { child_id: family.kim.id, guild_id });
    for (const child of [family.unsaid, family.kim]) world.member(garden, child);
    world.member(world.guild('Tree house', kid), family.kim);
    // Their bots go with them, but for one in a server of its own.
    const bots = [family.kim, kid, family.kim].map((owner, n) => world.person(`bot ${n}`, { is_bot: true, bot_owner_id: owner.id }));
    for (const bot of bots.slice(0, 2)) world.member(garden, bot);
    world.member(world.guild('Bot house', bots[2]!), family.kim);
    // That not everybody can find, and what makes somebody know of them.
    const { gus, unsaid } = family;
    const [, ofPam, ofGus, wasIn, asksFor] = HIDDEN.map((name) => world.guild(name, olga)) as [string, string, string, string, string];
    world.member(ofPam, pam);
    world.member(ofGus, gus);
    world.add('audit_log_entries', { id: world.id(), guild_id: wasIn, actor_id: unsaid.id, target_type: 'member', target_id: unsaid.id, action: 'member.leave', created_at: world.at(-HOUR) });
    world.add('child_requests', { id: world.id(), child_id: unsaid.id, type: 'guild', guild_id: asksFor, status: 'denied', created_at: world.at(-HOUR), resolved_at: world.at(-HOUR) });
  },
  async tell({ get, post, delete: remove, town, world }) {
    const { pam, kid, garden, meadow, lost, nick, olga, invites, family } = town;
    const server = (name: string) => String(world.tables.get('guilds')!.find((one) => one.name === name)!.id);
    const house = server('Tree house');
    // Out of it, for everybody there. The other one lifts it, and they come back.
    const { gina, gil, kim, gus, unsaid } = family;
    const blocked = (child: Person) => `/family/children/${child.id}/blocked-guilds`;
    for (const [one, other, child, guild] of [[gina, gil, kim, garden], [gil, gina, kim, house], [gil, gina, kim, server('Bot house')], [pam, gus, unsaid, garden], [pam, pam, kid, garden], [pam, pam, kid, house]] as const) {
      await post(one, blocked(child), { guildId: guild });
      for (const who of [one, other]) await get(who, `/family/children/${child.id}/guilds`);
      for (const what of ['/guilds', '/family/me']) await get(child, what);
      await post(child, `/invites/${invites[0]}`);
      await post(child, `/guilds/${guild}/discovery/join`);
      for (const what of ['/members', '/audit-log']) await get(guild === house ? kid : olga, `/guilds/${guild}${what}`);
      await post(other, blocked(child), { guildId: guild });
      await remove(other, `${blocked(child)}/${guild}`);
      await get(one, `/family/children/${child.id}/guilds`);
      await post(child, `/invites/${invites[0]}`);
    }
    for (const who of [...everybody(town), null]) {
      for (const child of children(town)) {
        const blocks = `/family/children/${child}/blocked-guilds`;
        await post(who, blocks, { guildId: garden });
        await remove(who, `${blocks}/${garden}`);
      }
    }
    for (const name of HIDDEN) for (const who of [pam, gus, pam]) await post(who, blocked(unsaid), { guildId: server(name) });
    for (const who of [pam, gus]) await get(who, `/family/children/${unsaid.id}/guilds`);
    const blocks = `/family/children/${kid.id}/blocked-guilds`;
    const some = [meadow, garden, lost, garden, nick.id, '1'];
    for (const guildId of some) await post(pam, blocks, { guildId });
    await get(pam, `/family/children/${kid.id}/restrictions`);
    await get(pam, `/family/children/${kid.id}/guilds`);
    for (const guild of some) await remove(pam, `${blocks}/${guild}`);
    await post(family.gina, `/family/children/${family.kim.id}/blocked-guilds`, { guildId: garden }, { shaken: true });
    await remove(family.gina, `/family/children/${family.kim.id}/blocked-guilds/${garden}`, { any: 'thing' }, { shaken: true });
    await get(family.gil, `/family/children/${family.kim.id}/guilds`);
  },
};

export default [everyone, pages, seen, people, servers] satisfies Story[];
