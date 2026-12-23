/** G: an app comes back to its session with RESUME. */
import { describe, expect, it } from 'vitest';
import {
  ACK,
  addRelationship,
  type BaseClient,
  claims,
  type Client,
  createCast,
  createUser,
  eventually,
  type Frame,
  HELLO,
  INVALID_SESSION,
  type RawClient,
  setView,
  type SignIn,
  signIn,
  signToken,
  sql,
  to,
  useWorld,
} from './rig';

const texts = (frames: Frame[]) => frames.map((frame) => frame.text);
const ids = (frames: Frame[]) => frames.map((frame) => frame.d.id);

/** What came before RESUMED, without the status dots: nobody has to keep those
 *  for a replay, and a gateway may tell the present ones there instead. */
function replayed(client: BaseClient): Frame[] {
  const events = client.events();
  const end = events.findIndex((event) => event.t === 'RESUMED');
  return events.slice(0, end).filter((event) => event.t !== 'PRESENCE_UPDATE');
}

/** A RESUME that can't be served leaves the socket open, and the app signs in
 *  on it at once. */
async function expectNewStart(client: Client, previous: Client): Promise<void> {
  await client.until('an answer', () => client.frames[1]);
  expect(texts(client.frames)).toEqual([HELLO, INVALID_SESSION]);
  client.identify(previous.token);
  const { d } = await client.event('READY');
  expect(d.session_id).not.toBe(previous.sessionId);
}

describe('RESUME', () => {
  const world = useWorld();

  /** A and B of one server, online. A fence for B shows that all A misses is in
   *  its place, and isn't part of it. */
  async function twoOnline() {
    const cast = await createCast();
    const [a, b] = [await world.connect(cast.A), await world.connect(cast.B)];
    await world.fence(a, b);
    return { ...cast, a, b };
  }

  const publish = (userId: bigint, id: string) =>
    world.bus.publish('SOMETHING', { id }, to.user(userId));

  describe('G1 brings what was missed', () => {
    it('byte for byte with its old numbers, and goes on', async () => {
      const { A, G1, general, dmAE, a, b } = await twoOnline();
      const text = 'half an emoji \ud83d, a whole one 🐾, "\\" \u007f\n';
      const audiences = [to.channel(general, G1), to.channel(dmAE, null), to.user(A)];
      const publishToAll = (name: string) =>
        audiences.map((audience, i) => {
          const d = { id: `${name} ${i}`, text };
          world.bus.publish('SOMETHING', d, audience);
          return d;
        });

      // The app doesn't claim to have these: they were still on their way.
      const [, , last] = publishToAll('sent');
      await a.event('SOMETHING', { id: last!.id });
      const sent = texts(a.events().slice(-3));
      a.drop();
      const missed = [...publishToAll('missed'), ...publishToAll('missed too')];
      await world.fence(b);

      const back = await world.resume(a, { seq: a.seq - 3 });
      const numbered = missed.map(
        (d, i) => `{"op":0,"t":"SOMETHING","d":${JSON.stringify(d)},"s":${a.seq + 1 + i}}`,
      );
      expect(texts(replayed(back))).toEqual([...sent, ...numbered]);
      const resumed = await back.event('RESUMED');
      expect(resumed.text).toBe(
        `{"op":0,"t":"RESUMED","d":{"session_id":"${a.sessionId}"},"s":${resumed.s}}`,
      );

      const live = publishToAll('live').map((d) => d.id);
      await world.fence(back);
      expect(ids(back.events('SOMETHING')).slice(-3)).toEqual(live);
    });

    it('once more, if the app got nothing of it the first time', async () => {
      const { A, a, b } = await twoOnline();
      a.drop();
      for (const id of ['1', '2', '3']) publish(A, id);
      await world.fence(b);
      const cutOff = await world.resume(a);
      cutOff.drop();
      expect(ids(replayed(await world.resume(a)))).toEqual(['1', '2', '3']);
    });
  });

  it('G2 brings nothing if nothing was missed', async () => {
    const { a } = await twoOnline();
    a.drop();
    expect(replayed(await world.resume(a))).toEqual([]);
  });

  it('G3 is refused with a number the gateway has not reached', async () => {
    const { a } = await twoOnline();
    a.drop();
    const client = await world.open();
    client.resume(a.token, a.sessionId, a.seq + 1);
    await expectNewStart(client, a);
  });

  it('G4 is refused for a session nobody has', async () => {
    const { a } = await twoOnline();
    a.drop();
    const client = await world.open();
    client.resume(a.token, 'x'.repeat(a.sessionId.length), a.seq);
    await expectNewStart(client, a);
  });

  it("G6 is refused for somebody else's session, which stays as it was", async () => {
    const { A, a, b } = await twoOnline();
    const steal = async () => {
      const thief = await world.open();
      thief.resume(b.token, a.sessionId, a.seq - 1);
      await thief.until('an answer', () => thief.frames[1]);
      return thief;
    };

    const whileOnline = await steal();
    publish(A, 'live');
    await a.event('SOMETHING', { id: 'live' });
    a.drop();
    publish(A, 'missed');
    await world.fence(b);
    const whileAway = await steal();
    expect(ids(replayed(await world.resume(a)))).toEqual(['missed']);

    for (const thief of [whileOnline, whileAway]) {
      thief.heartbeat();
      await thief.until('an ack', () => thief.frames.some((frame) => frame.text === ACK));
      expect(texts(thief.frames)).toEqual([HELLO, INVALID_SESSION, ACK]);
    }
  });

  describe('keeps enough', () => {
    const ALL = 'all of it';
    /** A gateway may keep more than it has to, or send the app back to IDENTIFY.
     *  What it must never do is leave a hole. */
    const ALL_OR_REFUSED = 'all of it or a refusal';

    it.each([
      ['G7', 1_024, 100, ALL],
      ['G7', 1_025, 100, ALL_OR_REFUSED],
      ['G8', 262, 1_000, ALL],
      ['G8', 300, 1_000, ALL_OR_REFUSED],
      ['G8', 1, 300_000, ALL_OR_REFUSED],
    ])('%s %i times %i characters: %s', async (_id, count, length, expected) => {
      const { A, a, b } = await twoOnline();
      a.drop();
      const frame = (d: object) => JSON.stringify({ op: 0, t: 'SOMETHING', d, s: 999 });
      for (let i = 0; i < count; i++) {
        const id = String(i);
        const pad = 'x'.repeat(length - frame({ id, pad: '' }).length);
        world.bus.publish('SOMETHING', { id, pad }, to.user(A));
      }
      await world.fence(b);

      const back = await world.open();
      back.resume(a.token, a.sessionId, a.seq);
      const refused = () => back.frames[1]?.text === INVALID_SESSION;
      await back.until('an answer', () => refused() || back.events('RESUMED').length > 0);
      if (expected === ALL_OR_REFUSED && refused()) return;
      expect(replayed(back).map(({ s, d }) => [s, d.id])).toEqual(
        Array.from({ length: count }, (_, i) => [a.seq + 1 + i, String(i)]),
      );
    });
  });

  it('G9 costs nothing and ends nothing if it makes no sense', async () => {
    const { a } = await twoOnline();
    a.drop();
    const { token, sessionId: session_id, seq } = a;
    const broken = [
      undefined,
      null,
      'RESUME',
      [],
      {},
      { session_id, seq },
      { token: '', session_id, seq },
      { token: 5, session_id, seq },
      { token, seq },
      { token, session_id: 5, seq },
      { token, session_id },
      { token, session_id, seq: null },
      { token, session_id, seq: String(seq) },
    ];
    // More than the attempts a person has in a minute.
    const tooMany = Array.from({ length: 60 }, () => ({ token, session_id }));
    const client = await world.open();
    for (const d of [...broken, ...tooMany]) {
      const answers = client.frames.length;
      client.send({ op: 4, d });
      const answer = await client.until('an answer', () => client.frames[answers]);
      expect(answer.text).toBe(INVALID_SESSION);
    }
    client.resume(token, session_id, seq);
    await client.event('RESUMED');
  });

  describe('G11 leaves the old socket alone if it is refused', () => {
    it.each([
      ['a number the gateway has not reached', (a: Client) => a.seq + 1],
      ['a megabyte was missed', () => 1],
    ])('%s', async (_name, claim) => {
      const { A, a } = await twoOnline();
      const pad = 'x'.repeat(1_000);
      for (let i = 0; i < 1_100; i++) world.bus.publish('SOMETHING', { pad }, to.user(A));
      await world.fence(a);
      const client = await world.open();
      client.resume(a.token, a.sessionId, claim(a));
      await expectNewStart(client, a);
      await world.fence(a, client);
    });
  });

  describe('G12 is refused for good', () => {
    /** The end of the socket, and no answer to the IDENTIFY every app sends when
     *  it sees INVALID_SESSION: a second one would stop the web app until the page
     *  is loaded again. */
    async function expectRefusal(previous: Client, token: string, reason: string): Promise<void> {
      const client = await world.openRaw();
      client.resume(token, previous.sessionId, previous.seq);
      await client.until('INVALID_SESSION', () => client.frames[1]);
      client.identify(previous.token);
      client.sendClose(1000);
      await client.end();
      expect(texts(client.frames)).toEqual([HELLO, INVALID_SESSION]);
      expect(client.closed).toEqual({ code: 4004, reason });
      expect(client.wire).toHaveLength(3);
    }

    it.each([
      [
        'a ban',
        'account unavailable',
        (user: bigint) => sql`UPDATE users SET banned_at = now() WHERE id = ${user}`,
      ],
      [
        'the end of the account',
        'account unavailable',
        (user: bigint) => sql`UPDATE users SET deleted_at = now() WHERE id = ${user}`,
      ],
      [
        'a sign-out everywhere',
        'session revoked',
        (user: bigint) => sql`UPDATE sessions SET revoked_at = now() WHERE user_id = ${user}`,
      ],
    ])('after %s', async (_name, reason, change) => {
      const user = await createUser();
      const before = await world.connect(user);
      before.drop();
      await change(user);
      await expectRefusal(before, before.token, reason);
    });

    it('with a token that has run out, but not with the next one', async () => {
      const user = await createUser();
      const { token, sessionId } = await signIn(user);
      const before = await world.connect(user, { token });
      before.drop();
      const exp = Math.floor(Date.now() / 1000) - 5;
      await expectRefusal(before, signToken(claims(user, sessionId, { exp })), 'invalid token');
      await world.resume(before, { token: signToken(claims(user, sessionId)) });
    });

    it('but not after a ban that is over', async () => {
      const user = await createUser();
      const before = await world.connect(user);
      before.drop();
      await sql`
        UPDATE users SET banned_at = now() - interval '1 hour', banned_until = now() - interval '1 min'
         WHERE id = ${user}`;
      await world.resume(before);
    });
  });

  it('G13 works with another sign-in, and the socket is part of that one then', async () => {
    const user = await createUser();
    const [first, second] = [await signIn(user), await signIn(user)];
    const before = await world.connect(user, { token: first.token });
    before.drop();
    const back = await world.resume(before, { token: second.token });
    world.bus.sessionDisconnect(user, first.sessionId);
    await world.fence(back);
    world.bus.sessionDisconnect(user, second.sessionId);
    expect(await back.end()).toEqual({ code: 1000, reason: 'page hide beacon' });
  });

  describe('G14 brings what they could see at the time, and no more', () => {
    /** B on two devices, one of them without its connection. The other one tells
     *  when a change has reached both. */
    async function oneAway() {
      const cast = await createCast();
      const [away, other] = [await world.connect(cast.B), await world.connect(cast.B)];
      await world.fence(away, other);
      away.drop();
      return { ...cast, away, other };
    }

    const named = (frames: Frame[]) =>
      frames.filter((frame) => frame.t !== 'FENCE').map((frame) => `${frame.t} ${frame.d.id}`);

    it('of a channel that was hidden', async () => {
      const { G1, general, away, other } = await oneAway();
      const seen = world.bus.message(general, G1);
      await setView(general, 'role', G1, 'deny');
      world.bus.viewabilityChanged(G1);
      await other.event('CHANNEL_DELETE', { id: general });
      world.bus.message(general, G1);
      await world.fence(other);

      const back = await world.resume(away);
      const expected = [`MESSAGE_CREATE ${seen}`, `CHANNEL_DELETE ${general}`];
      expect(named(replayed(back))).toEqual(expected);
      world.bus.message(general, G1);
      await world.fence(back);
      expect(back.events('MESSAGE_CREATE')).toHaveLength(1);
    });

    it('of a server they were taken out of', async () => {
      const { B, G1, general, away, other } = await oneAway();
      const seen = world.bus.message(general, G1);
      await sql`DELETE FROM guild_members WHERE guild_id = ${G1} AND user_id = ${B}`;
      world.bus.membership({ op: 'guild_remove', userId: B, guildId: G1 });
      world.bus.message(general, G1);
      await world.fence(other);

      const back = await world.resume(away);
      expect(named(replayed(back))).toEqual([`MESSAGE_CREATE ${seen}`]);
      world.bus.publish('SOMETHING', {}, to.guild(G1));
      await world.fence(back);
      expect(back.events('SOMETHING')).toEqual([]);
    });
  });

  it('G15 works time after time, whatever ended the socket', async () => {
    const { A, G1, general, b } = await twoOnline();
    const theirs: SignIn = await signIn(A);
    const flood = (socket: RawClient) => {
      for (let i = 0; i < 200; i++) socket.heartbeat();
    };
    /** What happens, and the code the socket ends with: null if nobody hears it. */
    const ENDINGS: Array<[string, (socket: RawClient) => void, number | null]> = [
      ['the line is cut', (socket) => socket.drop(), null],
      ['the page goes away', (socket) => socket.sendClose(1000), 1000],
      ['the page is shown again', (socket) => socket.sendClose(4000, 'force reconnect'), 4000],
      ['iOS puts the app to sleep', (socket) => socket.sendClose(1001), 1001],
      ['iOS gives up on a dead line', (socket) => socket.sendClose(1006), 1002],
      ['a frame makes no sense', (socket) => socket.send('?'), 4000],
      ['IDENTIFY comes twice', (socket) => socket.identify(theirs.token), 4005],
      ['a message is too long', (socket) => socket.send('x'.repeat(65_537)), 1009],
      ['too much comes at once', flood, 4008],
      ['the tab was closed', () => world.bus.sessionDisconnect(A, theirs.sessionId), 1000],
      ['they were signed out', () => world.bus.forceDisconnect(A), 4004],
      ['only the app knows the line is dead', (socket) => socket.stopReading(), null],
    ];

    const sockets = [await world.connectRaw(A, theirs)];
    const published: string[] = [];
    const publishMessage = () => published.push(world.bus.message(general, G1));
    for (const [why, end, code] of ENDINGS) {
      const socket = sockets.at(-1)!;
      publishMessage();
      end(socket);
      if (code !== null) {
        const closed = await socket.until(`the close when ${why}`, () => socket.closed);
        expect(closed.code, why).toBe(code);
      }
      publishMessage();
      await world.fence(b);
      const next = await world.openRaw();
      next.resume(theirs.token, socket.sessionId, socket.seq);
      await next.event('RESUMED');
      sockets.push(next);
    }
    const last = publishMessage();
    await sockets.at(-1)!.event('MESSAGE_CREATE', { id: published[last - 1] });

    const events = sockets.flatMap((socket) => socket.events());
    expect(ids(events.filter((event) => event.t === 'MESSAGE_CREATE'))).toEqual(published);
    const numbers = events.map((event) => event.s!);
    expect(numbers).toEqual([...new Set(numbers)].sort((x, y) => x - y));
  });

  it('G16 is refused where a session has begun, and so is IDENTIFY', async () => {
    const taken = { code: 4005, reason: 'already authenticated' };
    const { a } = await twoOnline();
    a.resume(a.token, a.sessionId, a.seq);
    expect(await a.end()).toEqual(taken);
    const second = await world.resume(a);
    second.resume(second.token, second.sessionId, second.seq);
    expect(await second.end()).toEqual(taken);
    const third = await world.resume(second);
    third.identify(third.token);
    expect(await third.end()).toEqual(taken);
  });
});

describe('RESUME, with short waits', () => {
  const world = useWorld({
    seams: { closeGraceMs: 100, resumeWindowMs: 200, voiceGraceMs: 2_000 },
  });
  const ENOUGH_MS = 10_000;

  it('G5 is refused once the session is over', async () => {
    const user = await createUser();
    const before = await world.connect(user);
    before.drop();
    // This takes longer than the session waits, and both began with the drop.
    const isOffline = async () =>
      (await sql`SELECT 1 FROM users WHERE id = ${user} AND status = 'offline'`).length;
    await eventually('the status offline', isOffline, ENOUGH_MS);
    const client = await world.open();
    client.resume(before.token, before.sessionId, before.seq);
    await expectNewStart(client, before);
  });

  it('G10 takes over from a socket that still looks alive, and nobody notices', async () => {
    const [user, other, friend] = [await createUser(), await createUser(), await createUser()];
    for (const each of [user, other]) {
      await addRelationship(each, friend, 'friend');
      await addRelationship(friend, each, 'friend');
    }
    const watcher = await world.connect(friend);
    const [old, leaving] = [await world.connect(user), await world.connect(other)];

    const back = await world.resume(old);
    expect(await old.end()).toEqual({ code: 4000, reason: 'resumed on a new connection' });
    world.bus.publish('SOMETHING', { id: 'next' }, to.user(user));
    await world.fence(back);
    expect(ids(back.events('SOMETHING'))).toEqual(['next']);

    // Somebody who really leaves. When the watcher hears of it, every wait that
    // the end of the old socket could have begun is over.
    leaving.drop();
    await watcher.event('PRESENCE_UPDATE', { user_id: other, status: 'offline' }, ENOUGH_MS);
    const told = watcher.events('PRESENCE_UPDATE', { user_id: user }).map(({ d }) => d.status);
    expect([...new Set(told)]).toEqual(['online']);
  });
});

describe.runIf(process.env.ZK_CONFORM_SLOW).concurrent('RESUME, with the real wait', () => {
  const world = useWorld({ sideBySide: true });
  const seconds = (s: number) => new Promise((resolve) => setTimeout(resolve, s * 1_000));

  it('G5 works for a minute', async () => {
    const [user, other] = [await createUser(), await createUser()];
    const [inTime, tooLate] = [await world.connect(user), await world.connect(other)];
    inTime.drop();
    tooLate.drop();
    await seconds(55);
    await world.resume(inTime);
    await seconds(10);
    const client = await world.open();
    client.resume(tooLate.token, tooLate.sessionId, tooLate.seq);
    await expectNewStart(client, tooLate);
  }, 90_000);
});
