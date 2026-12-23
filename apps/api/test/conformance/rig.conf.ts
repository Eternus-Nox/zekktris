/** The rig itself: its parts do what the scenarios count on. */
import postgres from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';
import { RoomServiceClient } from '../../src/lib/livekit';
import { Redis } from '../../src/lib/redis';
import {
  ACK,
  addMember,
  type Cast,
  createCast,
  createMessage,
  eventually,
  FakeRedis,
  itFailsOnNode,
  OPCODE,
  setView,
  signIn,
  startWorld,
  TARGET,
  to,
  useWorld,
} from './rig';

let cast: Cast;

beforeAll(async () => {
  cast = await createCast();
});

describe('the clients', () => {
  const world = useWorld();

  it('close, and are answered in kind', async () => {
    const client = await world.connect(cast.A);
    client.close(4000, 'force reconnect');
    expect(await client.end()).toEqual({ code: 4000, reason: 'force reconnect' });
  });

  it('come back to their session, with what they missed', async () => {
    const before = await world.connect(cast.A);
    before.drop();
    const id = world.bus.message(cast.general, cast.G1);
    const after = await world.resume(before);
    expect(after.sessionId).toBe(before.sessionId);
    expect(after.events('MESSAGE_CREATE', { id })).toHaveLength(1);
    await world.fence(after);
  });

  it('can stop reading and catch up', async () => {
    const client = await world.connectRaw(cast.A);
    client.stopReading();
    const id = world.bus.message(cast.general, cast.G1);
    client.startReading();
    await client.event('MESSAGE_CREATE', { id });
  });

  it('can be rude, frame by frame', async () => {
    const client = await world.openRaw();
    client.sendFrame(OPCODE.ping, 'hello');
    const pong = await client.until('a pong', () => client.wire[1]);
    expect(pong).toMatchObject({ opcode: OPCODE.pong, payload: Buffer.from('hello') });
    client.send('{"op":1}', { masked: false });
    expect(await client.end()).toEqual({ code: 1002, reason: '' });

    const leaving = await world.openRaw();
    leaving.sendClose(1000, 'bye');
    expect(await leaving.end()).toEqual({ code: 1000, reason: 'bye' });
  });
});

describe('the bus', () => {
  const world = useWorld();

  it('carries the signals of the services', async () => {
    const { B, X, G1, general } = await createCast();
    const [b, x] = [await world.connect(B), await world.connect(X)];

    await setView(general, 'role', G1, 'deny');
    await setView(general, 'member', X, 'allow');
    world.bus.viewabilityChanged(G1);
    await b.event('CHANNEL_DELETE', { id: general });

    await addMember(G1, X);
    world.bus.membership({
      op: 'guild_add',
      userId: X,
      guildId: G1,
      viewableChannelIds: [general],
    });
    const id = world.bus.message(general, G1);
    await x.event('MESSAGE_CREATE', { id });
    await world.fence(b);
    expect(b.events('MESSAGE_CREATE')).toEqual([]);

    world.bus.forceDisconnect(X);
    expect(await x.end()).toEqual({ code: 4004, reason: 'account disabled' });
  });

  it('carries those about one sign-in and one message', async () => {
    const { A, E, dmAE } = await createCast();
    const { token, sessionId } = await signIn(A);
    const [tab, other] = [await world.connect(A, { token }), await world.connect(A)];
    await world.connect(E);

    const messageId = await createMessage(dmAE, { authorId: A });
    world.bus.dmDelivery({ messageId, channelId: dmAE, authorId: A, recipientId: E });
    await other.event('MESSAGE_DELIVERED', { channel_id: dmAE });

    world.bus.sessionDisconnect(A, sessionId);
    expect(await tab.end()).toEqual({ code: 1000, reason: 'page hide beacon' });
    await world.fence(other);
  });

  it('shows what the servers say, and under which id', async () => {
    // Someone new: about people who were online already there is nothing to say.
    const { A } = await createCast();
    const client = await world.connect(A);
    const { i, a } = await eventually('the status on the bus', () =>
      world.bus.sent('PRESENCE_UPDATE').find(({ d }) => d.user_id === String(A)),
    );
    expect(a.kind).toBe('presence');
    // Under its own id a server takes a message for its echo.
    world.bus.publish('SOMETHING', {}, to.user(A), { i });
    await world.fence(client);
    expect(client.events('SOMETHING')).toEqual([]);
  });
});

describe('the target', () => {
  const world = useWorld();

  it('can be stopped, killed and started', async () => {
    const client = await world.connect(cast.A);
    expect(await world.target.stop()).toBe(0);
    expect(await client.end()).toEqual({ code: 1001, reason: 'server shutting down' });
    await world.startTarget();
    const other = await world.connect(cast.A);
    await world.target.kill();
    expect(await other.end()).toBeNull();
  });

  it('is there again for the next scenario, with an empty Redis', async () => {
    expect(world.redis.hash(`zekktris:presence:u:${cast.A}`)).toEqual({});
    await world.connect(cast.A);
  });

  it('can be held in the middle of an IDENTIFY', async () => {
    const { token } = await signIn(cast.A);
    const client = await world.open();
    const gate = await world.gate('users');
    client.identify(token);
    await gate.reached();
    expect(client.events()).toEqual([]);
    await gate.open();
    await client.event('READY');
  });

  itFailsOnNode('is expected to fail a flagged scenario if it is Node', async () => {
    expect(TARGET).toBe('rust');
  });
});

describe('Redis', () => {
  const world = useWorld();

  it('cuts its connections, and the target subscribes again', async () => {
    const client = await world.connect(cast.A);
    const before = world.redis.count('SUBSCRIBE');
    world.redis.cut();
    await eventually('a new subscription', () => world.redis.count('SUBSCRIBE') > before);
    await world.fence(client);
  });

  it('goes away and comes back', async () => {
    const client = await world.connect(cast.A);
    await world.redis.stop();
    await world.connect(cast.B);
    await world.redis.start();
    await eventually('a subscriber', () => world.redis.subscribers() > 0);
    await world.fence(client);
  });

  it('hangs, and answers in order when it is over', async () => {
    const client = await world.connect(cast.A);
    world.redis.pause();
    const ids = [1, 2, 3].map(() => world.bus.message(cast.general, cast.G1));
    expect(world.redis.published.map(({ message }) => message).join()).not.toContain(ids[0]);
    world.redis.resume();
    await world.fence(client);
    expect(client.events('MESSAGE_CREATE').map((event) => event.d.id)).toEqual(ids);
  });

  it('loses the messages it is told to', async () => {
    const client = await world.connect(cast.A);
    world.redis.dropPublish = (message) => message.includes('"lost":true');
    const id = world.bus.message(cast.general, cast.G1, { lost: true });
    await world.fence(client);
    expect(client.events('MESSAGE_CREATE', { id })).toEqual([]);
  });

  it("answers what it doesn't know with an error, and notes it", async () => {
    const redis = new FakeRedis();
    await redis.start();
    const client = new Redis(redis.url, { maxRetriesPerRequest: 0 });
    await expect(client.eval('return 1', 0)).rejects.toThrow("doesn't know: EVAL return 1");
    expect(() => redis.call('LPUSH', 'list', 'item')).toThrow("doesn't know: LPUSH list item");
    expect(redis.unknown).toEqual(['EVAL return 1', 'LPUSH list item']);
    client.disconnect();
    await redis.stop();
  });
});

describe('Postgres', () => {
  const world = useWorld();

  it('notes the statements', async () => {
    const before = world.postgres.statements.length;
    await world.connect(cast.A);
    const statements = world.postgres.statements.slice(before).join('\n');
    for (const table of ['sessions', 'users', 'guild_members', 'permission_overrides']) {
      expect(statements).toContain(table);
    }
  });

  it('hangs until it is told to go on', async () => {
    const { token } = await signIn(cast.A);
    const client = await world.open();
    world.postgres.pause();
    client.identify(token);
    client.heartbeat();
    await client.until('an ack', () => client.frames.some((frame) => frame.text === ACK));
    expect(client.events()).toEqual([]);
    world.postgres.resume();
    await client.event('READY');
  });

  it('goes away and comes back', async () => {
    const { token } = await signIn(cast.A);
    const client = await world.open();
    await world.postgres.stop();
    client.identify(token);
    expect(await client.end(15_000)).toEqual({ code: 4000, reason: 'internal error' });
    await world.postgres.start();
    // Not with the target: its driver may leave a connection that never says a
    // word, and whoever gets that one waits 10 s (postgres.js 3.4.9).
    const url = new URL(process.env.DATABASE_URL!);
    url.port = String(world.postgres.port);
    const direct = postgres(url.href, { max: 1 });
    expect(await direct`SELECT 1 AS one`).toEqual([{ one: 1 }]);
    await direct.end();
  });
});

describe('LiveKit and the seams', () => {
  const world = useWorld({ seams: { closeGraceMs: 50, voiceGraceMs: 200 } });

  it('tells who is still in a room', async () => {
    const url = `http://127.0.0.1:${world.livekit.port}`;
    const livekit = new RoomServiceClient(url, 'key', 'secret', { timeoutMs: 5000 });
    await expect(livekit.getParticipant('g1-c2', '3')).rejects.toMatchObject({ status: 404 });
    world.livekit.participant = 'there';
    expect(await livekit.getParticipant('g1-c2', '3')).toMatchObject({ identity: '3' });
    const question = { method: 'GetParticipant', room: 'g1-c2', identity: '3' };
    expect(world.livekit.requests).toEqual([question, question]);
  });

  it('make 45 s short', async () => {
    const [a, d] = [await world.connect(cast.A), await world.connect(cast.D)];
    a.drop();
    await d.event('PRESENCE_UPDATE', { user_id: cast.A, status: 'offline' });
  });
});

describe('the API', () => {
  const world = useWorld();

  it('runs beside the target, on the same database and bus', async () => {
    const client = await world.connect(cast.A);
    const before = client.frames.length;
    const api = await world.startApi();
    await world.fence(client);
    expect(client.frames.slice(before).map((frame) => frame.t)).toEqual(['FENCE']);

    const answer = await api.request('PATCH', '/users/@me', {
      token: client.token,
      body: { status: 'dnd', statusSource: 'manual' },
    });
    expect(answer).toMatchObject({ status: 200, body: { user: { chosenStatus: 'dnd' } } });
    await client.event('PRESENCE_UPDATE', { chosen_status: 'dnd' });
  });

  it('works on, second after second, without a surprise for Redis', async () => {
    await world.startApi();
    const before = world.redis.count('SPOP');
    await eventually('its jobs to come round twice', () => world.redis.count('SPOP') >= before + 2);
    expect(world.redis.unknown).toEqual([]);
  });

  it('knows a browser by its refresh cookie', async () => {
    const { refreshToken } = await signIn(cast.A);
    const api = await world.startApi();
    const answer = await api.request('POST', '/auth/refresh', {
      headers: { cookie: `zekktris_refresh=${refreshToken}` },
    });
    expect(answer).toMatchObject({ status: 200, body: { accessToken: expect.any(String) } });
    await world.connect(cast.A, { token: answer.body.accessToken });
  });

  it('can be the target itself on Node', async () => {
    const whole = await startWorld({ wholeApi: true });
    await whole.connect(cast.A);
  });
});

describe.concurrent('scenarios side by side', () => {
  const world = useWorld({ sideBySide: true });
  let isOver = false;

  it('end when they like', async () => {
    await world.connect(cast.A);
    isOver = true;
  });

  it('and leave each other alone', async () => {
    const client = await world.connect(cast.B);
    await eventually('the end of the other one', () => isOver);
    await world.connect(cast.C);
    await world.fence(client);
  });
});
