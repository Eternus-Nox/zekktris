/**
 * Q: random servers, and whether everybody hears exactly what they may see.
 *
 * A failure names its seed: ZK_CONFORM_SEED=… makes the same servers and the same
 * changes again. ZK_CONFORM_SERVERS=… sets how many there are, 60 by default.
 */
import { randomInt } from 'node:crypto';
import { expect, it } from 'vitest';
import { listViewableGuildChannelIdsByGuild } from '../../src/services/permissions';
import { createUser, db, nextSnowflake, Permissions, schema, sql, useWorld } from './rig';

const SEED = Number(process.env.ZK_CONFORM_SEED || randomInt(2 ** 31));
const SERVERS = Number(process.env.ZK_CONFORM_SERVERS || 60);
const PEOPLE = 30;

const world = useWorld();

type ChannelType = (typeof schema.channels.$inferInsert)['type'];

interface Override {
  type: 'role' | 'member';
  allow: bigint;
  deny: bigint;
}

interface Channel {
  id: bigint;
  guildId: bigint;
  type: ChannelType;
  /** A category, or for a thread the channel it is in. */
  parent: Channel | null;
  isDeleted: boolean;
  /** By the id of the role or member. The one for everyone has the server's id. */
  overrides: Map<bigint, Override>;
}

interface Server {
  id: bigint;
  owner: bigint;
  /** What each role may do. Everyone has the one with the server's id. */
  roles: Map<bigint, bigint>;
  /** The other roles each member has. */
  members: Map<bigint, Set<bigint>>;
  channels: Channel[];
}

const { ADMINISTRATOR, MANAGE_CHANNELS, VIEW_CHANNEL } = Permissions;
const ROOMS: ChannelType[] = ['guild_text', 'guild_voice', 'guild_stage', 'guild_forum'];

const isCategory = ({ type }: Channel) => type === 'guild_category';

/** Nobody ever says anything in a category that was deleted. Node keeps it in the
 *  view of those who see a channel left behind in it. Rust doesn't. */
const isSilent = (channel: Channel) => isCategory(channel) && channel.isDeleted;

/** The channels somebody can see. Written anew on purpose, not taken from either gateway. */
function viewOf({ id, owner, roles, members, channels }: Server, user: bigint): Set<bigint> {
  const live = channels.filter(({ isDeleted }) => !isDeleted);
  const held = members.get(user);
  if (!held) return new Set(); // not even the owner
  const base = [id, ...held].reduce((bits, role) => bits | roles.get(role)!, 0n);
  if (owner === user || base & ADMINISTRATOR) return new Set(live.map((channel) => channel.id));

  /** Everyone's override, then those of all their roles as one, then their own.
   *  In each step, what is allowed wins over what is denied. */
  const apply = (channel: Channel, base: bigint) =>
    [[id], [...held], [user]].reduce((bits, targets) => {
      const step = targets.flatMap((target) => channel.overrides.get(target) ?? []);
      const denied = step.reduce((all, { deny }) => all | deny, 0n);
      return step.reduce((all, { allow }) => all | allow, bits & ~denied);
    }, base);

  const canSee = (channel: Channel): boolean => {
    const { type, parent } = channel;
    if (type === 'public_thread') return !parent!.isDeleted && canSee(parent!);
    // First the category, even if it was deleted, and then the channel itself.
    const bits = apply(channel, parent ? apply(parent, base) : base);
    return (bits & (ADMINISTRATOR | VIEW_CHANNEL)) !== 0n;
  };

  // A category is there for what one can see in it, or for those who may fill it.
  const inside = live.filter((channel) => !isCategory(channel) && canSee(channel));
  const categories = live.filter(
    (channel) =>
      isCategory(channel) &&
      (inside.some(({ parent }) => parent === channel) ||
        (canSee(channel) && (base & MANAGE_CHANNELS) !== 0n)),
  );
  return new Set([...inside, ...categories].map((channel) => channel.id));
}

/** Numbers from 0 to 1 that depend on nothing but the seed (mulberry32). */
function randomFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let bits = Math.imul(state ^ (state >>> 15), state | 1);
    bits ^= bits + Math.imul(bits ^ (bits >>> 7), bits | 61);
    return ((bits ^ (bits >>> 14)) >>> 0) / 2 ** 32;
  };
}

const random = randomFrom(SEED);
const chance = (probability: number) => random() < probability;
const upTo = (most: number) => Math.floor(random() * (most + 1));
const several = <T>(count: number, make: () => T): T[] => Array.from({ length: count }, make);

function pick<T>(from: Iterable<T>): T {
  const list = [...from];
  return list[upTo(list.length - 1)]!;
}

/** Any permissions at all. The three that count here are as likely as told. */
function somePermissions(view: number, manage: number, administrator: number): bigint {
  const likely = new Map<bigint, number>([
    [VIEW_CHANNEL, view],
    [MANAGE_CHANNELS, manage],
    [ADMINISTRATOR, administrator],
  ]);
  const bits = Object.values(Permissions).filter((bit) => chance(likely.get(bit) ?? 0.3));
  return bits.reduce((all, bit) => all | bit, 0n);
}

const someOverride = (type: Override['type']): Override => ({
  type,
  allow: somePermissions(0.35, 0.2, 0.03),
  deny: somePermissions(0.35, 0.2, 0.03),
});

function someChannel(
  type: ChannelType,
  parent: Channel | null,
  { id, roles, members }: Pick<Server, 'id' | 'roles' | 'members'>,
): Channel {
  const overrides = new Map<bigint, Override>();
  for (const role of roles.keys()) {
    if (chance(role === id ? 0.4 : 0.15)) overrides.set(role, someOverride('role'));
  }
  for (const user of members.keys()) {
    if (chance(0.07)) overrides.set(user, someOverride('member'));
  }
  const isDeleted = chance(0.1);
  return { id: nextSnowflake(), guildId: id, type, parent, isDeleted, overrides };
}

function someServer(people: bigint[]): Server {
  const id = nextSnowflake();
  const roles = new Map([[id, somePermissions(0.6, 0.05, 0.02)]]);
  const others = several(1 + upTo(5), () => nextSnowflake());
  for (const role of others) roles.set(role, somePermissions(0.25, 0.15, 0.06));
  const members = new Map(
    people
      .filter((_, i) => i < 2 || chance(0.35))
      .map((user) => [user, new Set(others.filter(() => chance(0.3)))]),
  );
  const server = { id, roles, members };
  const categories = several(1 + upTo(3), () => someChannel('guild_category', null, server));
  const rooms = several(3 + upTo(6), () =>
    someChannel(pick(ROOMS), chance(0.7) ? pick(categories) : null, server),
  );
  const threads = several(upTo(4), () => someChannel('public_thread', pick(rooms), server));
  const owner = pick(chance(0.9) ? members.keys() : people);
  return { ...server, owner, channels: [...categories, ...rooms, ...threads] };
}

async function writeServers(servers: Server[]): Promise<void> {
  await db
    .insert(schema.guilds)
    .values(servers.map(({ id, owner }) => ({ id, name: 'Random', ownerId: owner })));
  const roles = servers.flatMap(({ id: guildId, roles }) =>
    [...roles].map(([id, permissions], position) => {
      return { id, guildId, name: 'role', position, permissions };
    }),
  );
  await db.insert(schema.roles).values(roles);
  const members = servers.flatMap(({ id: guildId, members }) =>
    [...members].map(([userId, held]) => ({ guildId, userId, held })),
  );
  await db.insert(schema.guildMembers).values(members);
  const held = members.flatMap(({ held, ...member }) =>
    [...held].map((roleId) => ({ ...member, roleId })),
  );
  await db.insert(schema.memberRoles).values(held);
  await writeChannels(servers.flatMap(({ channels }) => channels));
}

async function writeChannels(channels: Channel[]): Promise<void> {
  const rows = channels.map(({ id, guildId, type, parent, isDeleted }) => {
    return { id, guildId, type, parentId: parent?.id, deletedAt: isDeleted ? new Date() : null };
  });
  await db.insert(schema.channels).values(rows);
  const overrides = channels.flatMap(({ id: channelId, overrides }) =>
    [...overrides].map(([targetId, { type: targetType, allow, deny }]) => {
      return { channelId, targetType, targetId, allow, deny };
    }),
  );
  if (overrides.length > 0) await db.insert(schema.permissionOverrides).values(overrides);
}

const writeOverride = (channel: Channel, target: bigint, { type, allow, deny }: Override) => sql`
  INSERT INTO permission_overrides (channel_id, target_type, target_id, allow, deny)
  VALUES (${channel.id}, ${type}, ${target}, ${allow}, ${deny})
  ON CONFLICT (channel_id, target_type, target_id) DO UPDATE SET allow = ${allow}, deny = ${deny}`;

interface Change {
  write: () => Promise<unknown>;
  /** Whose view the API says has changed: everybody's, or this member's. */
  of?: bigint;
}

/** Changes something about a server that decides who sees what. */
function someChange(server: Server): Change {
  const { id, roles, members, channels } = server;
  const channel = pick(channels);
  const role = pick(roles.keys());
  const user = pick(members.keys());
  const categories = [null, ...channels.filter(isCategory)];

  switch (upTo(6)) {
    case 0: {
      const [target, type] = chance(0.7) ? ([role, 'role'] as const) : ([user, 'member'] as const);
      const override = someOverride(type);
      channel.overrides.set(target, override);
      return { write: () => writeOverride(channel, target, override) };
    }
    case 1: {
      const target = pick([...channel.overrides.keys(), role]);
      channel.overrides.delete(target);
      const write = async () => sql`
        DELETE FROM permission_overrides WHERE channel_id = ${channel.id} AND target_id = ${target}`;
      return { write };
    }
    case 2: {
      const permissions = somePermissions(0.4, 0.15, 0.06);
      roles.set(role, permissions);
      return {
        write: async () => sql`UPDATE roles SET permissions = ${permissions} WHERE id = ${role}`,
      };
    }
    case 3: {
      const theirs = pick([...roles.keys()].filter((other) => other !== id));
      const held = members.get(user)!;
      if (held.delete(theirs)) {
        const write = async () =>
          sql`DELETE FROM member_roles WHERE user_id = ${user} AND role_id = ${theirs}`;
        return { write, of: user };
      }
      held.add(theirs);
      const row = { guildId: id, userId: user, roleId: theirs };
      return { write: async () => db.insert(schema.memberRoles).values(row), of: user };
    }
    case 4: {
      const created = { ...someChannel(pick(ROOMS), pick(categories), server), isDeleted: false };
      channels.push(created);
      return { write: () => writeChannels([created]) };
    }
    case 5: {
      const room = pick(channels.filter(({ type }) => ROOMS.includes(type)));
      const parent = pick(categories);
      room.parent = parent;
      const write = async () =>
        sql`UPDATE channels SET parent_id = ${parent?.id ?? null} WHERE id = ${room.id}`;
      return { write };
    }
    default: {
      server.owner = user;
      return { write: async () => sql`UPDATE guilds SET owner_id = ${user} WHERE id = ${id}` };
    }
  }
}

it(`Q ${SERVERS} random servers, seed ${SEED}`, async () => {
  const people: bigint[] = [];
  for (let i = 0; i < PEOPLE; i++) people.push(await createUser());
  const servers = several(SERVERS, () => someServer(people));
  await writeServers(servers);
  const clients = await Promise.all(people.map((user) => world.connect(user)));

  /** Says something in every channel, and tells where each person heard it. */
  async function heard(): Promise<Array<Set<string>>> {
    const before = clients.map(({ frames }) => frames.length);
    for (const { id, channels } of servers) {
      for (const channel of channels) if (!isSilent(channel)) world.bus.message(channel.id, id);
    }
    await world.fence(...clients);
    return clients.map(({ frames }, i) => {
      const messages = frames.slice(before[i]).filter(({ t }) => t === 'MESSAGE_CREATE');
      return new Set(messages.map(({ d }) => d.channelId));
    });
  }

  /** The channels REST lists for each person. If it went by another rule, apps would
   *  show channels that stay silent. */
  async function listed(): Promise<Array<Set<string>>> {
    const ids = servers.map(({ id }) => id);
    const views = people.map((user) => listViewableGuildChannelIdsByGuild(ids, user));
    return (await Promise.all(views)).map((view) => new Set([...view.values()].flat().map(String)));
  }

  function expectRule(what: string, seen: Array<Set<string>>): void {
    const wrong = servers.flatMap((server, s) =>
      people.flatMap((user, p) => {
        const view = viewOf(server, user);
        return server.channels.flatMap((channel, c) => {
          const isRight = seen[p]!.has(String(channel.id)) === view.has(channel.id);
          if (isRight || isSilent(channel)) return [];
          const how = view.has(channel.id) ? 'is missing' : 'is too much';
          return [`person ${p}: ${channel.type} ${c} of server ${s} ${how}`];
        });
      }),
    );
    expect(wrong, `${what}, seed ${SEED}`).toEqual([]);
  }

  expectRule('heard after signing in', await heard());
  expectRule('listed by REST', await listed());

  const views = () =>
    people.map((user) => new Set(servers.flatMap((server) => [...viewOf(server, user)])));
  const [seenBefore, framesBefore] = [views(), clients.map(({ frames }) => frames.length)];
  const changes = servers.map((server) => several(3, () => someChange(server)));
  // And in each server a new channel for everybody. Whoever has been told of that one
  // has been told of the rest.
  const last = servers.map(({ id: guildId, channels }) => {
    const channel: Channel = {
      id: nextSnowflake(),
      guildId,
      type: 'guild_text',
      parent: null,
      isDeleted: false,
      overrides: new Map([[guildId, { type: 'role', allow: VIEW_CHANNEL, deny: 0n }]]),
    };
    channels.push(channel);
    return channel;
  });

  // All is written before the first signal: what is read behind one may be newer.
  for (const { write } of changes.flat()) await write();
  await writeChannels(last);
  for (const [s, { id }] of servers.entries()) {
    for (const { of } of changes[s]!) world.bus.viewabilityChanged(id, of);
    world.bus.viewabilityChanged(id);
  }

  const lastIds = new Set(last.map(({ id }) => String(id)));
  for (const [p, user] of people.entries()) {
    const mine = servers.filter(({ members }) => members.has(user)).length;
    const told = () => clients[p]!.events('CHANNEL_CREATE', ({ id }) => lastIds.has(id)).length;
    await clients[p]!.until('news of all their servers', () => told() === mine, 30_000);
  }
  await world.fence(...clients);

  const silent = servers.flatMap(({ channels }) => channels.filter(isSilent));
  const silentIds = new Set(silent.map(({ id }) => String(id)));
  for (const [p, seenAfter] of views().entries()) {
    const came = [...seenAfter].filter((id) => !seenBefore[p]!.has(id)).map((id) => `+${id}`);
    const went = [...seenBefore[p]!].filter((id) => !seenAfter.has(id)).map((id) => `-${id}`);
    const told = clients[p]!.frames.slice(framesBefore[p]).flatMap(({ t, d }) => {
      if (t === 'CHANNEL_CREATE') return [`+${d.id}`];
      return t === 'CHANNEL_DELETE' && !silentIds.has(d.id) ? [`-${d.id}`] : [];
    });
    expect(told.sort(), `news for person ${p}, seed ${SEED}`).toEqual([...came, ...went].sort());
  }
  expectRule('heard after the changes', await heard());
  expectRule('listed by REST after the changes', await listed());
}, 120_000);
