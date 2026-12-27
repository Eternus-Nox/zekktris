import { DEFAULT_EVERYONE_PERMISSIONS, Permissions as P } from '@zekktris/shared/permissions';
import type { Story } from '../twin';
import type { Person, Town, World } from '../world';

const LIMITS = ['permission-change', 'role-reorder', 'member-roles'];
const D = DEFAULT_EVERYONE_PERMISSIONS;

/** A server of its own, with somebody of each kind in a call. */
function callers(world: World, town: Town) {
  const garden = world.guild('Voices', town.olga);
  const roles = {
    speaker: world.role(garden, 'Speaker', P.SPEAK | P.CONNECT, 2),
    camera: world.role(garden, 'Camera', P.STREAM, 1),
    admin: world.role(garden, 'Admin', P.ADMINISTRATOR, 5),
  };
  const channels = {
    loud: world.channel(garden, 'guild_voice', 'Loud', { position: 1 }),
    away: world.channel(garden, 'guild_voice', 'Away', { position: 2 }),
    empty: world.channel(garden, 'guild_voice', 'Empty', { position: 3 }),
    stage: world.channel(garden, 'guild_stage', 'Stage', { position: 4 }),
    text: world.channel(garden, 'guild_text', 'text', { position: 5 }),
  };
  const closed = world.channel(garden, 'guild_category', 'Closed', { position: 6 });
  world.override(closed, 'role', garden, 0n, P.SPEAK);
  const locked = world.channel(garden, 'guild_category', 'Locked', { position: 7 });
  world.override(locked, 'role', garden, 0n, P.CONNECT);
  const { nick, nora, adam, mute, hush, otto, bea, kid } = town;
  const { kim, toby } = town.family;
  for (const [who, theirs] of [[nick, []], [nora, [roles.speaker]], [bea, [roles.speaker, roles.camera]], [adam, [roles.admin]], [mute, []], [hush, []], [otto, []], [kid, []], [kim, []], [toby, []]] as Array<[Person, string[]]>) {
    world.member(garden, who, theirs);
    if (![nick, otto].includes(who)) world.talks(who, channels.loud);
  }
  return { garden, roles, channels, closed, locked };
}

let made: ReturnType<typeof callers>;

const speaking: Story = {
  name: 'calls: who may still speak',
  more(world, town) {
    // The town has them in calls elsewhere, and a call is one at a time.
    world.tables.set('voice_states', []);
    made = callers(world, town);
    world.talks(town.nick, made.channels.loud);
    world.talks(town.otto, made.channels.away);
  },
  async tell({ get, patch, put, delete: remove, again, livekitSays, town }) {
    const { garden, roles, channels, closed, locked } = made;
    const { olga, nick, nora, bea, adam } = town;
    const step = async (work: Promise<unknown>) => {
      await work;
      again(...LIMITS);
    };
    const everyone = (permissions: bigint) => step(patch(olga, `/guilds/${garden}/roles/${garden}`, { permissions: String(permissions) }));
    for (const permissions of [D & ~P.SPEAK, D & ~P.STREAM, D & ~P.SPEAK & ~P.STREAM, D, D]) await everyone(permissions);

    // One role, and one person's.
    await everyone(D & ~P.SPEAK);
    for (const role of [roles.speaker, roles.camera]) for (const permissions of [0n, P.SPEAK, P.SPEAK | P.STREAM]) await step(patch(olga, `/guilds/${garden}/roles/${role}`, { permissions: String(permissions) }));
    for (const roleIds of [[roles.speaker], [roles.camera, roles.speaker], [], [roles.admin], []]) await step(patch(olga, `/guilds/${garden}/members/${nick.id}`, { roleIds }));
    await step(remove(olga, `/guilds/${garden}/roles/${roles.camera}`));
    await everyone(D);

    // In one channel.
    const exception = (channel: string, id: string) => `/channels/${channel}/permissions/${id}`;
    for (const [target, id] of [['role', garden], ['role', roles.speaker], ['member', nick.id], ['member', bea.id]] as const) {
      for (const deny of [P.SPEAK, P.STREAM, 0n]) await step(put(olga, exception(channels.loud, id), { type: target, allow: '0', deny: String(deny) }));
      await step(remove(olga, `${exception(channels.loud, id)}?type=${target}`));
    }
    for (const parentId of [closed, null]) await step(patch(olga, `/channels/${channels.loud}`, { parentId }));
    for (const voiceDisabled of [true, true, false]) await step(patch(olga, `/channels/${channels.loud}`, { voiceDisabled }));
    await step(patch(olga, `/channels/${channels.loud}`, { name: 'Nothing for LiveKit' }));
    for (const parentId of [closed, null]) await step(patch(olga, `/guilds/${garden}/channels/positions`, { channels: [{ id: channels.loud, position: 1, parentId }] }));

    // Where people are put while they are away nobody speaks, and nobody is out.
    for (const afkChannelId of [channels.loud, channels.away, null]) await step(patch(olga, `/guilds/${garden}`, { afkChannelId }));

    // Out, but not of the channel where they are put.
    await step(patch(olga, `/guilds/${garden}`, { afkChannelId: channels.away }));
    await step(put(olga, exception(channels.away, garden), { type: 'role', allow: '0', deny: String(P.CONNECT) }));
    await step(put(olga, exception(channels.loud, nick.id), { type: 'member', allow: '0', deny: String(P.CONNECT) }));
    await step(patch(adam, `/guilds/${garden}/members/${nora.id}`, { communicationDisabledUntil: new Date(Date.now() + 600_000).toISOString() }));
    await get(olga, `/guilds/${garden}/voice/states`);
    livekitSays('not_found');
    await everyone(D & ~P.SPEAK);
    livekitSays('nothing');
    await everyone(D);
    livekitSays('yes');
    await step(patch(olga, `/channels/${channels.loud}`, { parentId: locked }));
    await get(olga, `/guilds/${garden}/voice/states`);
  },
};

const goes: Story = {
  name: 'calls: the channel goes, or the server',
  more(world, town) {
    world.tables.set('voice_states', []);
    made = callers(world, town);
    world.talks(town.nick, made.channels.empty);
    world.sits(town.otto, made.channels.stage, { is_speaker: true });
  },
  async tell({ get, delete: remove, town }) {
    const { garden, channels } = made;
    for (const channel of [channels.empty, channels.stage]) await remove(town.olga, `/channels/${channel}`);
    await get(town.olga, `/guilds/${garden}/voice/states`);
    await remove(town.olga, `/guilds/${garden}`);
    for (const who of [town.nora, town.adam]) await get(who, '/guilds');
  },
};

export default [speaking, goes];
