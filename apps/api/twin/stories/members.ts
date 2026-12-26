import { Permissions as P } from '@zekktris/shared/permissions';
import type { Json } from '../json';
import type { Story, Twin } from '../twin';
import type { Person, Town, World } from '../world';
import { clerk, everyone, made } from './small-changes-of-servers';

const [MINUTE, DAY] = [60_000, 24 * 3_600_000];
const LIMITS = ['member-roles', 'permission-change', 'role-reorder'];
const person = (world: World, name: string) => String(world.tables.get('users')!.find((one) => one.username === `${name}_${world.number}`)!.id);

/** One or more for everyone to do something to, by name. */
function pawns(world: World, town: Town, kinds: string[], roles: string[] = [town.roles.quiet]): void {
  for (const who of everyone(town)) for (const kind of kinds) world.member(town.garden, world.person(`${kind}_of_${who.name}`), roles);
}

const changing: Story = {
  name: 'members: everyone changes somebody',
  more: (world, town) => pawns(world, town, ['pawn']),
  async tell({ get, patch, again, town, world }) {
    const { garden, meadow, roles, olga, nick } = town;
    for (const who of everyone(town)) {
      again(...LIMITS);
      const pawn = `/guilds/${garden}/members/${person(world, `pawn_of_${who.name}`)}`;
      for (const roleIds of [[roles.club, roles.quiet], [roles.club], [roles.admin], [roles.club, roles.club, garden], ['7'], []]) await patch(who, pawn, { roleIds });
      await patch(who, pawn, { communicationDisabledUntil: world.at(60 * MINUTE) });
      await patch(who, pawn, { communicationDisabledUntil: null });
      await patch(who, pawn, { roleIds: [roles.quiet], communicationDisabledUntil: world.at(5 * MINUTE) });
      await patch(who, pawn.replace(garden, meadow), { roleIds: [] });
    }
    for (const who of [olga, nick]) await get(who, `/guilds/${garden}/members`);
    await get(olga, `/guilds/${garden}/audit-log?limit=100`);
  },
};

const ranks: Story = {
  name: 'members: who may do what to whom',
  more(world, town) {
    pawns(world, town, ['pawn']);
    const { garden, roles, nora, nick, channels } = town;
    // She would no longer see where she sits, nor would he.
    world.sits(nora, world.channel(garden, 'guild_stage', 'Club stage', { parent_id: town.area }));
    world.tables.get('voice_states')!.find((one) => one.user_id === nick.id)!.channel_id = channels.clubVoice;
    world.tables.get('member_roles')!.push({ guild_id: garden, user_id: nick.id, role_id: roles.club });
    /** Above whoever may only do one thing, and below the mods. */
    for (const kind of ['kick_members', 'manage_roles', 'moderate_members', 'ban_members']) {
      const right = made(world, 'roles', 'guild_id', garden).find((id) => world.tables.get('roles')!.find((one) => one.id === id)!.name === kind.toUpperCase())!;
      world.member(garden, world.person(`second_${kind}`), [right]);
    }
  },
  async tell({ get, patch, again, town, world }) {
    const { garden, roles, olga, adam, mona, nick, nora, otto, dan, bob, timo, pete, channels } = town;
    const actors = [mona, adam, clerk(town, 'manage_roles'), clerk(town, 'moderate_members'), olga];
    const members = [olga, adam, mona, nora, nick, otto, dan, bob, timo, pete, clerk(town, 'manage_roles'), { id: person(world, 'second_manage_roles') }, { id: '7' }, { id: garden }];
    for (const actor of actors) {
      again(...LIMITS);
      for (const target of members) {
        const path = `/guilds/${garden}/members/${target.id}`;
        const theirs = world.tables.get('member_roles')!.filter((one) => one.user_id === target.id && one.guild_id === garden).map((one) => String(one.role_id));
        // Nothing new, one more, and all of them gone.
        for (const roleIds of [theirs, [...theirs, roles.quiet], []]) await patch(actor, path, { roleIds });
        await patch(olga, path, { roleIds: theirs });
        again('member-roles');
        for (const until of [MINUTE, -MINUTE]) await patch(actor, path, { communicationDisabledUntil: world.at(until) });
      }
    }
    // To themselves: down, and not up.
    for (const actor of [mona, adam, clerk(town, 'manage_roles'), nora, nick, olga]) {
      for (const roleIds of [[roles.admin, roles.mod], [roles.quiet], [roles.quiet, roles.reader], []]) await patch(actor, `/guilds/${garden}/members/${actor.id}`, { roleIds });
      await patch(actor, `/guilds/${garden}/members/${actor.id}`, { communicationDisabledUntil: null });
    }
    // What they had while they talked.
    for (const who of [olga, nora]) for (const what of [`channels/${channels.clubVoice}/voice/states`, `guilds/${garden}/voice/states`]) await get(who, `/${what}`);
  },
};

const saying: Story = {
  name: 'members: with something wrong',
  async tell({ patch, again, town, world }) {
    const { garden, roles, olga, adam, nick } = town;
    const path = `/guilds/${garden}/members/${nick.id}`;
    const change = async (...changes: object[]) => {
      for (const one of changes) await patch(olga, path, one as Json);
      again('member-roles');
    };
    await change({}, { roleIds: null }, { roleIds: 'x' }, { roleIds: ['x'] }, { roleIds: [7] }, { roleIds: [roles.club], nickname: 'x' }, { nickname: 'x' });
    // No longer than the most roles a server can have.
    await change({ roleIds: Array.from({ length: 1000 }, () => roles.club) }, { roleIds: Array.from({ length: 1001 }, () => roles.club) }, { roleIds: Array.from({ length: 1000 }, (_, n) => String(n + 1)) });
    const until = (communicationDisabledUntil: unknown) => ({ communicationDisabledUntil });
    const soon = world.at(60 * MINUTE);
    await change(...[
      '', ' ', 'x', 7, false, soon.slice(0, 10), soon.replace('Z', ''), soon.replace('T', ' '), soon.replace('Z', '+00:00'), soon.replace('Z', '+01:30'), soon.replace('Z', '-0130'), soon.replace('Z', '+01'), soon.replace('Z', 'z'), ` ${soon}`,
      soon.replace(/\.\d+/, ''), soon.replace(/\.\d+/, '.1234567'), soon.replace(/:\d\d\.\d+/, ''), '2026-02-30T00:00:00Z', '2026-13-01T00:00:00Z', '2026-12-31T24:00:00Z', '2026-12-31T23:59:60Z', '0001-01-01T00:00:00Z', '9999-12-31T23:59:59.999Z',
      world.at(28 * DAY - MINUTE), world.at(28 * DAY + MINUTE), world.at(-1), world.at(-DAY),
    ].map(until));
    await change({ roleIds: [roles.quiet], communicationDisabledUntil: world.at(29 * DAY) }, { roleIds: ['7'], communicationDisabledUntil: soon });
    await patch(adam, path, { roleIds: [roles.club], communicationDisabledUntil: soon }, { shaken: true });
    for (let n = 0; n < 62; n++) await patch(olga, path, { roleIds: n % 2 ? [] : [roles.quiet] });
    for (const wrong of [`/guilds/7/members/${nick.id}`, `/guilds/${garden}/members/7`, `/guilds/${garden}/members/@me`]) await patch(olga, wrong, { roleIds: [] });
  },
};

/** What belongs to someone in a server, and what of it belongs elsewhere. */
function settleIn(world: World, town: Town, who: string): void {
  const { garden, channels, meadow, roles } = town;
  const them = { id: who } as Person;
  world.override(channels.general, 'member', who, P.MANAGE_MESSAGES, 0n);
  world.override(channels.club, 'member', who, P.VIEW_CHANNEL, 0n);
  if (!world.tables.get('guild_members')!.some((one) => one.guild_id === meadow && one.user_id === who)) world.member(meadow, them);
  world.override(made(world, 'channels', 'guild_id', meadow)[0]!, 'member', who, P.VIEW_CHANNEL, 0n);
  if (!world.tables.get('member_roles')!.some((one) => one.user_id === who && one.role_id === roles.quiet)) world.add('member_roles', { guild_id: garden, user_id: who, role_id: roles.quiet });
}

const removing: Story = {
  name: 'members: everyone throws somebody out',
  more(world, town) {
    pawns(world, town, ['kicked', 'banned', 'free']);
    for (const [n, who] of everyone(town).entries()) {
      for (const kind of ['kicked', 'banned']) {
        const pawn = person(world, `${kind}_of_${who.name}`);
        settleIn(world, town, pawn);
        if (n % 2) world.talks({ id: pawn, name: kind } as Person, n % 3 ? town.channels.voice : town.channels.clubVoice);
        else world.sits({ id: pawn, name: kind } as Person, town.channels.stage);
      }
      world.add('bans', { guild_id: town.garden, user_id: person(world, `free_of_${who.name}`), moderator_id: town.olga.id, reason: 'before', created_at: world.at(-DAY) });
    }
  },
  async tell({ get, put, delete: remove, livekitSays, town, world }) {
    const { garden, meadow, lost, olga, adam, mona, nora } = town;
    for (const [n, who] of everyone(town).entries()) {
      livekitSays(n % 4 === 3 ? 'not_found' : 'yes');
      const of = (kind: string) => person(world, `${kind}_of_${who.name}`);
      for (const server of [garden, garden, meadow, lost]) await remove(who, `/guilds/${server}/members/${of('kicked')}`);
      for (const body of [{ reason: `by ${who.name}` }, undefined, { reason: null }]) await put(who, `/guilds/${garden}/bans/${of('banned')}`, body);
      await put(who, `/guilds/${garden}/bans/${of('free')}`, { reason: 'again' });
      for (let twice = 0; twice < 2; twice++) await remove(who, `/guilds/${garden}/bans/${of('free')}`);
    }
    for (const who of [olga, adam, mona, nora]) for (const what of ['members', 'bans', 'voice/states', 'audit-log?limit=100']) await get(who, `/guilds/${garden}/${what}`);
    // LiveKit says nothing at all, and nobody waits for that.
    livekitSays('nothing');
    world.talks(mona, town.channels.voice);
    await remove(olga, `/guilds/${garden}/members/${mona.id}`);
    livekitSays('yes');
  },
};

const outranked: Story = {
  name: 'members: whom one can throw out',
  async tell({ get, put, delete: remove, town, world }) {
    const { garden, olga, adam, mona, nick, nora, otto, dan, bob, lena, ban, kid } = town;
    const actors = [mona, clerk(town, 'kick_members'), clerk(town, 'ban_members'), adam, olga];
    for (const actor of actors) {
      for (const target of [actor, olga, adam, otto, dan, ban, { id: '7' }, { id: garden }]) {
        await remove(actor, `/guilds/${garden}/members/${target.id}`);
        await put(actor, `/guilds/${garden}/bans/${target.id}`, { reason: 'x' });
        await remove(actor, `/guilds/${garden}/bans/${target.id}`);
      }
    }
    for (const target of [nick, nora, bob, lena]) {
      await put(olga, `/guilds/${garden}/bans/${target.id}`, { reason: 'é "x"\u0007' });
      for (const what of ['/guilds', '/users/@me/read-states']) await get(target, what);
    }
    for (const reason of ['', ' ', 'x'.repeat(512), 'x'.repeat(513), 7, 'a\u0000b', '🌷'.repeat(300)]) await put(olga, `/guilds/${garden}/bans/${otto.id}`, { reason });
    await put(olga, `/guilds/${garden}/bans/${kid.id}`, { reason: 'Shaken' }, { shaken: true });
    await remove(olga, `/guilds/${garden}/bans/${kid.id}`, undefined, { shaken: true });
    await remove(olga, `/guilds/${garden}/members/${dan.id}`, undefined, { shaken: true });
    for (const path of ['/guilds/7/bans/8', '/guilds/7/members/8']) await remove(olga, path);
    await get(olga, `/guilds/${garden}/bans`);
    void world;
  },
};

const taking: Story = {
  name: 'members: everyone takes roles for themselves',
  more(world, town) {
    const { garden, meadow, nick } = town;
    world.role(garden, 'Badge', P.VIEW_CHANNEL | P.SEND_MESSAGES, 1, { self_assignable: true });
    // Was harmless when it was set free.
    world.role(garden, 'Strong', P.MANAGE_ROLES, 1, { self_assignable: true });
    world.role(meadow, 'Theirs', 0n, 1, { self_assignable: true });
    world.role(garden, 'Bot', 0n, 1, { self_assignable: true, managed: true });
    // A backup can bring that.
    world.tables.get('roles')!.find((one) => one.id === garden)!.self_assignable = true;
    world.tables.get('guild_members')!.find((one) => one.guild_id === meadow && one.user_id === nick.id)!.rules_acknowledged_at = world.at(0);
  },
  async tell({ get, put, delete: remove, town, world }) {
    const { garden, meadow, roles, olga, nora, nick } = town;
    const [badge, strong, theirs, bot] = ['Badge', 'Strong', 'Theirs', 'Bot'].map((name) => String(world.tables.get('roles')!.find((one) => one.name === name)!.id));
    const all = [garden, ...Object.values(roles), badge!, strong!, theirs!, bot!, '7'];
    const of = (role: string, server = garden) => `/guilds/${server}/members/@me/roles/${role}`;
    for (const who of everyone(town)) {
      for (const role of all) await put(who, of(role));
      await put(who, of(roles.club));
      for (const role of all) await remove(who, of(role));
      await remove(who, of(roles.club));
      for (const role of [theirs!, badge!]) await put(who, of(role, meadow));
    }
    for (const call of [put, remove]) await call(nick, of(roles.club), undefined, { shaken: true });
    for (const who of [olga, nora]) await get(who, `/guilds/${garden}/members`);
    await get(olga, `/guilds/${garden}/audit-log?limit=100`);
  },
};

const hidden: Story = {
  name: 'members: out of the calls that a role hid',
  more(world, town) {
    const { garden, channels, roles, nick, mona } = town;
    // A place to be parked in, which hardly anyone sees.
    world.tables.get('guilds')!.find((one) => one.id === garden)!.afk_channel_id = channels.clubVoice;
    const den = world.channel(garden, 'guild_voice', 'Den');
    const podium = world.channel(garden, 'guild_stage', 'Podium');
    for (const channel of [den, podium]) {
      world.override(channel, 'role', garden, 0n, P.VIEW_CHANNEL);
      world.override(channel, 'role', roles.writer, P.VIEW_CHANNEL, 0n);
    }
    for (let n = 0; n < 5; n++) {
      const writer = world.person(`writer${n}`);
      world.member(garden, writer, [roles.writer]);
      if (n < 4) world.talks(writer, n < 3 ? den : channels.clubVoice);
      if (n > 1) world.sits(writer, podium, { is_speaker: n === 2 });
    }
    world.sits(mona, podium);
    void nick;
  },
  async tell({ get, patch, delete: remove, again, town, world }: Twin) {
    const { garden, roles, olga } = town;
    const look = async () => {
      for (const what of ['voice/states', 'members']) await get(olga, `/guilds/${garden}/${what}`);
    };
    await patch(olga, `/guilds/${garden}/members/${person(world, 'writer0')}`, { roleIds: [roles.quiet] });
    await patch(olga, `/guilds/${garden}/members/${person(world, 'writer3')}`, { roleIds: [] });
    await look();
    again(...LIMITS);
    // Everyone who has it, at once.
    await remove(olga, `/guilds/${garden}/roles/${roles.writer}`);
    await look();
  },
};

export default [changing, ranks, saying, removing, outranked, taking, hidden] satisfies Story[];
