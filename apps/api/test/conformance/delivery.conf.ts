/** E: whom an event on the bus reaches, and what they get. */
import { beforeEach, expect, it } from 'vitest';
import {
  type Audience,
  type Cast,
  type Client,
  createCast,
  itFailsOnNode,
  sql,
  to,
  useWorld,
} from './rig';

const world = useWorld();

type Name = 'O' | 'A' | 'A2' | 'B' | 'C' | 'D' | 'E' | 'X';

let cast: Cast;
/** Everybody has one device online, and A a second one, A2. */
let online: Record<Name, Client>;

beforeEach(async () => {
  cast = await createCast();
  const { O, A, B, C, D, E, X } = cast;
  const people = Object.entries({ O, A, A2: A, B, C, D, E, X });
  const connected = people.map(async ([name, id]) => [name, await world.connect(id)]);
  online = Object.fromEntries(await Promise.all(connected));
});

let lastId = 0;
const newId = () => `event-${++lastId}`;

/** Who has got the event with this id by now: a name for every copy. */
async function receivers(id: string): Promise<string> {
  await world.fence(...Object.values(online));
  const copies = Object.entries(online).flatMap(([name, client]) =>
    client.events(undefined, { id }).map(() => name),
  );
  return copies.sort().join(' ');
}

/** Publishes an event for this audience and tells whom it reached. */
async function reached(audience: Audience): Promise<string> {
  const id = newId();
  world.bus.publish('SOMETHING', { id }, audience);
  return receivers(id);
}

it('E1 one for a person reaches all their devices, once', async () => {
  expect(await reached(to.user(cast.A))).toBe('A A2');
});

it('E2 one about a DM for one of its people reaches them while they have it', async () => {
  const { E, dmAE } = cast;
  expect(await reached(to.dmRecipient(E, dmAE))).toBe('E');
  await sql`DELETE FROM dm_recipients WHERE channel_id = ${dmAE} AND user_id = ${E}`;
  world.bus.membership({ op: 'dm_remove', userId: E, channelId: dmAE });
  expect(await reached(to.dmRecipient(E, dmAE))).toBe('');
});

it('E3 one for a guild reaches its members and nobody else', async () => {
  expect(await reached(to.guild(cast.G1))).toBe('A A2 B C O');
  expect(await reached(to.guild(cast.G2))).toBe('A A2 B');
});

it('E4 one in a channel reaches those who can see it and nobody else', async () => {
  const { G1, general, secret, secretThread, desk, gone } = cast;
  expect(await reached(to.channel(general, G1))).toBe('A A2 B C O');
  expect(await reached(to.channel(secret, G1))).toBe('A A2 O');
  expect(await reached(to.channel(secretThread, G1))).toBe('A A2 O');
  expect(await reached(to.channel(desk, G1))).toBe('A A2 C O');
  expect(await reached(to.channel(gone, G1))).toBe('');
});

it('E5 one in a DM reaches the people in it and nobody else', async () => {
  expect(await reached(to.channel(cast.dmAE, null))).toBe('A A2 E');
  expect(await reached(to.channel(cast.groupABE, null))).toBe('A A2 B E');
});

itFailsOnNode('E6 a list that names somebody twice gets them one copy', async () => {
  const { A, B } = cast;
  expect(await reached(to.users(A, B, A))).toBe('A A2 B');
});

it('E7 one for guilds and people reaches everybody once', async () => {
  const { A, E, G1, G2 } = cast;
  expect(await reached(to.multiUser([G1, G2], [A, E]))).toBe('A A2 B C E O');
});

it('E8 a status is told per shared guild and once without, the pick only to its owner', async () => {
  const { A, D, G1, G2, dmAE, groupABE } = cast;
  // A picks Invisible: the API writes the row, then says what others may know.
  // Rust doesn't pass that on but tells what the row says, so the two must agree.
  await sql`UPDATE users SET status = 'invisible', chosen_status = 'invisible' WHERE id = ${A}`;
  world.bus.publish(
    'PRESENCE_UPDATE',
    { user_id: A, status: 'offline' },
    to.presence({
      guildIds: [G1, G2],
      dmChannelIds: [dmAE, groupABE],
      userIds: [D, A],
      self: { userId: A, chosenStatus: 'invisible' },
    }),
  );

  const status = { user_id: String(A), status: 'offline' };
  const inG1 = { [String(G1)]: { ...status, guild_id: String(G1) } };
  const inG2 = { [String(G2)]: { ...status, guild_id: String(G2) } };
  const without = { null: { ...status, guild_id: null } };
  const own = { null: { ...status, guild_id: null, chosen_status: 'invisible' } };
  const expected: Record<Name, object> = {
    O: inG1,
    A: { ...inG1, ...inG2, ...own },
    A2: { ...inG1, ...inG2, ...own },
    B: { ...inG1, ...inG2, ...without },
    C: inG1,
    D: without,
    E: without,
    X: {},
  };

  /** By guild, the last that somebody was told. How often doesn't matter: a
   *  repeat changes nothing on screen. Before this, A only ever read online. */
  const told = (name: Name) =>
    Object.fromEntries(
      online[name].events('PRESENCE_UPDATE', status).map(({ d }) => [d.guild_id, d]),
    );
  const names = Object.keys(expected) as Name[];
  for (const name of names) {
    const wanted = Object.keys(expected[name]).length;
    await online[name].until(
      `news of A for ${name}`,
      () => Object.keys(told(name)).length >= wanted,
    );
  }
  await world.fence(...Object.values(online));
  expect(Object.fromEntries(names.map((name) => [name, told(name)]))).toEqual(expected);

  for (const name of names.filter((name) => !name.startsWith('A'))) {
    expect(online[name].frames.map((frame) => frame.text).join()).not.toContain('invisible');
  }
});

it("E9 a stranger gets nothing of other people's", async () => {
  const { A, B, G1, general, dmAE } = cast;
  const audiences = [
    to.user(A),
    to.users(A, B),
    to.dmRecipient(A, dmAE),
    to.guild(G1),
    to.channel(general, G1),
    to.channel(dmAE, null),
    to.multiUser([G1], [A]),
  ];
  for (const audience of audiences) world.bus.publish('SOMETHING', {}, audience);
  await world.fence(online.X, online.A);
  expect(online.A.events('SOMETHING')).toHaveLength(audiences.length);
  expect(online.X.events('SOMETHING')).toHaveLength(0);
});

it('E10 the payload arrives byte for byte', async () => {
  const payload = {
    id: newId(),
    half: 'half an emoji: \ud83d',
    whole: '🐾 Zoë   </script> \u007f "\\" \n\u0001',
    long: 'x'.repeat(40_000),
    numbers: [1e21, 0.1, 123456789012345680000],
    nested: { b: { a: [null, true, {}, []] }, 'a key': '' },
  };
  world.bus.publish('MESSAGE_CREATE', payload, to.user(cast.A));
  const { text, s } = await online.A.event('MESSAGE_CREATE', { id: payload.id });
  expect(text).toBe(`{"op":0,"t":"MESSAGE_CREATE","d":${JSON.stringify(payload)},"s":${s}}`);
});

it('E11 what the servers tell each other never reaches an app', async () => {
  for (const name of ['something_new', 'tick']) {
    world.bus.publish(`_zk.internal.${name}`, { id: name }, to.user(cast.A));
    world.bus.publish(`_zk.internal.${name}`, { id: name }, to.guild(cast.G1));
    expect(await receivers(name)).toBe('');
  }
});

it('E12 an event without a payload has no d', async () => {
  world.bus.publish('SOMETHING', undefined, to.user(cast.A));
  const { text, s } = await online.A.event('SOMETHING');
  expect(text).toBe(`{"op":0,"t":"SOMETHING","s":${s}}`);
});
