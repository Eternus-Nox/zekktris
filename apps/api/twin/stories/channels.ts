import { Permissions as P } from '@zekktris/shared/permissions';
import type { Json } from '../json';
import type { Story, Twin } from '../twin';
import type { Person, Town, World } from '../world';
import { clerk, everyone, someone } from './small-changes-of-servers';

const LIMITS = ['permission-change'];
const TYPES = ['guild_text', 'guild_category', 'guild_voice', 'guild_stage', 'guild_forum', 'guild_link'];
const named = (world: World, name: string, guild?: string) => String(world.tables.get('channels')!.find((one) => one.name === name && (!guild || one.guild_id === guild))!.id);

const NAMES = ['', ' ', 'x', ' é "x" ', 'x'.repeat(100), 'x'.repeat(101), '🌷'.repeat(50), 'a\nb', 'a\u200bb\u202e', '\u200b', 'With Space', null, 7];
const TOPICS = ['', ' ', ' é "x"\n ', 'a\u0000b\u200b', 'x'.repeat(1024), 'x'.repeat(1025), `${'x'.repeat(1024)}\u200b`, '🌷'.repeat(512), '🌷'.repeat(1024), null, 7];
const FLAGS = [true, false, null, 0, 'true'];
const SLOW = [0, 1, 21_600, 21_601, -1, 1.5, '1', null];
const LINKS = [
  '', ' ', 'x', 'example.org', 'https://example.org', ' https://example.org/a b ', 'http://example.org:80', 'HTTPS://EXAMPLE.org/%', 'https://', 'https:/example.org', 'https:example.org', 'ftp://example.org', 'javascript:alert(1)', 'mailto:x@example.org', 'https://é.example/ü?q=ß#x',
  'https://user:pass@example.org/', 'https://[::1]/', 'https://1.2.3/', 'https://exa mple.org', 'https://example.org/\u0000', `https://example.org/${'x'.repeat(2028)}`, `https://example.org/${'x'.repeat(2029)}`, null, 7, ['https://example.org'],
];

/** Always the same numbers in the same order. */
function dice(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const maybe = (chance: number) => next() < chance;
  return {
    maybe,
    one: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!,
    some: <T>(list: readonly T[], chance: number): T[] => list.filter(() => maybe(chance)),
  };
}
type Dice = ReturnType<typeof dice>;

const BITS = [P.VIEW_CHANNEL, P.SEND_MESSAGES, P.MANAGE_CHANNELS, P.MANAGE_ROLES, P.MANAGE_MESSAGES, P.MENTION_EVERYONE, P.ATTACH_FILES];
const bits = (chance: Dice, each: number) => chance.some(BITS, each).reduce((all, one) => all | one, 0n);

/** A server in which rights come from everywhere, at random. */
interface Maze {
  guild: string;
  roles: string[];
  people: Person[];
  categories: string[];
  channels: string[];
  threads: string[];
}
const mazes = new WeakMap<World, Maze>();
function maze(world: World, town: Town, chance: Dice): Maze {
  const guild = world.guild('Maze', town.olga);
  const everyoneRole = world.tables.get('roles')!.find((one) => one.id === guild)!;
  everyoneRole.permissions = String(P.VIEW_CHANNEL | P.SEND_MESSAGES);
  // Two at one height, and one that is above them all.
  const roles = [1, 2, 3, 3, 4, 5].map((position) => world.role(guild, `R${position}`, bits(chance, 0.4), position));
  const strong = world.role(guild, 'All', P.ADMINISTRATOR, 4);
  const people = Array.from({ length: 14 }, (_, n) => {
    const one = world.person(`m${n}`);
    world.member(guild, one, n === 13 ? [strong] : chance.some(roles, n < 3 ? 0.2 : 0.45));
    return one;
  });
  const holes = (place: string, each: number) => {
    for (const role of chance.some([guild, ...roles], each)) world.override(place, 'role', role, bits(chance, 0.3), bits(chance, 0.25));
    for (const one of chance.some(people, each / 4)) world.override(place, 'member', one.id, bits(chance, 0.3), bits(chance, 0.2));
  };
  const categories = Array.from({ length: 7 }, (_, n) => world.channel(guild, 'guild_category', `C${n}`, { position: n }));
  // The first has none, the last is gone.
  categories.forEach((one, n) => holes(one, n ? 0.45 : 0));
  world.tables.get('channels')!.find((one) => one.id === categories[6])!.deleted_at = world.at(-60_000);
  const channels = Array.from({ length: 16 }, (_, n) => {
    const id = world.channel(guild, chance.one(['guild_text', 'guild_text', 'guild_voice', 'guild_forum']), `c${n}`, { position: n % 5, parent_id: chance.maybe(0.8) ? chance.one(categories) : null });
    holes(id, 0.25);
    return id;
  });
  const threads = channels.slice(0, 4).map((parent, n) => world.channel(guild, 'public_thread', `t${n}`, { parent_id: parent }));
  const all = { guild, roles: [...roles, strong], people, categories, channels, threads };
  mazes.set(world, all);
  return all;
}

const making: Story = {
  name: 'channels: everyone makes some',
  more(world, town) {
    // At the very end of the numbers, as an imported one may be.
    const last = world.channel(town.garden, 'guild_category', 'Last', { position: 30 });
    world.channel(town.garden, 'guild_text', 'the last', { parent_id: last, position: 2 ** 31 - 1 });
    world.channel(town.meadow, 'guild_category', 'Theirs');
    // Who may make channels can't see the first one, sees the second one only
    // for what is in it, and has no say in the third.
    const [, peep, locked] = ['Hidden', 'Peep', 'Locked'].map((name, n) => {
      const category = world.channel(town.garden, 'guild_category', name, { position: 22 + n });
      world.override(category, 'role', town.garden, 0n, n < 2 ? P.VIEW_CHANNEL : P.MANAGE_CHANNELS);
      return category;
    });
    world.override(world.channel(town.garden, 'guild_text', 'seen', { parent_id: peep }), 'role', town.garden, P.VIEW_CHANNEL, 0n);
    world.channel(town.garden, 'guild_text', 'in there', { parent_id: locked });
  },
  async tell({ get, post, town, world }) {
    const { garden, meadow, lost, olga, adam, mona, nick } = town;
    const path = `/guilds/${garden}/channels`;
    for (const who of everyone(town)) {
      for (const server of [garden, meadow, lost, '7']) await post(who, `/guilds/${server}/channels`, { type: 'guild_text', name: `by ${who.name}` });
      await post(who, path, { type: 'guild_text', name: 'inside', parentId: town.area });
    }
    const parents = [null, town.area, ...['Bare', 'Wreck', 'Last', 'Hidden', 'Peep', 'Locked', 'general', 'Theirs', 'a thread'].map((name) => named(world, name)), town.channels.gone, town.dms.open, '7', garden];
    for (const who of [olga, clerk(town, 'manage_channels')]) for (const type of TYPES) for (const parentId of parents) await post(who, path, { type, name: 'x', parentId, ...(type === 'guild_link' ? { linkUrl: 'https://example.org' } : {}) });
    const text = { type: 'guild_text', name: 'x' };
    for (const wrong of [
      {}, { type: 'dm', name: 'x' }, { type: 'public_thread', name: 'x' }, { type: 'guild_text' }, { name: 'x' }, { type: 'guild_link', name: 'x' }, { ...text, linkUrl: 'https://example.org' }, { type: 'guild_link', name: 'x', linkUrl: 'https://example.org', topic: 'Look', nsfw: true, rateLimitPerUser: 5 },
      ...NAMES.map((name) => ({ ...text, name })), ...TOPICS.map((topic) => ({ ...text, topic })), ...FLAGS.map((nsfw) => ({ ...text, nsfw })), ...SLOW.map((rateLimitPerUser) => ({ ...text, rateLimitPerUser })), ...LINKS.map((linkUrl) => ({ type: 'guild_link', name: 'x', linkUrl })), { ...text, position: 3, voiceDisabled: true },
    ]) await post(olga, path, wrong as Json);
    await post(adam, path, { ...text, name: 'All of it', topic: 'About', parentId: town.area, nsfw: true, rateLimitPerUser: 5 }, { shaken: true });
    await post(adam, path, { type: 'guild_link', name: 'Out', linkUrl: 'https://example.org/x' }, { shaken: true });
    for (const who of [olga, mona, nick]) await get(who, path);
    await get(olga, `/guilds/${garden}/audit-log?limit=100`);
  },
};

const changing: Story = {
  name: 'channels: everyone changes some',
  async tell({ get, patch, town, world }) {
    const { garden, olga, mona, adam, nick, channels, threads, thread } = town;
    const places = [town.area, named(world, 'Bare'), named(world, 'Wreck'), ...Object.values(channels), thread, ...Object.values(threads), town.dms.open, town.dms.group, '7', garden];
    for (const who of everyone(town)) for (const [n, place] of places.entries()) await patch(who, `/channels/${place}`, { name: `${who.name} ${n}` });
    const manager = clerk(town, 'manage_channels');
    for (const place of places) {
      for (const change of [{ topic: 'About' }, { position: 3 }, { nsfw: true }, { rateLimitPerUser: 5 }, { voiceDisabled: true }, { voiceDisabled: false }, { linkUrl: 'https://example.org/' }, { parentId: null }, { parentId: town.area }, { parentId: named(world, 'Bare'), position: 1, name: 'moved' }]) await patch(manager, `/channels/${place}`, change as unknown as Json);
      await patch(olga, `/channels/${place}`, { parentId: named(world, 'Wreck') });
    }
    const of = `/channels/${channels.general}`;
    for (const parentId of [channels.club, thread, channels.gone, town.dms.open, '7', garden, channels.general, '0', '', 'x', 7]) for (const who of [olga, manager]) await patch(who, of, { parentId });
    // It stays where it is: that isn't a move.
    for (const parentId of [null, town.area, town.area]) await patch(olga, of, { parentId, name: 'there' });
    for (const wrong of [
      {}, { unknown: 1 }, ...NAMES.map((name) => ({ name })), ...TOPICS.map((topic) => ({ topic })), ...FLAGS.map((nsfw) => ({ nsfw })), ...SLOW.map((rateLimitPerUser) => ({ rateLimitPerUser })), ...[0, 10_000, 10_001, -1, 1.5, '1', null].map((position) => ({ position })), { type: 'guild_voice' }, { topic: null, nsfw: false },
    ]) await patch(olga, of, wrong as Json);
    for (const linkUrl of LINKS) await patch(olga, `/channels/${channels.link}`, { linkUrl } as Json);
    for (const voiceDisabled of FLAGS) await patch(olga, `/channels/${channels.voice}`, { voiceDisabled } as Json);
    await patch(adam, of, { name: 'All of it', topic: 'About', position: 7, parentId: named(world, 'Bare'), nsfw: true, rateLimitPerUser: 5 }, { shaken: true });
    await patch(adam, `/channels/${channels.link}`, { linkUrl: 'https://example.org/y', parentId: null }, { shaken: true });
    await patch(adam, `/channels/${channels.clubVoice}`, { voiceDisabled: true, parentId: null }, { shaken: true });
    for (const who of [olga, mona, nick]) await get(who, `/guilds/${garden}/channels`);
    await get(olga, `/guilds/${garden}/audit-log?limit=100`);
  },
};

/** Moves in a maze, one after the other, each by somebody else. */
const moving = (seed: number): Story => ({
  name: `channels: moved about, ${seed}`,
  more: (world, town) => void maze(world, town, dice(seed)),
  async tell({ get, patch, town, world }) {
    const { guild, people, categories, channels, threads } = mazes.get(world)!;
    const chance = dice(seed + 1);
    const all = [...categories, ...channels, ...threads];
    for (let n = 0; n < 330; n++) {
      const who = chance.maybe(0.05) ? town.olga : chance.one(people);
      const to = () => (chance.maybe(0.15) ? null : chance.one(categories));
      if (chance.maybe(0.5)) await patch(who, `/channels/${chance.one(channels)}`, { parentId: to(), ...(chance.maybe(0.2) ? { name: `n${n}` } : {}) });
      else {
        // As the phones do it: the list as it is, and one thing dragged.
        const rows = chance.some(all, 0.3).map((id, position) => ({ id, position }));
        const dragged = chance.some(channels, 0.06).map((id) => ({ id, position: 1, parentId: to() }));
        await patch(who, `/guilds/${guild}/channels/positions`, { channels: [...rows.filter((row) => !dragged.some((one) => one.id === row.id)), ...dragged] });
      }
    }
    for (const who of people) await get(who, `/guilds/${guild}/channels`);
    await get(town.olga, `/guilds/${guild}/audit-log?limit=100`);
  },
});

/** Two who may manage channels: one may change exceptions only where they are
 *  put, the other sees nothing but what they are let into. */
function movers(world: World, town: Town): void {
  const { garden, olga } = town;
  const kate = world.person('kate');
  world.member(garden, kate, [world.role(garden, 'Mover', P.MANAGE_CHANNELS, 1)]);
  const set = world.channel(garden, 'guild_category', 'Set', { position: 23 });
  world.override(set, 'role', garden, 0n, P.ATTACH_FILES);
  const box = world.channel(garden, 'guild_text', 'box', { parent_id: set });
  for (const place of [set, box]) world.override(place, 'member', kate.id, P.MANAGE_ROLES, 0n);

  const dark = world.guild('Dark', olga);
  world.tables.get('roles')!.find((one) => one.id === dark)!.permissions = '0';
  const paul = world.person('paul');
  world.member(dark, paul, [world.role(dark, 'Mover', P.MANAGE_CHANNELS | P.MANAGE_ROLES, 1)]);
  const lit = world.channel(dark, 'guild_category', 'Lit');
  world.override(lit, 'member', paul.id, P.VIEW_CHANNEL, 0n);
  for (const name of ['lamp', 'candle']) world.channel(dark, 'guild_text', name, { parent_id: lit });
}

const ordering: Story = {
  name: 'channels: everyone puts them in another order',
  more: movers,
  async tell({ get, patch, town, world }: Twin) {
    const { garden, meadow, olga, adam, nick, channels, thread, area } = town;
    const path = `/guilds/${garden}/channels/positions`;
    const bare = named(world, 'Bare');
    const at = (id: unknown, position: unknown, parentId?: unknown) => ({ id, position, ...(parentId === undefined ? {} : { parentId }) });
    const order = async (who: Person, ...lists: unknown[]) => {
      for (const list of lists) await patch(who, path, { channels: list } as Json);
    };
    for (const [n, who] of everyone(town).entries()) {
      await order(who,
        [at(channels.general, n), at(channels.empty, n + 1)], [at(channels.club, n)], [at(channels.club, n, area)], [at(channels.general, 0, area)], [at(channels.general, 0, null)], [at(channels.lobby, 1, bare), at(channels.club, 2, bare)], [at(channels.lobby, 1, area), at(channels.club, 2, area)], [at(area, 5)], [at(channels.gone, 1)], [at(thread, 1)], [at(thread, 1, bare)]);
    }
    await order(olga,
      [], null, 'x', [null], [{}], [at('x', 1)], [at('7', 1)], [at(channels.general, -1)], [at(channels.general, 10_000)], [at(channels.general, 10_001)], [at(channels.general, 1.5)], [at(channels.general, '1')], [at(channels.general, 1, 'x')], [at(channels.general, 1, 7)], [{ ...at(channels.general, 2), more: 1 }], [at(channels.general, 2)],
      // The same one twice, a category in a category, and parents that are none.
      [at(channels.general, 3), at(channels.general, 4)], [at(channels.general, 3), at(channels.general, 4, bare)], [at(channels.general, 3, bare), at(channels.general, 4, null)], [at(area, 1, bare)], [at(area, 1, null)], [at(channels.general, 1, channels.club)], [at(channels.general, 1, channels.general)], [at(channels.general, 1, named(world, 'Wreck'))], [at(channels.general, 1, '7')], [at(channels.general, 1, town.dms.open)],
      [at(world.tables.get('channels')!.find((one) => one.guild_id === meadow)!.id, 1)], [at(channels.general, 1, world.tables.get('channels')!.find((one) => one.guild_id === meadow)!.id)], [at(town.dms.open, 1)],
      Array.from({ length: 500 }, (_, n) => at(channels.general, n)), Array.from({ length: 501 }, () => at(channels.general, 1)), Object.values(channels).filter((id) => id !== channels.gone && id !== channels.goneVoice && id !== channels.goneStage).map((id, n) => at(id, 50 - n)));
    await patch(olga, path, {});
    const [kate, paul] = [someone(world, 'kate'), someone(world, 'paul')];
    await order(kate, [at(named(world, 'box'), 1, bare)], [at(named(world, 'box'), 1, null)], [at(named(world, 'box'), 1)]);
    await patch(kate, `/channels/${named(world, 'box')}`, { parentId: bare });
    // Out of the light: moved, but no longer theirs to see.
    const dark = String(world.tables.get('guilds')!.find((one) => one.name === 'Dark')!.id);
    await patch(paul, `/guilds/${dark}/channels/positions`, { channels: [at(named(world, 'candle'), 2), at(named(world, 'lamp'), 1, null)] } as Json);
    await patch(paul, `/channels/${named(world, 'candle')}`, { parentId: null });
    await get(paul, `/guilds/${dark}/channels`);
    await patch(adam, path, { channels: [at(channels.general, 1, area), at(channels.empty, 2, null)] } as Json, { shaken: true });
    for (const server of ['7', meadow]) await patch(olga, `/guilds/${server}/channels/positions`, { channels: [at(channels.general, 1)] } as Json);
    for (const who of [olga, nick]) await get(who, `/guilds/${garden}/channels`);
    await get(olga, `/guilds/${garden}/audit-log?limit=100`);
  },
};

const deleting: Story = {
  name: 'channels: everyone deletes some',
  more(world, town) {
    const { garden, mona, olga } = town;
    for (const [n, who] of everyone(town).entries()) {
      const category = world.channel(garden, 'guild_category', `of ${who.name}`, { position: 40 + n });
      const text = world.channel(garden, 'guild_text', `text of ${who.name}`, { parent_id: category });
      const voice = world.channel(garden, 'guild_voice', `voice of ${who.name}`, { parent_id: category });
      const stage = world.channel(garden, 'guild_stage', `stage of ${who.name}`, { parent_id: category });
      for (const parent of [text, world.channel(garden, 'guild_forum', `forum of ${who.name}`, { parent_id: category })]) for (const name of ['one', 'two']) world.channel(garden, 'public_thread', name, { parent_id: parent });
      world.channel(garden, 'guild_text', 'gone before', { parent_id: category, deleted_at: world.at(-60_000) });
      for (const channel of [text, voice]) world.add('invites', { code: `d${n}${channel === text ? 't' : 'v'}-${world.number}`, guild_id: garden, channel_id: channel, inviter_id: mona.id, uses: 0, created_at: world.at(0) });
      const talker = world.person(`talker${n}`);
      world.member(garden, talker, [town.roles.club]);
      world.talks(talker, voice);
      world.sits(talker, stage, { is_speaker: true });
      // One of them has something in it that its owner may not touch.
      if (n % 2 || who === clerk(town, 'manage_channels')) world.override(text, 'member', who.id, 0n, n % 4 === 1 ? P.MANAGE_CHANNELS : P.VIEW_CHANNEL);
    }
    void olga;
  },
  async tell({ get, delete: remove, livekitSays, town, world }) {
    const { garden, olga, adam, nick, channels, thread } = town;
    const careful = clerk(town, 'manage_channels');
    const theirs = (what: string) => `/channels/${named(world, `${what}of ${careful.name}`)}`;
    await remove(careful, theirs(''));
    await remove(olga, `${theirs('text ')}/permissions/${careful.id}?type=member`);
    await remove(careful, theirs(''));
    for (const [n, who] of everyone(town).entries()) {
      livekitSays(n % 3 === 1 ? 'not_found' : 'yes');
      for (const what of ['', 'text ', 'voice ', 'stage ', 'forum ']) await remove(who, `/channels/${named(world, `${what}of ${who.name}`)}`);
      if (n % 3 === 0) await remove(olga, `/channels/${named(world, `voice of ${who.name}`)}`);
      await remove(who, `/channels/${thread}`);
    }
    for (const place of [town.area, town.area, channels.clubVoice, channels.voice, channels.stage, channels.gone, channels.forum, town.dms.open, town.dms.group, '7', named(world, 'Wreck')]) for (const who of [nick, adam]) await remove(who, `/channels/${place}`);
    await remove(olga, `/channels/${channels.general}`, undefined, { shaken: true });
    for (const what of ['channels', 'voice/states', 'invites', 'audit-log?limit=100']) for (const who of [olga, nick]) await get(who, `/guilds/${garden}/${what}`);
    // Whoever talks there is out, whatever LiveKit says.
    livekitSays('nothing');
    const last = everyone(town).findIndex((_, n) => n % 3 === 2);
    await remove(olga, `/channels/${named(world, `voice of ${everyone(town)[last]!.name}`)}`);
    livekitSays('yes');
  },
};

/** Half of them, so that two halves of a long story can run side by side. */
const half = <T>(all: T[], which: number) => all.filter((_, n) => n % 2 === which);

const excepting = (which: number): Story => ({
  name: `channels: everyone makes exceptions, ${which + 1}`,
  async tell({ get, put, delete: remove, again, town, world }) {
    const { garden, olga, adam, mona, nick, nora, otto, kid, channels, roles, thread, threads, area } = town;
    const of = (channel: string, target: string) => `/channels/${channel}/permissions/${target}`;
    const places = [channels.general, channels.club, channels.lobby, channels.fresh, area];
    for (const who of half(everyone(town), which)) {
      for (const place of places) {
        again(...LIMITS);
        await put(who, of(place, roles.quiet), { type: 'role', allow: String(P.VIEW_CHANNEL), deny: String(P.SEND_MESSAGES) });
        await put(who, of(place, who.id), { type: 'member', allow: String(P.MANAGE_MESSAGES) });
        await put(who, of(place, garden), { type: 'role', allow: String(P.MENTION_EVERYONE) });
        await put(who, of(place, roles.admin), { type: 'role', deny: String(P.VIEW_CHANNEL) });
        await remove(who, `${of(place, roles.quiet)}?type=role`);
        await remove(who, `${of(place, kid.id)}?type=member`);
      }
      await get(who, `/channels/${channels.general}/permissions`);
    }
    for (const who of half([olga, adam, clerk(town, 'manage_roles')], which)) {
      for (const target of [garden, ...Object.values(roles), '7']) {
        again(...LIMITS);
        for (const body of [{ allow: '2' }, { allow: '2', deny: '0' }, { deny: '2' }, { allow: '0', deny: '0' }, {}, { allow: String(P.ADMINISTRATOR) }, { allow: String((1n << 63n) - 1n) }, { deny: String((1n << 63n) - 1n) }]) await put(who, of(channels.empty, target), { type: 'role', ...body } as unknown as Json);
        await remove(who, `${of(channels.empty, target)}?type=role`);
      }
      for (const target of [olga, adam, mona, nick, nora, otto, kid, who, { id: '7' }, { id: garden }]) {
        again(...LIMITS);
        for (const body of [{ allow: '2' }, { deny: '2' }, {}]) await put(who, of(channels.empty, target.id), { type: 'member', ...body } as unknown as Json);
        for (const type of ['member', 'role']) await remove(who, `${of(channels.empty, target.id)}?type=${type}`);
      }
    }
    if (which === 0) return;
    for (const place of [thread, threads.ofClub, threads.ofGone, channels.gone, channels.link, town.dms.open, '7']) {
      again(...LIMITS);
      for (const who of [olga, clerk(town, 'manage_roles')]) {
        await put(who, of(place, roles.quiet), { type: 'role', allow: '2' });
        await remove(who, `${of(place, roles.quiet)}?type=role`);
        await remove(who, `/channels/${place}/permissions`);
      }
    }
    again(...LIMITS);
    for (const wrong of [{ type: 'x' }, { type: null }, { allow: '2' }, ...[2, -1, 1.5, '-1', '', ' 2', '0x2', null, true, '9223372036854775807', '9223372036854775808', '99999999999999999999', '999999999999999999999', 1e15, 1e300].flatMap((n) => [{ type: 'role', allow: n }, { type: 'role', deny: n }])]) await put(olga, of(channels.empty, roles.quiet), wrong as unknown as Json);
    again(...LIMITS);
    for (const query of ['', '?type=', '?type=x', '?type=role&type=member', '?type=member']) await remove(olga, of(channels.empty, roles.quiet) + query);
    again(...LIMITS);
    await put(adam, of(channels.empty, roles.quiet), { type: 'role', allow: '2', deny: '1' }, { shaken: true });
    again(...LIMITS);
    await remove(adam, `${of(channels.empty, roles.quiet)}?type=role`, undefined, { shaken: true });
    again(...LIMITS);
    for (let n = 0; n < 62; n++) await put(olga, of(channels.empty, roles.quiet), { type: 'role', allow: n % 2 ? '2' : '4' });
    await get(olga, `/guilds/${garden}/audit-log?limit=100`);
    void world;
  },
});

const clearing: Story = {
  name: 'channels: everyone takes the exceptions away',
  more(world, town) {
    const { garden, roles, otto } = town;
    // For everyone one with none, one of a low role, one of somebody who left, and one of a role far up.
    for (const who of everyone(town)) {
      for (const kind of ['none', 'low', 'left', 'high', 'self', 'many']) {
        const place = world.channel(garden, 'guild_text', `${kind} of ${who.name}`);
        if (kind !== 'none') world.override(place, 'role', garden, 0n, P.ATTACH_FILES);
        if (kind === 'low' || kind === 'many') world.override(place, 'role', roles.quiet, P.VIEW_CHANNEL, 0n);
        if (kind === 'left' || kind === 'many') world.override(place, 'member', otto.id, P.VIEW_CHANNEL, 0n);
        if (kind === 'high') world.override(place, 'role', roles.admin, P.VIEW_CHANNEL, 0n);
        if (kind === 'self') world.override(place, 'member', who.id, P.VIEW_CHANNEL | P.MANAGE_ROLES, 0n);
        if (kind === 'many') for (const role of [roles.club, roles.reader, roles.writer]) world.override(place, 'role', role, P.VIEW_CHANNEL, 0n);
      }
    }
  },
  async tell({ get, delete: remove, again, town, world }) {
    for (const who of everyone(town)) {
      again(...LIMITS);
      for (const kind of ['none', 'low', 'left', 'high', 'self', 'many', 'many']) await remove(who, `/channels/${named(world, `${kind} of ${who.name}`)}/permissions`);
      await remove(who, `/channels/${named(world, `left of ${who.name}`)}/permissions/${town.otto.id}?type=member`);
    }
    again(...LIMITS);
    await remove(town.olga, `/channels/${town.channels.fresh}/permissions`, undefined, { shaken: true });
    await get(town.olga, `/guilds/${town.garden}/audit-log?limit=100`);
  },
};

/** Exceptions in a maze, each by somebody else. */
const granting = (seed: number): Story => ({
  name: `channels: who may give what, ${seed}`,
  more: (world, town) => void maze(world, town, dice(seed)),
  async tell({ get, put, delete: remove, again, town, world }) {
    const { guild, roles, people, categories, channels, threads } = mazes.get(world)!;
    const chance = dice(seed + 1);
    const all = [...categories, ...channels, ...channels, ...threads];
    for (let n = 0; n < 400; n++) {
      if (n % 25 === 0) again(...LIMITS);
      const who = chance.one(people);
      const place = `/channels/${chance.one(all)}/permissions`;
      const role = chance.maybe(0.6);
      const target = role ? chance.one([guild, ...roles]) : chance.maybe(0.3) ? who.id : chance.one(people).id;
      const type = role ? 'role' : 'member';
      if (chance.maybe(0.8)) await put(who, `${place}/${target}`, { type, allow: String(bits(chance, 0.2)), deny: String(bits(chance, 0.15)) });
      else if (chance.maybe(0.8)) await remove(who, `${place}/${target}?type=${type}`);
      else await remove(who, place);
    }
    await get(town.olga, `/guilds/${guild}/audit-log?limit=100`);
  },
});

const threading = (which: number): Story => ({
  name: `channels: everyone puts threads away, ${which + 1}`,
  more(world, town) {
    const { channels, garden, nick } = town;
    for (const who of everyone(town)) {
      // By their own message, by their first word in it, and by somebody else's.
      for (const [kind, parent] of [['anchor', channels.general], ['post', channels.forum], ['club', channels.club]] as const) {
        const anchor = kind === 'anchor' ? world.message(parent, who, 'about this') : null;
        const id = world.channel(garden, 'public_thread', `${kind} of ${who.name}`, { parent_id: parent, parent_message_id: anchor, thread_last_activity_at: world.at(-3_600_000), thread_auto_archive_minutes: 60 });
        if (kind !== 'anchor') world.message(id, who, 'first');
        world.message(id, nick, 'second');
      }
    }
  },
  async tell({ get, post, town, world }) {
    const { channels, threads, thread, olga, nick, garden } = town;
    const steps = ['archive', 'archive', 'resolve', 'unarchive', 'resolve', 'unresolve', 'unresolve', 'unarchive'];
    for (const who of half(everyone(town), which)) {
      for (const kind of ['anchor', 'post', 'club']) for (const step of steps) await post(who, `/channels/${named(world, `${kind} of ${who.name}`)}/${step}`);
      for (const place of [thread, ...Object.values(threads), named(world, 'a thread that is gone')]) for (const step of ['archive', 'resolve']) await post(who, `/channels/${place}/${step}`);
    }
    await get(olga, `/guilds/${garden}/channels`);
    if (which === 0) return;
    for (const place of [channels.general, channels.forum, town.area, town.dms.open, '7']) for (const step of steps) await post(olga, `/channels/${place}/${step}`);
    for (const step of new Set(steps)) await post(nick, `/channels/${thread}/${step}`, undefined, { shaken: true });
  },
});

export default [making, changing, moving(1), moving(2), ordering, deleting, excepting(0), excepting(1), clearing, granting(3), granting(4), threading(0), threading(1)] satisfies Story[];
