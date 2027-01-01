import { Permissions as P } from '@zekktris/shared/permissions';
import type { Json } from '../json';
import type { Story } from '../twin';
import type { Town, World } from '../world';
import { clerk, everyone, someone } from './small-changes-of-servers';

const LIMITS = ['permission-change', 'role-reorder', 'member-roles'];
const NAMES = ['', ' ', 'x', ' é "x" ', 'x'.repeat(100), 'x'.repeat(101), '🌷'.repeat(50), 'a\nb', 'a\u200bb\u202e', '\u200b', 'everyone', '@everyone'];
const RIGHTS = ['0', '2', 2, String(P.VIEW_CHANNEL | P.SEND_MESSAGES), String(P.ADMINISTRATOR), String(P.MANAGE_ROLES), String(P.KICK_MEMBERS | P.BAN_MEMBERS), String((1n << 34n) - 1n), String(1n << 40n), String((1n << 63n) - 1n), String(1n << 63n), '99999999999999999999', '999999999999999999999', '', ' 1', '-1', -1, 1.5, '1.5', '0x1', '1e3', 1e3, 1e15, 1e300, null, true, ['2'], '٣'];
const COLOURS = [0, 1, 0xffffff, 0x1000000, -1, 1.5, '1', null];
const FLAGS = [true, false, null, 0, 'true'];
/** Those of the garden by name. */
const roles = (world: World, town: Town) => Object.fromEntries(world.tables.get('roles')!.filter((one) => one.guild_id === town.garden).map((one) => [String(one.name), String(one.id)]));

/** More kinds of roles than the town has. */
function more(world: World, town: Town): void {
  const { garden, meadow, olga } = town;
  world.role(garden, 'Bot', 0n, 1, { managed: true });
  world.role(garden, 'Boost', P.VIEW_CHANNEL, 1, { managed: true, self_assignable: true });
  // Was harmless when it was set free.
  world.role(garden, 'Strong', P.MANAGE_ROLES, 1, { self_assignable: true });
  world.role(garden, 'Low', P.VIEW_CHANNEL, 1);
  world.role(meadow, 'Theirs', 0n, 1);
  // Two who may manage roles, one of them from higher up.
  const chief = world.person('chief');
  world.member(garden, chief, [world.role(garden, 'Chief', P.MANAGE_ROLES | P.VIEW_CHANNEL | P.SEND_MESSAGES, 3)]);
  void olga;
}
const chief = (world: World) => someone(world, 'chief');

const making: Story = {
  name: 'roles: everyone makes some',
  more(world, town) {
    more(world, town);
    // As many as there can be, and one less.
    for (const [name, most] of [['Full', 999], ['Nearly full', 998]] as const) {
      const id = world.guild(name, town.nora);
      for (let n = 0; n < most; n++) world.role(id, `R${n}`, 0n, 1);
    }
  },
  async tell({ get, post, town, world }) {
    const { garden, meadow, lost, olga, adam, nora } = town;
    const makers = [...everyone(town), chief(world)];
    for (const who of makers) {
      for (const server of [garden, meadow, lost]) await post(who, `/guilds/${server}/roles`, { name: `by ${who.name}` });
      for (const permissions of [P.VIEW_CHANNEL, P.MANAGE_ROLES, P.KICK_MEMBERS, P.ADMINISTRATOR]) await post(who, `/guilds/${garden}/roles`, { name: 'x', permissions: String(permissions) });
    }
    for (const who of [olga, adam, clerk(town, 'manage_roles')]) for (const permissions of RIGHTS) await post(who, `/guilds/${garden}/roles`, { name: 'x', permissions });
    for (const wrong of [{}, ...NAMES.map((name) => ({ name })), ...COLOURS.map((color) => ({ name: 'x', color })), ...FLAGS.flatMap((flag) => [{ name: 'x', hoist: flag }, { name: 'x', mentionable: flag }]), { name: 'x', position: 7, selfAssignable: true, description: 'x' }]) {
      await post(olga, `/guilds/${garden}/roles`, wrong as Json);
    }
    await post(olga, `/guilds/${garden}/roles`, { name: 'All of it', color: 0xff8800, permissions: '6', hoist: true, mentionable: true }, { shaken: true });
    for (const name of ['Full', 'Nearly full']) for (let n = 0; n < 2; n++) await post(nora, `/guilds/${world.tables.get('guilds')!.find((one) => one.name === name)!.id}/roles`, { name: 'one more' });
    await get(olga, `/guilds/${garden}/roles`);
    await get(olga, `/guilds/${garden}/audit-log?limit=100`);
  },
};

const changing: Story = {
  name: 'roles: everyone changes some',
  more,
  async tell({ get, patch, again, town, world }) {
    const { garden, meadow, olga, adam, nick } = town;
    const all = roles(world, town);
    const of = (role: string) => `/guilds/${garden}/roles/${role}`;
    for (const who of [...everyone(town), chief(world)]) {
      again(...LIMITS);
      for (const role of Object.values(all)) await patch(who, of(role), { color: Number(BigInt(who.id) & 0xffffffn) });
      for (const change of [{ permissions: String(P.VIEW_CHANNEL) }, { permissions: String(P.MANAGE_GUILD) }, { position: 2 }, { position: 3 }, { position: 4, name: 'Up' }]) await patch(who, of(all.Low!), change as unknown as Json);
    }
    for (const who of [olga, adam, chief(world)]) {
      for (const role of [garden, all.Bot!, all.Boost!, all.Strong!, all.Low!, town.roles.club]) {
        again(...LIMITS);
        for (const change of [
          {}, { name: 'Other' }, { position: 1 }, { position: 9 }, { hoist: false }, { hoist: true }, { mentionable: false }, { mentionable: true }, { selfAssignable: false }, { selfAssignable: true },
          { permissions: '6', selfAssignable: true }, { permissions: String(P.MANAGE_ROLES), selfAssignable: true }, { permissions: String(P.MANAGE_ROLES) }, { selfAssignable: true }, { selfAssignable: false, permissions: String(P.MANAGE_ROLES) }, { permissions: '2' }, { description: 'Come in' },
        ]) await patch(who, of(role), change as Json);
      }
    }
    again(...LIMITS);
    await get(nick, `/guilds/${garden}/roles`);
    for (const role of [garden, all.Low!, '7', '0', String(world.tables.get('roles')!.find((one) => one.name === 'Theirs')!.id)]) for (const who of [olga, adam]) await patch(who, of(role), { name: 'Elsewhere' });
    await patch(olga, `/guilds/${meadow}/roles/${all.Low}`, { name: 'Elsewhere' });
    await patch(olga, `/guilds/7/roles/8`, { name: 'Elsewhere' });
    for (const wrong of [
      ...NAMES.map((name) => ({ name })), ...RIGHTS.map((permissions) => ({ permissions })), ...COLOURS.map((color) => ({ color })), ...[0, 1, -1, 2 ** 31 - 1, 2 ** 31, 1.5, '1', null].map((position) => ({ position })), ...FLAGS.flatMap((flag) => [{ hoist: flag }, { mentionable: flag }, { selfAssignable: flag }]),
      ...['', ' ', ' é "x"\n ', 'a\u0000b', 'a\u0001b\u200bc\u202e', 'x'.repeat(200), 'x'.repeat(201), `${'x'.repeat(200)}\u200b`, '🌷'.repeat(100), null, 7, '\u200b'].map((description) => ({ description })), { unknown: 1 },
    ]) {
      again('permission-change');
      await patch(olga, of(all.Low!), wrong as Json);
    }
    again('permission-change');
    await patch(adam, of(all.Low!), { name: 'All of it', color: 1, permissions: '6', hoist: true, mentionable: true, position: 2, selfAssignable: true, description: 'Everything' }, { shaken: true });
    again('permission-change');
    for (let n = 0; n < 62; n++) await patch(olga, of(all.Low!), { color: n });
    await get(olga, `/guilds/${garden}/audit-log?limit=100`);
  },
};

const ordering: Story = {
  name: 'roles: everyone puts them in another order',
  more,
  async tell({ get, patch, again, town, world }) {
    const { garden, meadow, olga, adam } = town;
    const all = roles(world, town);
    const path = `/guilds/${garden}/roles`;
    const place = (role: string, position: unknown) => ({ id: role, position });
    for (const who of [...everyone(town), chief(world)]) {
      for (const positions of [
        [place(all.Low!, 2), place(all.Boost!, 1)], [place(all.Low!, 1)], [place(all.Low!, 3)], [place(garden, 9)], [place(garden, 9), place(all.Low!, 2)], [place(all.Admin!, 1)], [place('7', 1)], [place(all.Low!, 1), place(all.Low!, 9)],
      ]) await patch(who, path, { positions } as Json);
      await get(who, path);
    }
    again(...LIMITS);
    const theirs = String(world.tables.get('roles')!.find((one) => one.name === 'Theirs')!.id);
    for (const positions of [
      [], null, 'x', [null], [{}], [place('x', 1)], [place(all.Low!, 0)], [place(all.Low!, 2 ** 31)], [place(all.Low!, 2 ** 31 - 1)], [place(all.Low!, 1.5)], [place(all.Low!, '1')], [{ ...place(all.Low!, 2), more: 1 }], [place(theirs, 5), place(all.Low!, 4)],
      Array.from({ length: 1000 }, (_, n) => place(String(n + 1), 1)), Array.from({ length: 1001 }, () => place(all.Low!, 1)),
      // All of them the other way round.
      Object.values(all).map((role, n, { length }) => place(role, length - n)),
    ]) await patch(olga, path, { positions } as Json);
    await patch(olga, path, {});
    await get(olga, path);
    await patch(adam, path, { positions: [place(all.Low!, 2), place(all.Boost!, 3)] } as Json, { shaken: true });
    again(...LIMITS);
    for (let n = 0; n < 32; n++) await patch(olga, path, { positions: [place(all.Low!, 1 + (n % 3))] } as Json);
    await patch(olga, `/guilds/7/roles`, { positions: [place(all.Low!, 1)] } as Json);
    await patch(olga, `/guilds/${meadow}/roles`, { positions: [place(all.Low!, 1)] } as Json);
    await get(olga, `/guilds/${garden}/audit-log?limit=100`);
  },
};

const deleting: Story = {
  name: 'roles: everyone deletes some',
  more(world, town) {
    more(world, town);
    const { garden, channels, nick, nora, kid, messages } = town;
    for (const who of everyone(town)) {
      const role = world.role(garden, `Of ${who.name}`, 0n, 0);
      for (const member of [nick, kid]) world.add('member_roles', { guild_id: garden, user_id: member.id, role_id: role });
      world.override(channels.general, 'role', role, P.VIEW_CHANNEL, 0n);
      world.override(channels.club, 'role', role, P.VIEW_CHANNEL, 0n);
      world.add('reaction_roles', { message_id: messages.hello, emoji: `:${who.name}`, guild_id: garden, channel_id: channels.general, role_id: role, created_at: world.at(0) });
    }
    // She sits where only the club may be.
    void nora;
  },
  async tell({ get, delete: remove, again, town, world }) {
    const { garden, meadow, olga, adam, nick } = town;
    const all = roles(world, town);
    const of = (role: string, server = garden) => `/guilds/${server}/roles/${role}`;
    for (const who of everyone(town)) {
      again(...LIMITS);
      for (const role of [all[`Of ${who.name}`]!, all[`Of ${who.name}`]!, garden, all.Bot!, all.Admin!, '7']) await remove(who, of(role));
    }
    for (const who of [chief(world), adam, olga]) for (const role of [all.Low!, all.Chief!, all.Reader!, all.Club!, all.Admin!]) await remove(who, of(role));
    again(...LIMITS);
    await remove(olga, of(all.Quiet!, meadow));
    await remove(olga, of('8', '7'));
    await remove(olga, of(all.Quiet!), undefined, { shaken: true });
    for (const what of ['roles', 'members', 'reaction-roles', 'channels', 'audit-log?limit=100']) for (const who of [olga, nick]) await get(who, `/guilds/${garden}/${what}`);
  },
};

const reacting: Story = {
  name: 'roles: everyone ties some to reactions',
  more(world, town) {
    more(world, town);
    const { meadow, olga } = town;
    const channel = world.channel(meadow, 'guild_text', 'ties');
    world.add('reaction_roles', { message_id: world.message(channel, olga, 'tap for a role'), emoji: 'theirs', guild_id: meadow, channel_id: channel, role_id: String(world.tables.get('roles')!.find((one) => one.name === 'Theirs')!.id), created_at: world.at(0) });
  },
  async tell({ get, put, delete: remove, town, world }) {
    const { garden, meadow, channels, messages, thread, olga, adam, nick } = town;
    const all = roles(world, town);
    const path = `/guilds/${garden}/reaction-roles`;
    const tie = { messageId: messages.liked, channelId: channels.general, emoji: 'x', roleId: all.Low! };
    const of = (messageId: string, emoji: string) => `${path}?messageId=${messageId}&emoji=${encodeURIComponent(emoji)}`;
    for (const who of [...everyone(town), chief(world)]) {
      for (const role of [all.Low!, all.Club!, all.Admin!, garden]) await put(who, path, { ...tie, emoji: who.name, roleId: role });
      await put(who, path, { ...tie, emoji: 'the same' });
      await remove(who, of(messages.liked, who.name));
      await remove(who, of(messages.liked, 'a'));
    }
    const theirs = String(world.tables.get('roles')!.find((one) => one.name === 'Theirs')!.id);
    const secret = world.tables.get('messages')!.find((one) => one.channel_id === channels.club)!;
    for (const wrong of [
      { channelId: channels.club }, { channelId: channels.club, messageId: String(secret.id) }, { channelId: town.dms.open }, { channelId: '7' }, { channelId: channels.gone, messageId: String(world.tables.get('messages')!.find((one) => one.channel_id === channels.gone)!.id) }, { channelId: thread }, { messageId: '7' }, { messageId: messages.removed },
      { roleId: '7' }, { roleId: theirs }, { emoji: '' }, { emoji: 'x'.repeat(64) }, { emoji: 'x'.repeat(65) }, { emoji: '🌷'.repeat(32) }, { emoji: ' ' }, { emoji: 'a\u0000b' }, { emoji: null },
    ]) for (const who of [olga, adam]) await put(who, path, { ...tie, ...wrong } as Json);
    await put(olga, path, tie, { shaken: true });
    await get(olga, path);
    for (const [id, emoji] of [[messages.hello, '🌷'], [messages.hello, '🌷'], ['7', 'x'], [messages.hello, '%'], [messages.hello, 'x'.repeat(65)], ['x', 'x'], ['', '']] as const) await remove(olga, of(id, emoji));
    for (const query of ['', '?messageId=7', '?emoji=x', `?messageId=${messages.hello}&messageId=7&emoji=x`]) await remove(olga, path + query);
    await remove(olga, of(messages.hello, '🌻'), undefined, { shaken: true });
    // Those of another server are none of this one's.
    const elsewhere = String(world.tables.get('reaction_roles')!.find((one) => one.emoji === 'theirs')!.message_id);
    for (const who of [olga, adam]) await remove(who, of(elsewhere, 'theirs'));
    for (const server of ['7', meadow]) {
      await put(olga, `/guilds/${server}/reaction-roles`, tie);
      await remove(olga, of(messages.liked, 'b').replace(garden, server));
    }
    await get(nick, path);
    await get(olga, path);
  },
};

export default [making, changing, ordering, deleting, reacting] satisfies Story[];
