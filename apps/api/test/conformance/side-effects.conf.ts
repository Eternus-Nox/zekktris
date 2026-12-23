/** K and L: what else happens when somebody loses the connection or comes. */
import { describe, expect, it } from 'vitest';
import {
  addChannel,
  type Cast,
  type Client,
  createCast,
  createDmChannel,
  createMessage,
  createUser,
  db,
  eventually,
  itFailsOnNode,
  joinVoice,
  nextSnowflake,
  schema,
  sql,
  startWorld,
  TARGET,
  to,
  useWorld,
} from './rig';

const VOICE_GRACE_MS = 500;
const seams = { closeGraceMs: 50, voiceGraceMs: VOICE_GRACE_MS };

/** Who has left while in a call or on a stage, and when (Unix ms). Rust keeps
 *  this list, and the API ends their calls: src/services/gatewayJobs.ts. */
const GONE = 'zekktris:gateway:gone';

const isInVoice = async (userId: bigint) =>
  (await sql`SELECT 1 FROM voice_states WHERE user_id = ${userId}`).length > 0;

const goOnStage = (userId: bigint, channelId: bigint, isSpeaker: boolean) =>
  sql`INSERT INTO stage_participants (channel_id, user_id, is_speaker)
      VALUES (${channelId}, ${userId}, ${isSpeaker})`;

/** `caller` rang 90 s ago, and `sinceAnswered` seconds ago somebody picked up. */
const startCall = (dm: bigint, caller: bigint, sinceAnswered: number | null) =>
  sql`UPDATE channels
         SET dm_active_call_initiator_id = ${caller},
             dm_active_call_started_at = now() - interval '90 seconds',
             dm_active_call_answered_at = now() - make_interval(secs => ${sinceAnswered})
       WHERE id = ${dm}`;

const callRecords = (dm: bigint) =>
  sql`SELECT metadata FROM messages WHERE channel_id = ${dm} AND type = 'system_call'`;

/** What the apps get when somebody isn't in voice any more. */
const notInVoice = (userId: bigint, guildId: bigint | null) => ({
  userId: String(userId),
  channelId: null,
  guildId: guildId && String(guildId),
  sessionId: null,
  selfMute: false,
  selfDeaf: false,
});

describe('somebody in a call loses the connection for a moment', () => {
  // Enough to be back in time, on a busy machine too.
  const world = useWorld({ seams: { closeGraceMs: 50, voiceGraceMs: 2_000 } });

  /** Resolves when it's over for somebody who doesn't come back. */
  const timeIsUp = (userId: bigint, watcher: Client) =>
    TARGET === 'node'
      ? watcher.event('PRESENCE_UPDATE', { user_id: userId, status: 'offline' }, 10_000)
      : eventually('an entry in the list', () => world.redis.hash(GONE)[String(userId)], 10_000);

  it('K1 and stays in it when they are back in time', async () => {
    const { O, A, B, C, G1, voice } = await createCast();
    for (const person of [A, B, C]) await joinVoice(person, voice, G1);
    const o = await world.connect(O);
    const [a, b, c] = [await world.connect(A), await world.connect(B), await world.connect(C)];
    for (const client of [a, c, b]) client.drop();
    await world.resume(a);
    await world.connect(C);
    await timeIsUp(B, o); // B was the last to leave
    await world.fence(o);
    for (const person of [A, C]) {
      expect(await isInVoice(person)).toBe(true);
      expect(world.redis.hash(GONE)).not.toHaveProperty(String(person));
      expect(o.events('VOICE_STATE_UPDATE', { userId: person })).toEqual([]);
      expect(o.events('PRESENCE_UPDATE', { user_id: person, status: 'offline' })).toEqual([]);
    }
  });

  itFailsOnNode('K1 or when they are connected to another gateway by then', async () => {
    const { O, A, B, G1, voice } = await createCast();
    for (const person of [A, B]) await joinVoice(person, voice, G1);
    const o = await world.connect(O);
    const [a, b] = [await world.connect(A), await world.connect(B)];
    const entry = JSON.stringify({ l: 1, a: 1, r: 1, t: Date.now() });
    world.redis.call('HSET', `zekktris:presence:u:${A}`, 'another gateway', entry);
    a.drop();
    b.drop();
    await timeIsUp(B, o);
    expect(await isInVoice(A)).toBe(true);
    expect(world.redis.hash(GONE)).not.toHaveProperty(String(A));
  });
});

describe.runIf(TARGET === 'node')('somebody in a call is gone: Node ends it', () => {
  const world = useWorld({ seams });

  it.each(['gone', 'silent'] as const)('K2 (LiveKit: %s)', async (participant) => {
    world.livekit.participant = participant;
    const { O, A, B, G1, staff } = await createCast();
    const vault = await addChannel(G1, 'guild_voice', { parentId: staff });
    await joinVoice(A, vault, G1);
    const [o, b] = [await world.connect(O), await world.connect(B)];
    (await world.connect(A)).drop();

    // It gives LiveKit 3 s to answer.
    const left = await o.event('VOICE_STATE_UPDATE', { userId: A }, 10_000);
    expect(left.d).toEqual(notInVoice(A, G1));
    expect(await isInVoice(A)).toBe(false);
    const offline = await o.event('PRESENCE_UPDATE', { user_id: A, status: 'offline' });
    expect(offline.s).toBeGreaterThan(left.s!);

    // B can't see that channel, and hears only that A is offline.
    await b.event('PRESENCE_UPDATE', { user_id: A, status: 'offline' });
    await world.fence(o, b);
    expect(o.events('VOICE_STATE_UPDATE')).toHaveLength(1);
    expect(b.events('VOICE_STATE_UPDATE')).toEqual([]);
  });

  it('K2 (LiveKit: not set up)', async () => {
    const without = await startWorld({ seams, env: { LIVEKIT_API_KEY: '' } });
    const { O, A, G1, voice } = await createCast();
    await joinVoice(A, voice, G1);
    const o = await without.connect(O);
    (await without.connect(A)).drop();
    await o.event('VOICE_STATE_UPDATE', { userId: A, channelId: null });
    expect(without.livekit.requests).toEqual([]);
  });

  it('K3 though LiveKit sees them, at the 41st question', async () => {
    const hasty = await startWorld({ seams: { closeGraceMs: 10, voiceGraceMs: 40 } });
    hasty.livekit.participant = 'there';
    const { O, A, G1, voice } = await createCast();
    await joinVoice(A, voice, G1);
    const o = await hasty.connect(O);
    (await hasty.connect(A)).drop();

    const left = await o.event('VOICE_STATE_UPDATE', { userId: A }, 15_000);
    const about = { room: `g${G1}-c${voice}`, identity: String(A) };
    expect(hasty.livekit.requests).toEqual([
      ...Array(41).fill({ method: 'GetParticipant', ...about }),
      { method: 'RemoveParticipant', ...about },
    ]);
    // Until then they read as online.
    const offline = await o.event('PRESENCE_UPDATE', { user_id: A, status: 'offline' });
    expect(offline.s).toBeGreaterThan(left.s!);
  });

  it('K4 with a record in the DM if it was a 1:1 call', async () => {
    const { A, E, dmAE } = await createCast();
    // A has called and hung up by now, E is still there. A message of E's that
    // disappears once it is read still waits for A.
    await startCall(dmAE, A, 63);
    await joinVoice(E, dmAE, null);
    const read = await createMessage(dmAE, { authorId: E });
    await createMessage(dmAE, { authorId: E, expireAfterSeconds: 60 });
    await sql`INSERT INTO read_states (user_id, channel_id, last_message_id)
              VALUES (${A}, ${dmAE}, ${read})`;
    const [a, e] = [await world.connect(A), await world.connect(E)];
    await world.fence(a);
    const before = a.frames.length;
    e.drop();

    await a.event('PRESENCE_UPDATE', { user_id: E, status: 'offline' });
    const [left, record, marker, offline, ...more] = a.frames.slice(before);
    expect(left).toMatchObject({ t: 'VOICE_STATE_UPDATE', d: notInVoice(E, null) });
    const metadata = { kind: 'call', missed: false, initiatorId: String(A) };
    expect(record).toMatchObject({
      t: 'MESSAGE_CREATE',
      d: {
        channelId: String(dmAE),
        type: 'system_call',
        content: '',
        author: { id: String(A) },
        metadata: { ...metadata, durationMs: expect.closeTo(65_000, -4) }, // 60 to 70 s
      },
    });
    // A's apps take the record, which is in A's name, for read. This tells them
    // how far A has really read.
    expect(marker).toMatchObject({
      t: 'CHANNEL_ACK',
      d: { channelId: String(dmAE), lastMessageId: String(read), mentionCount: 0 },
    });
    expect(offline).toMatchObject({ t: 'PRESENCE_UPDATE' });
    expect(more).toEqual([]);
    expect(await callRecords(dmAE)).toHaveLength(1);
  });

  it('K4 as missed if nobody had answered', async () => {
    const { A, E, dmAE } = await createCast();
    await startCall(dmAE, A, null);
    await joinVoice(A, dmAE, null);
    const e = await world.connect(E);
    (await world.connect(A)).drop();
    const { d } = await e.event('MESSAGE_CREATE', { type: 'system_call' });
    expect(d.metadata).toEqual({
      kind: 'call',
      missed: true,
      durationMs: 0,
      initiatorId: String(A),
    });
  });

  it('K4 with one record if both are gone', async () => {
    const { A, B, E, dmAE } = await createCast();
    await startCall(dmAE, A, 60);
    for (const person of [A, E]) await joinVoice(person, dmAE, null);
    const b = await world.connect(B); // sees both of them, in the group DM
    const [a, e] = [await world.connect(A), await world.connect(E)];
    a.drop();
    e.drop();
    await b.event('PRESENCE_UPDATE', { user_id: A, status: 'offline' });
    await b.event('PRESENCE_UPDATE', { user_id: E, status: 'offline' });
    expect(await callRecords(dmAE)).toHaveLength(1);
  });

  it('K5 and takes them off the stage', async () => {
    const { O, A, B, G1, stage } = await createCast();
    await goOnStage(A, stage, true);
    await goOnStage(B, stage, false);
    const o = await world.connect(O);
    (await world.connect(A)).drop();

    const { d } = await o.event('STAGE_PARTICIPANTS_UPDATE');
    const listener = { channelId: String(stage), userId: String(B) };
    expect(d).toEqual({
      guild_id: String(G1),
      channel_id: String(stage),
      participants: [
        { ...listener, isSpeaker: false, handRaised: false, joinedAt: expect.any(String) },
      ],
    });
    await o.event('PRESENCE_UPDATE', { user_id: A, status: 'offline' });
    await world.fence(o);
    expect(o.events('STAGE_PARTICIPANTS_UPDATE')).toHaveLength(1);
    expect(o.events('VOICE_STATE_UPDATE')).toEqual([]);
  });

  it('K6 once, though the API is running too', async () => {
    const { A, B, C, E, G1, voice, stage, dmAE } = await createCast();
    await joinVoice(B, voice, G1);
    await goOnStage(C, stage, true);
    await startCall(dmAE, A, 60);
    await joinVoice(E, dmAE, null);
    await world.startApi();
    const a = await world.connect(A);
    for (const person of [B, C, E]) (await world.connect(person)).drop();
    for (const person of [B, C, E]) {
      await a.event('PRESENCE_UPDATE', { user_id: person, status: 'offline' });
    }
    await world.fence(a);
    const left = a.events('VOICE_STATE_UPDATE').map(({ d }) => d.userId);
    expect(left.sort()).toEqual([String(B), String(E)].sort());
    expect(a.events('STAGE_PARTICIPANTS_UPDATE')).toHaveLength(1);
    expect(a.events('MESSAGE_CREATE')).toHaveLength(1);
  });
});

describe.runIf(TARGET === 'rust')('somebody in a call is gone: Rust lists them', () => {
  const world = useWorld({ seams });

  const listed = (userId: bigint) => world.redis.hash(GONE)[String(userId)];
  const beingListed = (userId: bigint) => eventually('an entry in the list', () => listed(userId));
  const beingTakenOff = (userId: bigint) => eventually('no such entry', () => !listed(userId));

  /** What the API does with those on the list. */
  async function takeOut(userId: bigint): Promise<void> {
    await sql`DELETE FROM voice_states WHERE user_id = ${userId}`;
    await sql`DELETE FROM stage_participants WHERE user_id = ${userId}`;
  }

  const PLACES: Record<string, (cast: Cast) => Promise<unknown>> = {
    'K2 from a voice channel': ({ A, G1, voice }) => joinVoice(A, voice, G1),
    'K4 from a 1:1 call': ({ A, dmAE }) => joinVoice(A, dmAE, null),
    'K5 from a stage': ({ A, stage }) => goOnStage(A, stage, true),
  };

  it.each(Object.keys(PLACES))('%s, and they read as online until it is over', async (place) => {
    const cast = await createCast();
    const { A, B, E } = cast;
    await PLACES[place]!(cast);
    const e = await world.connect(E);
    const [a, b] = [await world.connect(A), await world.connect(B)];
    const leftAt = Date.now();
    a.drop();
    b.drop();

    const since = Number(await beingListed(A));
    expect(since).toBeGreaterThanOrEqual(leftAt);
    expect(since).toBeLessThanOrEqual(Date.now() - VOICE_GRACE_MS);
    // Not connected any more, says this to the API, and since when.
    const [entry] = Object.values(world.redis.hash(`zekktris:presence:u:${A}`));
    expect(JSON.parse(entry!)).toMatchObject({ l: 1, a: 0, h: 1, ha: 1, c: since });
    // B wasn't in a call, and is simply offline.
    await e.event('PRESENCE_UPDATE', { user_id: B, status: 'offline' });
    expect(listed(B)).toBeUndefined();
    expect(e.events('PRESENCE_UPDATE', { user_id: A, status: 'offline' })).toEqual([]);

    await takeOut(A);
    await e.event('PRESENCE_UPDATE', { user_id: A, status: 'offline' });
    await beingTakenOff(A);
  });

  it('K3 again and again until it is over, as Redis may lose the list', async () => {
    const { A, E, G1, voice } = await createCast();
    await joinVoice(A, voice, G1);
    const e = await world.connect(E);
    (await world.connect(A)).drop();
    const since = await beingListed(A);
    world.redis.flush();
    expect(await beingListed(A)).toBe(since);
    await world.fence(e);
    expect(e.events('PRESENCE_UPDATE', { user_id: A, status: 'offline' })).toEqual([]);
  });

  it.each(['RESUME', 'IDENTIFY'])('K1 until they are back after all, with %s', async (way) => {
    const { A, G1, voice } = await createCast();
    await joinVoice(A, voice, G1);
    const a = await world.connect(A);
    a.drop();
    await beingListed(A);
    await (way === 'RESUME' ? world.resume(a) : world.connect(A));
    await beingTakenOff(A);
  });

  it('K1 and nobody who connects stays listed, whoever wrote it', async () => {
    const { A } = await createCast();
    world.redis.call('HSET', GONE, String(A), String(Date.now()));
    await world.connect(A);
    await beingTakenOff(A);
  });

  it('K2 also when it is stopped, those who were still connected too', async () => {
    const { A, B, C, G1, voice, stage } = await createCast();
    await joinVoice(A, voice, G1);
    await goOnStage(B, stage, false);
    const [, b] = [await world.connect(A), await world.connect(B), await world.connect(C)];
    b.drop();
    const since = await beingListed(B);
    const stoppedAt = Date.now();
    await world.target.stop();
    expect(listed(B)).toBe(since);
    expect(Number(listed(A))).toBeGreaterThanOrEqual(stoppedAt);
    expect(Number(listed(A))).toBeLessThanOrEqual(Date.now());
    expect(listed(C)).toBeUndefined();
  });

  it('K2 also when it starts, with a minute more to come back', async () => {
    const { A, B, G1, voice, stage } = await createCast();
    await joinVoice(A, voice, G1);
    await goOnStage(B, stage, true);
    await world.target.kill();
    world.redis.flush();
    const before = Date.now();
    await world.startTarget();
    for (const person of [A, B]) {
      const since = Number(await beingListed(person));
      expect(since).toBeGreaterThanOrEqual(before + 60_000);
      expect(since).toBeLessThanOrEqual(Date.now() + 60_000);
    }
    await world.connect(A);
    await beingTakenOff(A);
    expect(listed(B)).toBeDefined();
  });
});

describe('somebody connects', () => {
  const world = useWorld({ seams });

  const isDelivered = async (id: bigint | string) =>
    (await sql`SELECT 1 FROM messages WHERE id = ${id} AND delivered_at IS NOT NULL`).length > 0;

  const undelivered = async (...channels: bigint[]) => {
    const rows = await sql`
      SELECT id FROM messages
       WHERE channel_id IN ${sql(channels)} AND delivered_at IS NULL ORDER BY id`;
    return rows.map(({ id }) => String(id));
  };

  const isoTime = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);

  it('L1 what waited in their 1:1 DMs is delivered, and its authors are told', async () => {
    const { A, D, E, dmAE, groupABE } = await createCast();
    const dmDE = await createDmChannel([D, E]);
    const [a, d] = [await world.connect(A), await world.connect(D)];
    const fromA = [
      await createMessage(dmAE, { authorId: A }),
      await createMessage(dmAE, { authorId: A }),
      await createMessage(dmAE, { authorId: A }),
    ];
    const fromD = await createMessage(dmDE, { authorId: D });
    await createMessage(dmAE); // whoever wrote this has deleted their account
    const notDelivered = [
      await createMessage(dmAE, { authorId: E }),
      await createMessage(dmAE, { authorId: A, deletedAt: new Date() }),
      await createMessage(groupABE, { authorId: A }),
    ];
    const e = await world.connect(E);

    const toA = (await a.event('MESSAGE_DELIVERED')).d;
    expect(toA).toEqual({
      channel_id: String(dmAE),
      message_ids: expect.any(Array),
      delivered_at: isoTime,
    });
    expect(toA.message_ids.sort()).toEqual(fromA.map(String).sort());
    const toD = (await d.event('MESSAGE_DELIVERED')).d;
    expect(toD).toMatchObject({ channel_id: String(dmDE), message_ids: [String(fromD)] });

    await world.fence(a, d, e);
    for (const client of [a, d]) expect(client.events('MESSAGE_DELIVERED')).toHaveLength(1);
    expect(e.events('MESSAGE_DELIVERED')).toEqual([]);
    expect(await undelivered(dmAE, dmDE, groupABE)).toEqual(notDelivered.map(String));
  });

  it('L1 of more than 500 messages the newest are', async () => {
    const { A, E, dmAE } = await createCast();
    const a = await world.connect(A);
    const ids = Array.from({ length: 501 }, () => nextSnowflake());
    await db
      .insert(schema.messages)
      .values(ids.map((id) => ({ id, channelId: dmAE, authorId: A })));
    await world.connect(E);
    const { d } = await a.event('MESSAGE_DELIVERED');
    expect(d.message_ids.sort()).toEqual(ids.slice(1).map(String).sort());
    expect(await undelivered(dmAE)).toEqual([String(ids[0])]);
  });

  it('L1 nobody is told if they keep their receipts to themselves', async () => {
    const { A, D, E, dmAE } = await createCast();
    const dmAD = await createDmChannel([A, D]);
    await sql`UPDATE users SET dm_read_receipts_enabled = false WHERE id = ${E}`;
    const a = await world.connect(A);
    const toE = await createMessage(dmAE, { authorId: A });
    await createMessage(dmAD, { authorId: A });
    await world.connect(E);
    await eventually('the delivery', () => isDelivered(toE));
    // D comes after E. If A were told about E, it would be before this.
    await world.connect(D);
    await a.event('MESSAGE_DELIVERED', { channel_id: dmAD });
    await world.fence(a);
    expect(a.events('MESSAGE_DELIVERED', { channel_id: dmAE })).toEqual([]);
  });

  it('L1, L2 nothing is delivered to whoever is Invisible: it would tell that they are there', async () => {
    const { A, D, E, dmAE } = await createCast();
    const dmAD = await createDmChannel([A, D]);
    await sql`UPDATE users SET status = 'invisible', chosen_status = 'invisible' WHERE id = ${E}`;
    const [a] = [await world.connect(A), await world.connect(D)];
    const waited = await createMessage(dmAE, { authorId: A });
    await world.connect(E);
    const [toE, toD] = [
      await createMessage(dmAE, { authorId: A }),
      await createMessage(dmAD, { authorId: A }),
    ];
    const from = { channelId: dmAE, authorId: A };
    world.bus.dmDelivery({ ...from, messageId: toE, recipientId: E });
    world.bus.dmDelivery({ ...from, channelId: dmAD, messageId: toD, recipientId: D });
    // D is there for all to see. If A were told about E, it would be before this.
    await a.event('MESSAGE_DELIVERED', { channel_id: dmAD });
    await world.fence(a);
    expect(a.events('MESSAGE_DELIVERED', { channel_id: dmAE })).toEqual([]);
    expect(await undelivered(dmAE)).toEqual([waited, toE].map(String));
  });

  // Node does this only now and then.
  it.runIf(TARGET === 'rust')('L1 what a RESUME brings them is delivered, too', async () => {
    const { A, E, dmAE } = await createCast();
    const [a, e] = [await world.connect(A), await world.connect(E)];
    e.drop();
    const id = await createMessage(dmAE, { authorId: A });
    world.bus.publish('MESSAGE_CREATE', { id, channelId: dmAE }, to.channel(dmAE, null));
    const back = await world.resume(e);
    await back.event('MESSAGE_CREATE', { id });
    await a.event('MESSAGE_DELIVERED', { channel_id: dmAE }, 3_000);
    expect(await isDelivered(id)).toBe(true);
  });

  it('L2 a message sent to them from then on is delivered at once', async () => {
    const { A, E, dmAE } = await createCast();
    const [a, e] = [await world.connect(A), await world.connect(E)];
    const api = await world.startApi();
    const { status, body } = await api.request('POST', `/channels/${dmAE}/messages`, {
      token: a.token,
      body: { content: 'hello' },
    });
    expect(status).toBe(201);
    const { id } = body.message;
    await e.event('MESSAGE_CREATE', { id });
    expect((await a.event('MESSAGE_DELIVERED')).d).toEqual({
      channel_id: String(dmAE),
      message_ids: [id],
      delivered_at: isoTime,
    });
    expect(await isDelivered(id)).toBe(true);
  });

  it('L2 but not while they are only on their way back', async () => {
    // Long enough on their way for a look once a second.
    const slow = await startWorld({ seams: { ...seams, voiceGraceMs: 10_000 } });
    const { A, D, E, dmAE } = await createCast();
    const dmAD = await createDmChannel([A, D]);
    const [a, e] = [await slow.connect(A), await slow.connect(E)];
    await slow.connect(D);
    const [toE, toD] = [
      await createMessage(dmAE, { authorId: A }),
      await createMessage(dmAD, { authorId: A }),
    ];
    e.drop();
    await eventually('E to be missed', () => {
      const [entry] = Object.values(slow.redis.hash(`zekktris:presence:u:${E}`));
      return JSON.parse(entry ?? '{}').h === 1;
    });
    const from = { channelId: dmAE, authorId: A };
    slow.bus.dmDelivery({ ...from, messageId: toE, recipientId: E });
    slow.bus.dmDelivery({ ...from, channelId: dmAD, messageId: toD, recipientId: D });
    // D is connected. If A were told about E, it would be before this.
    await a.event('MESSAGE_DELIVERED', { channel_id: dmAD });
    await slow.fence(a);
    expect(a.events('MESSAGE_DELIVERED', { channel_id: dmAE })).toEqual([]);
    expect(await isDelivered(toE)).toBe(false);
  });

  it('L3 they hear of a badge they have earned meanwhile', async () => {
    const userId = await createUser();
    // Not the first look at this account, which would say nothing.
    await sql`UPDATE users SET achievements_seeded = true, achievements_catalog = 1000 WHERE id = ${userId}`;
    await sql`INSERT INTO webauthn_credentials (id, user_id, credential_id, public_key)
              VALUES (${nextSnowflake()}, ${userId}, ${`passkey-${userId}`}, 'key')`;
    const client = await world.connect(userId);
    // Rust only says who has come, and the API looks after their badges.
    if (TARGET === 'rust') await world.startApi();
    expect((await client.event('ACHIEVEMENT_UNLOCK')).d).toEqual({
      id: 'locked_in',
      name: 'Locked In',
      description: 'Added a passkey to your account.',
      marker: '🔑',
    });
  });

  it('L4 they are seen, and last seen when they go, unless they are invisible', async () => {
    const { O, A, B } = await createCast();
    const lastSeen = async (userId: bigint) => {
      const [row] = await sql`
        SELECT (extract(epoch FROM last_seen_at) * 1000)::float8 AS ms FROM users WHERE id = ${userId}`;
      return Number(row!.ms);
    };
    await sql`UPDATE users SET last_seen_at = to_timestamp(1), chosen_status = 'invisible' WHERE id = ${B}`;
    const o = await world.connect(O);

    const cameAt = Date.now();
    const b = await world.connect(B);
    const a = await world.connect(A);
    await eventually('A to be seen', async () => (await lastSeen(A)) >= cameAt);

    const leftAt = Date.now();
    b.drop();
    a.drop();
    await o.event('PRESENCE_UPDATE', { user_id: A, status: 'offline' });
    await eventually('A to be last seen now', async () => (await lastSeen(A)) >= leftAt);
    expect(await lastSeen(B)).toBe(1_000);
  });
});

describe.runIf(TARGET === 'rust')('somebody signs in: Rust lists them', () => {
  const world = useWorld();

  it('L3 for the API to look for new badges', async () => {
    const list = 'zekktris:gateway:achievements';
    const somebodyListed = () =>
      eventually('somebody on the list', () => world.redis.call('SCARD', list) === 1);
    const [first, second] = [await createUser(), await createUser()];
    const client = await world.connect(first);
    await somebodyListed();
    expect(world.redis.call('PTTL', list)).toBeGreaterThan(3_500_000);
    expect(world.redis.call('SPOP', list, '25')).toEqual([String(first)]);

    // Coming back with a RESUME is not signing in.
    client.drop();
    await world.resume(client);
    await world.connect(second);
    await somebodyListed();
    expect(world.redis.call('SPOP', list, '25')).toEqual([String(second)]);
  });
});
