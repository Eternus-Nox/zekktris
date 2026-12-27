import { Permissions as P } from '@zekktris/shared/permissions';
import type { Story } from '../twin';
import type { Person, Town, World } from '../world';
import { EMOJI, places, said } from './small-changes-in-channels';
import { someone } from './small-changes-of-servers';

const own = (channel: string, message: string, emoji: string) => `/channels/${channel}/messages/${message}/reactions/${encodeURIComponent(emoji)}/@me`;
/** Those who may the least go first. A bot has a story of its own: see README.md. */
const everyone = (town: Town) => [null, ...Object.values(town.family), ...town.everyone].filter((who) => who !== town.bob);

/** Nobody hears of their badges, which would come together with what these
 *  stories are about. What a reaction could earn them is there already: the two
 *  programs behind B would find it at different times. */
function applauded(world: World): void {
  for (const user of world.tables.get('users')!) {
    user.notify_achievements = false;
    for (const step of [3, 5]) world.add('user_achievements', { user_id: user.id!, achievement_id: `crowd_pleaser_${step}`, earned_at: world.at(-1000) });
  }
}

const everywhere: Story = {
  name: 'reactions: everyone everywhere',
  more(world, { garden, channels, roles, thread, family, nick }) {
    applauded(world);
    world.member(garden, family.kim);
    // Where only the club may react.
    const still = world.channel(garden, 'guild_text', 'still', { position: 30 });
    world.override(still, 'role', garden, 0n, P.ADD_REACTIONS);
    world.override(still, 'role', roles.club, P.ADD_REACTIONS, 0n);
    for (const channel of [still, channels.club, channels.lobby, channels.fresh, channels.link, thread]) world.message(channel, nick, 'and here');
  },
  async tell({ get, put, delete: remove, again, town, world }) {
    const still = String(world.tables.get('channels')!.find((one) => one.name === 'still')!.id);
    for (const [n, who] of everyone(town).entries()) {
      for (const [m, channel] of [...places(town), still].entries()) {
        const all = said(world, channel);
        const path = own(channel, all[(n + m) % all.length] ?? town.messages.hello, n % 2 ? '👍' : 'x');
        const { status } = await put(who, path);
        if (status === 200 && n % 3) await put(who, path);
        if (status === 200 ? n % 4 : m % 4 === n % 4) await remove(who, path);
        if (status === 200 && n % 5 === 1) await put(who, path);
      }
      again('reaction-notify');
    }
    for (const channel of [town.channels.general, still]) await get(town.olga, `/channels/${channel}/messages`);
  },
};

const bot: Story = {
  name: 'reactions: a bot everywhere',
  more: applauded,
  async tell({ put, delete: remove, town, world }) {
    for (const channel of places(town)) {
      const path = own(channel, said(world, channel).at(-1) ?? town.messages.hello, '🤖');
      for (const ask of [put, put, remove, remove]) await ask(town.bob, path);
    }
  },
};

const odd: Story = {
  name: 'reactions: odd ones, and to what is not there',
  more: applauded,
  async tell({ get, put, delete: remove, town, world }) {
    const { nick, nora, otto, pete, timo, mute, channels, messages, dms, secret, thread } = town;
    const { general } = channels;
    for (const emoji of EMOJI) {
      for (const written of new Set([encodeURIComponent(emoji), encodeURIComponent(encodeURIComponent(emoji)), encodeURI(emoji)])) {
        const path = `/channels/${general}/messages/${messages.poll}/reactions/${written}/@me`;
        for (const ask of [put, remove]) await ask(nora, path);
        await put(nick, path);
      }
    }
    await get(nora, `/channels/${general}/messages/${messages.poll}`);
    // More than one thing is wrong, and the first of them is said.
    for (const who of [nora, pete, timo, mute, null]) {
      for (const emoji of ['x', 'é'.repeat(40), 'x'.repeat(65)]) {
        for (const [channel, message] of [[general, '7'], ['7', '7'], [channels.club, secret], [channels.lobby, secret], [general, secret], [channels.gone, messages.hello], [dms.open, messages.hello]] as const) {
          for (const ask of [put, remove]) await ask(who, own(channel, message, emoji));
        }
      }
    }
    for (const message of [messages.removed, messages.expired, messages.expiring, secret, town.poll]) for (const ask of [put, remove]) await ask(nick, own(general, message, 'y'));
    const first = said(world, dms.group)[0]!;
    for (const who of [otto, nora]) for (const channel of [dms.group, dms.open, general]) for (const ask of [put, remove]) await ask(who, own(channel, first, 'y'));
    const path = own(general, messages.hello, '👋');
    await put(nora, path, { any: 'thing' });
    await remove(nora, path, 'nothing');
    await put(nora, path, undefined, { shaken: true });
    await remove(nora, path, undefined, { shaken: true });
    await put(otto, own(dms.group, first, '👋'), undefined, { shaken: true });
    await get(nick, `/channels/${general}/messages/${messages.hello}`);
    await get(nick, `/channels/${thread}/messages`);
  },
};

/** A message for each of these roles, and one for them all. */
function ties(world: World, { garden, meadow, channels, messages, roles, thread, dms, nick, olga }: Town) {
  const { general } = channels;
  const all = {
    club: roles.club,
    plain: world.role(garden, 'Plain', P.SEND_MESSAGES | P.ADD_REACTIONS, 1, { color: 0x00ff00, hoist: true }),
    strong: world.role(garden, 'Strong', P.MANAGE_MESSAGES, 1),
    strongSomewhere: world.role(garden, 'Strong somewhere', 0n, 1),
    weakSomewhere: world.role(garden, 'Weak somewhere', 0n, 1),
    mute: world.role(garden, 'Mute', 0n, 1),
    everyone: garden,
    theirs: world.role(meadow, 'Theirs', 0n, 1),
  };
  world.override(channels.busy, 'role', all.strongSomewhere, P.MANAGE_MESSAGES, 0n);
  world.override(channels.busy, 'role', all.weakSomewhere, 0n, P.MANAGE_MESSAGES);
  world.override(channels.voice, 'role', all.mute, 0n, P.SPEAK | P.STREAM);
  const tie = (message: string, emoji: string, role: string, channel = general, guild = garden) =>
    world.add('reaction_roles', { message_id: message, emoji, guild_id: guild, channel_id: channel, role_id: role, created_at: world.at(-1000) });
  const menu = world.message(general, olga, 'take what you like');
  for (const [name, role] of Object.entries(all)) tie(menu, name, role);
  tie(menu, 'x'.repeat(64), all.plain);
  tie(menu, 'é%', all.plain);
  const inThread = world.message(thread, olga, 'here too');
  tie(inThread, 'club', roles.club, thread);
  const inDm = world.message(dms.open, nick, 'and here');
  tie(inDm, 'club', roles.club, dms.open);
  // As if it had been moved to another server.
  tie(messages.poll, 'plain', all.plain, general, meadow);
  return { menu, inThread, inDm, names: [...Object.keys(all), 'x'.repeat(64), 'é%', 'nothing'] };
}

const taking: Story = {
  name: 'reactions: everyone takes roles',
  more(world, town) {
    applauded(world);
    ties(world, town);
  },
  async tell({ get, put, delete: remove, livekitSays, town, world }) {
    const { olga, adam, mona, nora, nick, kid, timo, pete, mute, lena, channels, thread, dms, messages, garden } = town;
    const at = (channel: string, content: string) => String(world.tables.get('messages')!.find((one) => one.channel_id === channel && one.content === content)!.id);
    const [menu, inThread, inDm] = [at(channels.general, 'take what you like'), at(thread, 'here too'), at(dms.open, 'and here')];
    const names = world.tables.get('reaction_roles')!.filter((one) => one.message_id === menu).map((one) => String(one.emoji));
    for (const who of [pete, timo, mute, kid, nora, nick, mona, adam, olga]) {
      for (const emoji of [...names, 'nothing']) await put(who, own(channels.general, menu, emoji));
      await put(who, own(channels.general, menu, 'club'));
      await get(who, '/guilds');
      if (who === nora) livekitSays('nothing');
      for (const emoji of [...names, 'nothing', 'club']) await remove(who, own(channels.general, menu, emoji));
      livekitSays('yes');
      await get(who, '/guilds');
    }
    // Somewhere else, and what another one leads to as well.
    for (const who of [nick, nora]) {
      for (const [channel, message] of [[thread, inThread], [dms.open, inDm]] as const) for (const ask of [put, put, remove, remove]) await ask(who, own(channel, message, 'club'));
      for (const emoji of ['🌷', '🌻', '🌷']) for (const ask of [put, remove]) await ask(who, own(channels.general, messages.hello, emoji));
      for (const ask of [put, remove]) await ask(who, own(channels.general, messages.poll, 'plain'));
    }
    // What somebody else gave them goes with it, and what was there before stays.
    await put(nick, own(channels.general, menu, 'plain'));
    await put(nick, own(channels.general, menu, 'é%'));
    await remove(nick, own(channels.general, menu, 'plain'));
    await remove(nick, own(channels.general, menu, 'é%'));
    await put(lena, own(channels.general, menu, 'plain'));
    await get(olga, `/guilds/${garden}/members`);
    await get(olga, `/guilds/${garden}/audit-log?limit=100`);
  },
};

/** Who is told that somebody liked what they said. */
const telling: Story = {
  name: 'reactions: the author hears of it',
  more(world, { garden, meadow, channels, dms, nick, nora, mona, otto, bea, olga, adam, timo, dan }) {
    applauded(world);
    const wants = (who: Person, target_type: string, target_id: string, level: string) => world.add('notification_overrides', { user_id: who.id, target_type, target_id, level });
    wants(mona, 'channel', channels.general, 'nothing');
    wants(mona, 'guild', garden, 'all');
    wants(olga, 'guild', garden, 'mentions');
    wants(adam, 'guild', meadow, 'nothing');
    wants(adam, 'channel', channels.empty, 'nothing');
    wants(otto, 'channel', dms.group, 'nothing');
    // One says channel and means a server.
    wants(timo, 'channel', garden, 'nothing');
    wants(timo, 'guild', channels.general, 'nothing');
    const ann = world.person('ann', { display_name: 'Ann "é" \u202eb 𝕏' });
    world.member(garden, ann);
    world.phone(adam, 'ios', 'ada0');
    world.phone(timo, 'ios', 'dada');
    for (const who of [dan, ann]) world.browser(who, '201');
    for (const by of [mona, olga, adam, timo, dan, ann, nick, nora]) for (const channel of [channels.general, channels.lobby]) world.message(channel, by, 'like me');
    for (const [dm, people] of [[dms.open, [nick, nora]], [dms.shy, [nick, bea]], [dms.group, [nick, nora, otto]], [dms.secret, [nick, otto]]] as const) for (const by of people) world.message(dm, by, 'like me');
    for (const more of [{ type: 'system_join' }, { type: 'system_pet' }, { metadata: { kind: 'poke' } }, { metadata: { kind: 'streak_warning' } }, { webhook_id: String(world.tables.get('webhooks')![0]!.id) }]) world.message(channels.general, olga, 'like me', more);
  },
  async tell({ put, delete: remove, again, town, world }) {
    const { nick, nora, bea, otto, kid, mona } = town;
    const ann = someone(world, 'ann');
    const likable = world.tables.get('messages')!.filter((one) => one.content === 'like me').map(({ id, channel_id }) => [String(channel_id), String(id)] as const);
    for (const [n, [channel, message]] of likable.entries()) {
      for (const who of [ann, nora, nick, bea, otto]) await put(who, own(channel, message, ['👍', '"é"', '%', '❤️'][n % 4]!));
      // Too soon after the last one, and then not any more.
      await remove(nora, own(channel, message, ['👍', '"é"', '%', '❤️'][n % 4]!));
      await put(nora, own(channel, message, '🎉'));
      again('reaction-notify');
      await put(nora, own(channel, message, '🎉'));
      await put(nora, own(channel, message, '👀'));
      again('reaction-notify');
    }
    const [channel, message] = likable[0]!;
    // Counted before anybody asks whether they want to know.
    await put(kid, own(channel, message, 'a'));
    await put(mona, own(channel, message, 'a'));
    await put(ann, own(channel, message, 'a'));
  },
};

/** One reaction short of a badge, and that is all they hear of. */
const news: Story = {
  name: 'reactions: a badge for whoever is liked',
  more(world, town) {
    for (const user of world.tables.get('users')!) user.notify_reactions = false;
    const { mona, nora, otto, nick, kid, timo, channels, dms, everyone: all, bob } = town;
    for (const [by, reactors, more] of [[mona, 2, {}], [nora, 4, { type: 'reply' }], [otto, 3, {}], [nick, 1, {}], [kid, 2, {}], [timo, 2, { type: 'system_join' }]] as const) {
      const message = world.message(channels.general, by, 'cheer me', more);
      world.react(message, '👏', ...all.filter((one) => ![by, bob, town.olga, town.bea].includes(one)).slice(0, reactors), by, bob);
    }
    for (const more of [{ metadata: { kind: 'poke' } }, { metadata: { kind: 'streak_warning' } }, { type: 'system_pet' }]) world.react(world.message(dms.shy, town.bea, 'cheer me', more), '👏', ...all.slice(5, 9));
  },
  async tell({ put, get, delete: remove, world, town }) {
    const { olga, bea, nick } = town;
    for (const { id, channel_id } of world.tables.get('messages')!.filter((one) => one.content === 'cheer me')) {
      for (const who of [olga, bea, nick]) await put(who, own(String(channel_id), String(id), '👏'));
      await remove(olga, own(String(channel_id), String(id), '👏'));
    }
    for (const who of [town.mona, town.nora, town.otto, town.nick, town.kid, town.timo, bea]) await get(who, '/users/@me/achievements');
  },
};

export default [everywhere, bot, odd, taking, telling, news] satisfies Story[];
