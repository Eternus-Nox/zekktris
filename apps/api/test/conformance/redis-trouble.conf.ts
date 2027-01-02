/** N: broken messages on the bus, and a Redis that is cut off, hangs or is gone. */
import { describe, expect, it } from 'vitest';
import {
  activity,
  type Client,
  createCast,
  createMessage,
  createUser,
  eventually,
  to,
  useWorld,
} from './rig';

const world = useWorld();

describe("N1 what can't be read is logged and passed over", () => {
  const event = (more: object) => JSON.stringify({ i: 'harness', t: 'SOMETHING', d: {}, ...more });

  const UNREADABLE: Record<string, (userId: bigint) => string | Buffer> = {
    'no text at all': () => '',
    'not JSON': () => 'rubbish',
    '5 MB that are not JSON': () => 'x'.repeat(5_000_000),
    'bytes that are not UTF-8': () => Buffer.from([0x22, 0xff, 0xfe, 0x22]),
    null: () => 'null',
    'a list': () => '[]',
    'an empty object': () => '{}',
    'an event for nobody': () => event({}),
    'an audience of a kind nobody knows': () => event({ a: { kind: 'room', roomId: '1' } }),
    'a user id that is no number': () => event({ a: { kind: 'user', userId: 'abc' } }),
    'an order to disconnect somebody, for nobody': (userId) =>
      event({ t: '_zk.internal.force_disconnect', d: { userId: String(userId) } }),
  };

  const errors = () => world.target.log.filter((line) => /error/i.test(line));

  it.each(Object.keys(UNREADABLE))('%s', async (name) => {
    const userId = await createUser();
    const client = await world.connect(userId);
    const before = errors().length;

    world.redis.publish(UNREADABLE[name]!(userId));
    await world.fence(client);

    expect(client.events('SOMETHING')).toEqual([]);
    await eventually('a line in the log', () => errors().length > before);
    const longest = Math.max(...errors().map((line) => line.length));
    expect(longest).toBeLessThan(2_000);
  });

  it('a signal that makes no sense changes nothing', async () => {
    const userId = await createUser();
    const client = await world.connect(userId);
    const broken = {
      membership: [{}, { op: 'guild_add' }, { op: 'something_new', userId }],
      viewability_invalidate: [{}, { scope: 'guild' }, { scope: 'user', guildId: 'abc' }],
      force_disconnect: [{}, { userId: 'abc' }],
      session_disconnect: [{}, { userId }],
      dm_delivery: [{}],
    };
    for (const [name, payloads] of Object.entries(broken)) {
      for (const d of payloads) world.bus.publish(`_zk.internal.${name}`, d, to.user(userId));
    }
    await world.fence(client);
  });
});

it('N2 what it published itself and gets back is dropped', async () => {
  const { A, E, dmAE } = await createCast();
  const a = await world.connect(A);
  await createMessage(dmAE, { authorId: A });
  await world.connect(E); // tells A that the message was delivered, on the bus too
  await a.event('MESSAGE_DELIVERED');
  const { i } = await eventually(
    'its copy on the bus',
    () => world.bus.sent('MESSAGE_DELIVERED')[0],
  );
  await world.fence(a);
  expect(a.events('MESSAGE_DELIVERED')).toHaveLength(1);

  world.bus.publish('SOMETHING', {}, to.user(A), { i });
  world.bus.publish('_zk.internal.force_disconnect', { userId: A }, to.user(A), { i });
  await world.fence(a);
  expect(a.events('SOMETHING')).toEqual([]);
});

it('N3 when the line is cut it is back within 5 s, and nothing comes twice', async () => {
  const { A, B, G1, general } = await createCast();
  const [a, b] = [await world.connect(A), await world.connect(B)];
  const sent = [world.bus.message(general, G1)];

  // Somebody goes on writing all the time.
  const subscriptions = world.redis.count('SUBSCRIBE');
  const cutAt = Date.now();
  world.redis.cut();
  await eventually('a new subscription', () => {
    sent.push(world.bus.message(general, G1));
    return world.redis.count('SUBSCRIBE') > subscriptions;
  });
  const afterwards = [1, 2, 3].map(() => world.bus.message(general, G1));
  sent.push(...afterwards);
  await world.fence(a, b);

  for (const client of [a, b]) {
    const got = client.events('MESSAGE_CREATE').map(({ d }) => d.id);
    expect(got).toEqual(sent.filter((id) => got.includes(id)));
    expect(got.slice(-3)).toEqual(afterwards);
  }
  // Others hear from it again, too: it says every 5 s how far it got.
  await eventually(
    'a word from it on the bus',
    () => world.redis.published.some(({ fromServer, at }) => fromServer && at > cutAt),
    10_000,
  );
});

it('N5 a Redis that hangs keeps nobody out', async () => {
  const { A, B } = await createCast();
  const b = await world.connect(B);
  world.redis.pause();
  const a = await world.connect(A);
  const [hello, ready] = [a.frames[0]!, a.events('READY')[0]!];
  expect(ready.at - hello.at).toBeLessThan(3_000);
  await b.event('PRESENCE_UPDATE', { user_id: A, status: 'online' });
  world.redis.resume();
  await world.fence(a, b);
});

it('N6 10,000 events arrive in order, whomever they are for', async () => {
  const { O, A, B, E, G1, secret, dmAE } = await createCast();
  const [o, a, b, e] = [
    await world.connect(O),
    await world.connect(A),
    await world.connect(B),
    await world.connect(E),
  ];
  const audiences = [
    { audience: to.guild(G1), reaches: [o, a, b] },
    { audience: to.channel(secret, G1), reaches: [o, a] },
    { audience: to.channel(dmAE, null), reaches: [a, e] },
    { audience: to.user(B), reaches: [b] },
    { audience: to.multiUser([G1], [E]), reaches: [o, a, b, e] },
  ];
  const expected = new Map<Client, number[]>([o, a, b, e].map((client) => [client, []]));
  for (let n = 0; n < 10_000; n++) {
    const { audience, reaches } = audiences[n % audiences.length]!;
    world.bus.publish('NUMBER', { n }, audience);
    for (const client of reaches) expected.get(client)!.push(n);
  }
  for (const [client, numbers] of expected) {
    // A fence looks at every frame each time one arrives: too much work until
    // most of them are here.
    await client.until('most of them', () => client.frames.length > numbers.length, 20_000);
    await world.fence(client);
    expect(client.events('NUMBER').map(({ d }) => d.n)).toEqual(numbers);
  }
});

it('N7 with Redis gone, people on this gateway still hear of each other', async () => {
  const { A, E, dmAE } = await createCast();
  const a = await world.connect(A);
  const messageId = await createMessage(dmAE, { authorId: A });
  await world.redis.stop();

  const e = await world.connect(E, { active: 'away' });
  await a.event('PRESENCE_UPDATE', { user_id: E, status: 'idle' });
  await a.event('MESSAGE_DELIVERED', (d) => d.message_ids.includes(String(messageId)));
  e.send({ op: 3, d: activity(true) });
  await a.event('PRESENCE_UPDATE', { user_id: E, status: 'online' });
});
