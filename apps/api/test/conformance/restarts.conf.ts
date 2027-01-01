/** O: the gateway, the API or the database goes away and comes back. */
import { describe, expect, it } from 'vitest';
import {
  createCast,
  eventually,
  INVALID_SESSION,
  itFailsOnNode,
  setView,
  signIn,
  sql,
  TARGET,
  useWorld,
} from './rig';

const statusOf = async (userId: bigint) =>
  (await sql`SELECT status FROM users WHERE id = ${userId}`)[0]!.status as string;

describe('the gateway', () => {
  const world = useWorld();

  it('O1 says goodbye when it is stopped, and nobody goes offline for it', async () => {
    const { A, B, C } = await createCast();
    const inUse = await world.connect(A);
    const idle = await world.connect(B, { active: 'away' });
    const oldApp = await world.connect(C, { device: 'ios', active: null });
    const nobodyYet = await world.open();

    expect(await world.target.stop()).toBe(0);
    for (const client of [inUse, idle, oldApp, nobodyYet]) {
      expect(await client.end()).toEqual({ code: 1001, reason: 'server shutting down' });
    }

    expect([await statusOf(A), await statusOf(B), await statusOf(C)]).toEqual([
      'online',
      'idle',
      'online',
    ]);
    const key = (userId: bigint) => `zekktris:presence:u:${userId}`;
    const entries = [A, B, C].map((userId) =>
      Object.values(world.redis.hash(key(userId))).map((entry) => JSON.parse(entry)),
    );
    const t = expect.closeTo(Date.now(), -4); // give or take 5 s
    // Node takes its entries back, except that old apps are on their way back.
    // Rust leaves everybody's, as devices that have just closed and still count:
    // so they keep their status until they return.
    const left = { l: 1, a: 1, h: 1, c: t, t };
    expect(entries).toEqual(
      TARGET === 'node'
        ? [[], [], [{ l: 0, a: 0, g: 1, t }]]
        : [[{ ...left, r: 1 }], [{ ...left, a: 0, w: 1 }], [{ ...left, g: 1 }]],
    );
    expect(world.redis.call('PTTL', key(C))).toBeGreaterThan(80_000);
  });

  it.each(['stop', 'kill'] as const)('O2 has forgotten all sessions after a %s', async (end) => {
    const { A } = await createCast();
    const before = await world.connect(A);
    await world.target[end]();
    await before.end();
    await world.startTarget();

    const after = await world.open();
    after.resume(before.token, before.sessionId, before.seq);
    await after.until('a refusal', () => after.frames.find(({ text }) => text === INVALID_SESSION));
    after.identify(before.token);
    expect(await after.event('READY')).toMatchObject({ s: 1 });
    expect(after.sessionId).not.toBe(before.sessionId);
    await world.fence(after);
  });

  it('O5, O8 takes no lease: neither the lead of the background jobs nor a number for ids', () => {
    // Every lease begins with SET … NX, and it has no other use for SET.
    expect(world.redis.count('SET')).toBe(0);
  });
});

describe('the API', () => {
  const world = useWorld();

  it('O4 can be stopped, killed and started without anybody noticing', async () => {
    const { O, A, B, C, X } = await createCast();
    await sql`UPDATE users SET chosen_status = 'dnd' WHERE id = ${A}`;
    await sql`UPDATE users SET chosen_status = 'invisible' WHERE id = ${B}`;
    const clients = [
      await world.connect(O),
      await world.connect(A),
      await world.connect(B),
      await world.connect(C, { active: 'away' }),
    ];
    const statuses = () => Promise.all([O, A, B, C].map(statusOf));
    expect(await statuses()).toEqual(['online', 'dnd', 'invisible', 'idle']);
    await world.fence(...clients);
    const before = clients.map((client) => client.events().length);

    const restart = async () => {
      // X reads online and isn't there. On Node an API sweeps such people up
      // when it starts, and the others must not go with them. Beside Rust it
      // leaves that to the gateway.
      await sql`UPDATE users SET status = 'online' WHERE id = ${X}`;
      const api = await world.startApi();
      if (TARGET === 'node') {
        await eventually('the end of its sweep', async () => (await statusOf(X)) === 'offline');
      }
      return api.process;
    };
    expect(await (await restart()).stop()).toBe(0);
    await (await restart()).kill();
    await restart();

    await world.fence(...clients);
    const since = clients.flatMap((client, i) => client.events().slice(before[i]));
    expect(since.map(({ t }) => t)).toEqual(clients.map(() => 'FENCE'));
    expect(await statuses()).toEqual(['online', 'dnd', 'invisible', 'idle']);
  });
});

describe('the database', () => {
  const world = useWorld();

  /** It is away for 2 s, and whoever wants to sign in finds out. */
  async function outage(token: string, meanwhile: () => Promise<void>): Promise<void> {
    const backAt = Date.now() + 2_000;
    await world.postgres.stop();
    await meanwhile();
    const client = await world.open();
    client.identify(token);
    expect(await client.end(15_000)).toEqual({ code: 4000, reason: 'internal error' });
    await eventually('the end of the outage', () => Date.now() >= backAt);
    await world.postgres.start();
  }

  it('O7 can go away and come back under those who are connected', async () => {
    const { A, B, X, G1, general } = await createCast();
    const { token } = await signIn(X);
    const clients = [await world.connect(A), await world.connect(B)];
    const ids: string[] = [];
    const talk = async () => {
      ids.push(world.bus.message(general, G1));
      await world.fence(...clients);
    };
    await outage(token, talk);
    await talk();
    for (const client of clients) {
      expect(client.events('MESSAGE_CREATE').map(({ d }) => d.id)).toEqual(ids);
    }
  });

  itFailsOnNode('O7 a channel hidden meanwhile is hidden when it is back', async () => {
    const { A, B, X, G1, general } = await createCast();
    const { token } = await signIn(X);
    const [a, b] = [await world.connect(A), await world.connect(B)];
    await outage(token, async () => {
      await setView(general, 'role', G1, 'deny');
      world.bus.viewabilityChanged(G1);
    });
    // It may wait 5 s before it asks again.
    await b.event('CHANNEL_DELETE', { id: general }, 8_000);
    const id = world.bus.message(general, G1);
    await world.fence(a, b);
    expect(b.events('MESSAGE_CREATE', { id })).toEqual([]);
  });
});
