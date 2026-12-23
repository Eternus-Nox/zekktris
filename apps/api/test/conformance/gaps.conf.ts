/**
 * What gets lost on the bus (rust/docs/gateway.md). Every process numbers its events and
 * says every 5 s which was the last, so a listener notices when one is missing, and
 * loads everybody again. gaps.slow.conf.ts has what takes longer to notice.
 */
import { describe, expect, it } from 'vitest';
import {
  addMember,
  type Client,
  createCast,
  createUser,
  type Envelope,
  eventually,
  INVALID_SESSION,
  Publisher,
  setView,
  signIn,
  sql,
  TARGET,
  to,
  useWorld,
} from './rig';

/** With a second READY the apps load everything again. */
const secondReady = (client: Client) =>
  client.until('a second READY', () => client.events('READY')[1]);

describe('the numbers of what it publishes itself', () => {
  const world = useWorld();

  it('12.3 A begin at 1, and every 5 s it says which was the last', async () => {
    for (let i = 0; i < 3; i++) await world.connect(await createUser());
    const isTick = ({ t }: Envelope) => t === '_zk.internal.tick';
    await eventually(
      'a tick after its first event',
      () => world.bus.sent().some((envelope) => isTick(envelope) && envelope.n! > 0),
      8_000,
    );
    let last = 0;
    for (const envelope of world.bus.sent()) {
      expect(envelope.n).toBe(isTick(envelope) ? last : ++last);
    }
  });
});

// Node ignores these.
describe.runIf(TARGET === 'rust')('the numbers of what others publish', () => {
  const world = useWorld();

  /** An event of another replica never arrives, and the next tick gives it away. */
  function loseSomething(): void {
    const other = new Publisher(world.bus);
    other.tick();
    other.lose();
    other.tick();
  }

  const ids = (list: Array<{ id: string }>) => list.map(({ id }) => id).sort();

  it('12.3 A in order: nothing happens', async () => {
    const { A } = await createCast();
    const a = await world.connect(A);
    const other = new Publisher(world.bus);
    other.tick();
    other.publish('SOMETHING', { id: 1 }, to.user(A));
    other.tick();
    other.tick();
    other.publish('SOMETHING', { id: 2 }, to.user(A));
    // An API from before the numbers.
    world.bus.publish('SOMETHING', { id: 3 }, to.user(A));
    await world.fence(a);
    expect(a.events('SOMETHING').map(({ d }) => d.id)).toEqual([1, 2, 3]);
    expect(a.events('READY')).toHaveLength(1);
  });

  it('12.3 A one of them twice: the second event is dropped', async () => {
    const { A } = await createCast();
    const a = await world.connect(A);
    new Publisher(world.bus).publish('SOMETHING', {}, to.user(A));
    world.redis.publish(world.redis.published.at(-1)!.message);
    await world.fence(a);
    expect(a.events('SOMETHING')).toHaveLength(1);
    expect(a.events('READY')).toHaveLength(1);
  });

  it.each(['event', 'tick'])(
    '12.3 A, B one missing before the next %s: everybody gets a new READY',
    async (next) => {
      const { A, X } = await createCast();
      const clients = [await world.connect(A), await world.connect(X)];
      const other = new Publisher(world.bus);
      other.publish('SOMETHING', { id: 1 }, to.user(A));
      other.lose();
      if (next === 'event') other.publish('SOMETHING', { id: 3 }, to.user(A));
      else other.tick();

      for (const client of clients) {
        const again = await secondReady(client);
        const first = client.events('READY')[0]!;
        expect(again.d.session_id).toBe(first.d.session_id);
        expect(ids(again.d.guilds)).toEqual(ids(first.d.guilds));
        expect(ids(again.d.private_channels)).toEqual(ids(first.d.private_channels));
        expect(again.d.features).toEqual(first.d.features);
      }
      await world.fence(...clients);
      const got = clients[0]!.events('SOMETHING').map(({ d }) => d.id);
      expect(got).toEqual(next === 'event' ? [1, 3] : [1]);
      for (const client of clients) expect(client.events('READY')).toHaveLength(2);
      // It's still the same session.
      clients[0]!.drop();
      await world.resume(clients[0]!);
    },
  );

  it('12.3 B one missing: from then on people see what they may see now', async () => {
    const { O, A, B, C, E, X, G1, G2, general, dmAE } = await createCast();
    const [o, a, b] = [await world.connect(O), await world.connect(A), await world.connect(B)];
    const [c, e, x] = [await world.connect(C), await world.connect(E), await world.connect(X)];
    // Nobody hears of these: a kick, a hidden channel, a new member, a closed DM.
    await sql`DELETE FROM guild_members WHERE guild_id = ${G1} AND user_id = ${B}`;
    await setView(general, 'member', C, 'deny');
    await addMember(G1, X);
    await sql`DELETE FROM dm_recipients WHERE channel_id = ${dmAE} AND user_id = ${E}`;
    loseSomething();

    const people = { o, a, b, c, e, x };
    for (const client of Object.values(people)) await secondReady(client);
    expect(ids((await secondReady(b)).d.guilds)).toEqual([String(G2)]);
    expect(ids((await secondReady(x)).d.guilds)).toEqual([String(G1)]);

    const inGuild = world.bus.message(general, G1);
    const inDm = world.bus.message(dmAE, null);
    await world.fence(...Object.values(people));
    const receivers = (id: string) =>
      Object.entries(people)
        .filter(([, client]) => client.events('MESSAGE_CREATE', { id }).length > 0)
        .map(([name]) => name);
    expect(receivers(inGuild)).toEqual(['o', 'a', 'x']);
    expect(receivers(inDm)).toEqual(['a']);
  });

  it('12.3 B one missing: whoever was thrown out has to go', async () => {
    const { A, B, C, D } = await createCast();
    const signedOut = await signIn(B);
    const [banned, deleted] = [await world.connect(A), await world.connect(C)];
    const oldTab = await world.connect(B, { token: signedOut.token });
    const others = [await world.connect(B), await world.connect(D)];
    await sql`UPDATE users SET banned_at = now() WHERE id = ${A}`;
    await sql`UPDATE users SET deleted_at = now() WHERE id = ${C}`;
    await sql`UPDATE sessions SET revoked_at = now() WHERE id = ${signedOut.sessionId}`;
    loseSomething();
    for (const client of [banned, deleted, oldTab]) {
      expect(await client.end()).toMatchObject({ code: 4004 });
    }
    for (const client of others) await secondReady(client);
    await world.fence(...others);
  });

  it('12.3 B one missing: nobody can RESUME across the gap', async () => {
    const { A, B } = await createCast();
    const [a, b] = [await world.connect(A), await world.connect(B)];
    a.drop();
    loseSomething();
    await secondReady(b);
    const back = await world.open();
    back.resume(a.token, a.sessionId, a.seq);
    await back.until('a refusal', () => back.frames.find(({ text }) => text === INVALID_SESSION));
    back.identify(a.token);
    await back.event('READY');
  });

  it('12.3 B one missing: those who are just signing in are no exception', async () => {
    const { A, B, G1, general } = await createCast();
    const a = await world.connect(A);
    const { token } = await signIn(B);
    const b = await world.open();
    const gate = await world.gate('voice_states');
    b.identify(token);
    await gate.reached();
    await sql`DELETE FROM guild_members WHERE guild_id = ${G1} AND user_id = ${B}`;
    loseSomething();
    await world.fence(a);
    await gate.open();
    await b.event('READY');
    const id = world.bus.message(general, G1);
    await world.fence(a, b);
    expect(a.events('MESSAGE_CREATE', { id })).toHaveLength(1);
    expect(b.events('MESSAGE_CREATE', { id })).toEqual([]);
  });
});

// The rig's own events have no numbers. After one of them any cut is a reason to load
// everybody again, so the first scenario does without.
describe.runIf(TARGET === 'rust')('after the line was cut', () => {
  const world = useWorld();

  it('12.3 A, B an event that was lost is missed, and everybody loaded again', async () => {
    const { A, B } = await createCast();
    const [a, b] = [await world.connect(A), await world.connect(B)];
    const other = new Publisher(world.bus);
    other.publish('SOMETHING', {}, to.user(A));
    await a.event('SOMETHING');
    await world.redis.stop();
    await sql`UPDATE users SET banned_at = now() WHERE id = ${B}`;
    other.publish('_zk.internal.force_disconnect', { userId: B }, to.user(B));
    await world.redis.start();
    await eventually('a subscriber', () => world.redis.subscribers() > 0);
    other.tick();
    await secondReady(a);
    expect(await b.end()).toMatchObject({ code: 4004 });
  });

  it('12.3 A so they are when an API sends no numbers, as it may have lost some', async () => {
    const { A } = await createCast();
    const a = await world.connect(A);
    await world.fence(a);
    world.redis.cut();
    await secondReady(a);
  });
});
