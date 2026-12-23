/** What gets lost on the bus (rust/docs/gateway.md), and takes 15 s or a minute to notice. */
import { describe, expect, it } from 'vitest';
import {
  type Client,
  createCast,
  eventually,
  Publisher,
  signIn,
  sql,
  TARGET,
  to,
  useWorld,
  type World,
} from './rig';

/** Lets 15 s pass. Its own ticks, one every 5 s, are the clock, and the others
 *  tick along with it. */
async function fifteenSeconds(world: World, ...others: Publisher[]): Promise<void> {
  const ticks = () => world.bus.sent('_zk.internal.tick').length;
  for (let i = 0; i < 4; i++) {
    const before = ticks();
    await eventually('its next tick', () => ticks() > before, 7_000);
    for (const other of others) other.tick();
  }
}

const secondReady = (client: Client, ms?: number) =>
  client.until('a second READY', () => client.events('READY')[1], ms);

// Node ignores the numbers of others, and looks at a sign-in only once.
describe.runIf(TARGET === 'rust')('a gateway that has been up for a while', () => {
  const world = useWorld();

  it('12.3 A expects those it has never heard to begin at the beginning', async () => {
    const { A } = await createCast();
    const a = await world.connect(A);
    await fifteenSeconds(world);
    new Publisher(world.bus).tick();
    new Publisher(world.bus).publish('SOMETHING', {}, to.user(A));
    await world.fence(a);
    expect(a.events('SOMETHING')).toHaveLength(1);
    expect(a.events('READY')).toHaveLength(1);

    const other = new Publisher(world.bus);
    other.lose();
    other.tick();
    await secondReady(a);
  }, 60_000);

  it('12.3 C sees within a minute who was thrown out without its hearing of it', async () => {
    const { A, B, C, D, E } = await createCast();
    const [signedOut, runOut] = [await signIn(A), await signIn(E)];
    const thrownOut = [
      await world.connect(A, { token: signedOut.token }),
      await world.connect(B),
      await world.connect(C),
    ];
    const others = [
      await world.connect(A),
      await world.connect(D),
      await world.connect(E, { token: runOut.token }),
    ];
    await sql`UPDATE sessions SET revoked_at = now() WHERE id = ${signedOut.sessionId}`;
    await sql`UPDATE users SET banned_at = now() WHERE id = ${B}`;
    await sql`UPDATE users SET deleted_at = now() WHERE id = ${C}`;
    // Neither of these is a reason: a ban that is over, a sign-in that has run out.
    await sql`UPDATE users SET banned_at = now(), banned_until = now() WHERE id = ${D}`;
    await sql`UPDATE sessions SET expires_at = now() WHERE id = ${runOut.sessionId}`;
    for (const client of thrownOut) {
      expect(await client.end(65_000)).toMatchObject({ code: 4004 });
    }
    await world.fence(...others);
  }, 90_000);
});

// The rig's own events have no numbers. One of them before a cut is a reason to
// load everybody again after it, so there are none here.
describe.runIf(TARGET === 'rust')('a gateway whose line was cut', () => {
  const world = useWorld();

  async function cut(meanwhile: () => void): Promise<void> {
    await world.redis.stop();
    meanwhile();
    await world.redis.start();
    await eventually('a subscriber', () => world.redis.subscribers() > 0);
  }

  it('12.3 A does nothing if nobody said anything meanwhile', async () => {
    const { A } = await createCast();
    const a = await world.connect(A);
    await fifteenSeconds(world);
    const other = new Publisher(world.bus);
    other.publish('SOMETHING', { id: 1 }, to.user(A));
    await a.event('SOMETHING', { id: 1 });
    await cut(() => {
      other.tick();
      other.tick();
    });
    await fifteenSeconds(world, other);
    other.publish('SOMETHING', { id: 2 }, to.user(A));
    await a.event('SOMETHING', { id: 2 });
    expect(a.events('READY')).toHaveLength(1);
  }, 90_000);

  it('12.3 A waits 15 s to hear from everybody it knew, then thinks the worst', async () => {
    const { A } = await createCast();
    const a = await world.connect(A);
    await fifteenSeconds(world);
    const [other, silent] = [new Publisher(world.bus), new Publisher(world.bus)];
    other.tick();
    silent.publish('SOMETHING', {}, to.user(A));
    await a.event('SOMETHING');
    await cut(() => silent.lose());
    const backAt = Date.now();
    other.tick();
    const { at } = await secondReady(a, 20_000);
    expect(at - backAt).toBeGreaterThan(14_000);
  }, 90_000);
});
