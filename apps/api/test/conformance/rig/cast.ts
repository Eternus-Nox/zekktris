import { DEFAULT_EVERYONE_PERMISSIONS, Permissions } from '@zekktris/shared/permissions';
import { db, schema } from '../../../src/db';
import { nextSnowflake } from '../../../src/snowflake';
import * as seed from '../../seed';

type NewChannel = typeof schema.channels.$inferInsert;

/** A channel of any kind, with whatever columns the scenario needs. */
export async function addChannel(
  guildId: bigint,
  type: NewChannel['type'],
  columns: Partial<NewChannel> = {},
): Promise<bigint> {
  const id = nextSnowflake();
  await db.insert(schema.channels).values({ id, guildId, type, name: `${type}-${id}`, ...columns });
  return id;
}

/** Puts somebody into a voice channel or, without a guild, a DM call. */
export async function joinVoice(
  userId: bigint,
  channelId: bigint,
  guildId: bigint | null,
): Promise<void> {
  const sessionId = `voice-${userId}`;
  await db.insert(schema.voiceStates).values({ userId, channelId, guildId, sessionId });
}

/** Lets a role (the guild's own id is @everyone) or a member see a channel, or
 *  hides it from them. Replaces what was set before. */
export async function setView(
  channelId: bigint,
  targetType: 'role' | 'member',
  targetId: bigint,
  view: 'allow' | 'deny',
): Promise<void> {
  const bits = {
    allow: view === 'allow' ? Permissions.VIEW_CHANNEL : 0n,
    deny: view === 'deny' ? Permissions.VIEW_CHANNEL : 0n,
  };
  const { permissionOverrides: table } = schema;
  await db
    .insert(table)
    .values({ channelId, targetType, targetId, ...bits })
    .onConflictDoUpdate({ target: [table.channelId, table.targetType, table.targetId], set: bits });
}

export type Cast = Awaited<ReturnType<typeof createCast>>;

/** The people and places most scenarios need, new ones every time. Who is who
 *  stands at the end. */
export async function createCast() {
  const person = () => seed.createUser();
  const [O, A, B, C] = [await person(), await person(), await person(), await person()];
  const [D, E, X] = [await person(), await person(), await person()];

  const G1 = await seed.createGuild(O, DEFAULT_EVERYONE_PERMISSIONS);
  for (const member of [O, A, B, C]) await seed.addMember(G1, member);
  const R1 = await seed.createRole(G1, 0n);
  const R2 = await seed.createRole(G1, 0n, 2);
  for (const role of [R1, R2]) await seed.assignRole(G1, A, role);

  const general = await addChannel(G1, 'guild_text');
  const voice = await addChannel(G1, 'guild_voice');
  const stage = await addChannel(G1, 'guild_stage');

  const secret = await addChannel(G1, 'guild_text');
  await setView(secret, 'role', G1, 'deny');
  await setView(secret, 'role', R1, 'allow');
  const secretThread = await addChannel(G1, 'public_thread', { parentId: secret });

  const staff = await addChannel(G1, 'guild_category');
  await setView(staff, 'role', G1, 'deny');
  await setView(staff, 'role', R2, 'allow');
  const desk = await addChannel(G1, 'guild_text', { parentId: staff });
  await setView(desk, 'member', C, 'allow');

  const gone = await addChannel(G1, 'guild_text', { deletedAt: new Date() });

  const G2 = await seed.createGuild(A, DEFAULT_EVERYONE_PERMISSIONS);
  for (const member of [A, B]) await seed.addMember(G2, member);
  const lobby = await addChannel(G2, 'guild_text');

  await seed.addRelationship(A, D, 'friend');
  await seed.addRelationship(D, A, 'friend');
  const dmAE = await seed.createDmChannel([A, E]);
  const groupABE = await seed.createDmChannel([A, B, E], 'group_dm');

  // prettier-ignore
  return {
    // The guild of O. A has the roles R1 and R2, B and C have none.
    G1, O, A, B, C, R1, R2,
    // Everybody in G1 sees these.
    general, voice, stage,
    // Only O and A see these, A through R1.
    secret, secretThread,
    // Only O, A and C see this category and the text channel in it: A through
    // R2, C through an override of their own on desk.
    staff, desk,
    // Nobody sees this one, it is deleted.
    gone,
    // The guild of A, and its channel. B is in it too.
    G2, lobby,
    // A friend of A who shares nothing else with anybody.
    D,
    // E and A have a DM, and one with B as well.
    E, dmAE, groupABE,
    // A stranger to all of them.
    X,
  };
}
