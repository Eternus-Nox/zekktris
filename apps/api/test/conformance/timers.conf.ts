/** A14, C9 to C12, M7, M9, M10: what takes its time, fails, or never comes. */
import net from 'node:net';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  ACK,
  createCast,
  createUser,
  HELLO,
  INVALID_SESSION,
  itFailsOnNode,
  OPCODE,
  signIn,
  useWorld,
} from './rig';

describe('the database', () => {
  const world = useWorld();

  it.each(['sessions', 'users', 'voice_states'])(
    'C9 heartbeats are answered while an IDENTIFY waits for %s',
    async (table) => {
      const { A } = await createCast();
      const { token } = await signIn(A);
      const client = await world.open();
      const gate = await world.gate(table);
      client.identify(token);
      await gate.reached();
      client.heartbeat();
      await client.until('an answer', () => client.frames[1]);
      expect(client.frames.map((frame) => frame.text)).toEqual([HELLO, ACK]);
      await gate.open();
      await client.event('READY');
    },
  );

  const FAILED = { code: 4000, reason: 'internal error' };

  it.each(['sessions', 'users', 'voice_states'])(
    'C12 an IDENTIFY only ends when the database fails while %s is read, and the next one works',
    async (table) => {
      const { A, B } = await createCast();
      const { token } = await signIn(A);
      const neighbour = await world.connect(B);
      const client = await world.open();
      const gate = await world.gate(table);
      client.identify(token);
      await gate.reached();
      world.postgres.cut();
      expect(await client.end()).toEqual(FAILED);
      // No INVALID_SESSION: the web app would stop for good.
      expect(client.frames.map((frame) => frame.text)).toEqual([HELLO]);

      await gate.open();
      await world.connect(A, { token });
      await world.fence(neighbour);
    },
  );

  it('C12 a RESUME that fails this way can be tried again', async () => {
    const { A, G1, general } = await createCast();
    const before = await world.connect(A);
    before.drop();
    const id = world.bus.message(general, G1);
    const client = await world.open();
    const gate = await world.gate('users');
    client.resume(before.token, before.sessionId, before.seq);
    await gate.reached();
    world.postgres.cut();
    expect(await client.end()).toEqual(FAILED);
    expect(client.frames.map((frame) => frame.text)).toEqual([HELLO]);

    await gate.open();
    const after = await world.resume(before);
    expect(after.events('MESSAGE_CREATE', { id })).toHaveLength(1);
  });
});

const SLOW = process.env.ZK_CONFORM_SLOW;
const seconds = (s: number) => new Promise((resolve) => setTimeout(resolve, s * 1_000));
const secondsSince = (start: number) => (Date.now() - start) / 1_000;

const NO_IDENTIFY = { code: 4009, reason: 'IDENTIFY not received in time' };

describe.runIf(SLOW).concurrent('real time', () => {
  const world = useWorld({ sideBySide: true });

  it('C10 whoever never signs in is sent away after 15 s, heartbeats or not', async () => {
    const start = Date.now();
    const client = await world.openRaw();
    await seconds(10);
    client.heartbeat();
    await client.until('the close', () => client.closed, 10_000);
    expect(client.closed).toEqual(NO_IDENTIFY);
    expect(secondsSince(start)).toBeGreaterThanOrEqual(15);
    expect(secondsSince(start)).toBeLessThan(17);
    expect(client.frames.map((frame) => frame.text)).toEqual([HELLO, ACK]);
  }, 30_000);

  it('C10 refused RESUMEs win no time', async () => {
    const start = Date.now();
    const client = await world.openRaw();
    for (let i = 1; i <= 3; i++) {
      await seconds(4);
      client.send({ op: 4, d: {} });
    }
    await client.until('the close', () => client.closed, 10_000);
    expect(client.closed).toEqual(NO_IDENTIFY);
    expect(secondsSince(start)).toBeLessThan(17);
    expect(client.frames.slice(1).map((frame) => frame.text)).toEqual([
      INVALID_SESSION,
      INVALID_SESSION,
      INVALID_SESSION,
    ]);
  }, 30_000);

  it('C11 40 to 50 s after the last heartbeat it is over, and the session can be resumed', async () => {
    const polite = await world.connect(await createUser());
    const client = await world.connectRaw(await createUser());
    await seconds(3);
    const last = Date.now();
    client.heartbeat();
    await seconds(20);
    client.sendFrame(OPCODE.ping); // no heartbeat
    await client.until('the close', () => client.closed, 35_000);
    expect(client.closed).toEqual({ code: 4009, reason: 'heartbeat lapsed' });
    expect(secondsSince(last)).toBeGreaterThanOrEqual(40);
    expect(secondsSince(last)).toBeLessThan(52);
    await world.resume(client);
    await world.fence(polite);
  }, 70_000);

  it('M7 20 changes of activity a second are fine for a minute', async () => {
    // So does the desktop app in a call on an idle machine: they follow the voice.
    const client = await world.connect(await createUser());
    for (let i = 0; i < 1_200; i++) {
      client.send({ op: 3, d: { active: i % 2 === 1 } });
      await seconds(0.05);
    }
    await world.fence(client);
  }, 90_000);

  it('M9 200 sockets that say nothing are all gone after 15 s', async () => {
    const start = Date.now();
    const open = () => world.open({ heartbeat: false });
    const clients = [];
    while (clients.length < 200) {
      clients.push(...(await Promise.all(Array.from({ length: 50 }, open))));
    }
    for (const client of clients) expect(await client.end(20_000)).toEqual(NO_IDENTIFY);
    expect(secondsSince(start)).toBeLessThan(18);
    await world.connect(await createUser());
  }, 30_000);

  it('M10 whoever never answers our close is cut off 30 s later', async () => {
    const client = await world.openRaw();
    client.send('x');
    await client.until('the close', () => client.closed);
    const start = Date.now();
    await client.end(40_000);
    expect(secondsSince(start)).toBeLessThan(32);
  }, 45_000);

  it.each([
    ['nothing', ''],
    ['half a request', 'GET /gateway HTTP/1.1\r\nHost: gate'],
  ])(
    'A14 whoever sends %s is cut off',
    async (_name, text) => {
      const socket = net.connect(world.target.port, '127.0.0.1');
      onTestFinished(() => void socket.destroy());
      socket.on('error', () => {}); // 'close' follows
      socket.write(text);
      socket.resume();
      // Node looks every 30 s for requests older than 60 s.
      await new Promise((resolve) => socket.on('close', resolve));
    },
    95_000,
  );
});

describe.runIf(SLOW).concurrent('real time, with a database that hangs', () => {
  const world = useWorld();

  itFailsOnNode(
    'C10 the 15 s are for the client, not for the database',
    async () => {
      const { token } = await signIn(await createUser());
      const client = await world.open();
      await seconds(9);
      world.postgres.pause();
      client.identify(token);
      await seconds(8); // after ten without an answer it gives up
      expect(client.closed).toBeNull();
      world.postgres.resume();
      await client.event('READY');
    },
    30_000,
  );
});
