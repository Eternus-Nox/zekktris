/** F: what a connection may see changes while it is open. */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  addChannel,
  addMember,
  type Audience,
  assignRole,
  type Client,
  createCast,
  createDmChannel,
  createUser,
  db,
  type Frame,
  itFailsOnNode,
  joinVoice,
  schema,
  setView,
  signIn,
  sql,
  to,
  useWorld,
} from './rig';

const world = useWorld();

type Online<Name extends string> = Record<Name, Client>;

/** Connects these people, one device each. */
async function connect<Name extends string>(people: Record<Name, bigint>): Promise<Online<Name>> {
  const connected = Object.entries<bigint>(people).map(async ([name, id]) => {
    return [name, await world.connect(id)];
  });
  return Object.fromEntries(await Promise.all(connected));
}

/** Publishes a message there and tells which of these people get it. */
async function readers(
  online: Online<string>,
  channelId: bigint,
  guildId: bigint | null,
): Promise<string> {
  const id = world.bus.message(channelId, guildId);
  await world.fence(...Object.values(online));
  const got = Object.entries(online).filter(([, client]) => sees(client, id));
  return got.map(([name]) => name).join(' ');
}

const sees = (client: Client, id: string) => client.events('MESSAGE_CREATE', { id }).length > 0;

/** The names of the events somebody got, but for status dots and fences. */
function news(client: Client): string[] {
  const noise = ['READY', 'RESUMED', 'PRESENCE_UPDATE', 'FENCE'];
  return client.events().flatMap(({ t }) => (noise.includes(t!) ? [] : [t!]));
}

/** What the API says when somebody leaves or is thrown out, in its order. */
function sayLeft(userId: bigint, guildId: bigint): void {
  world.bus.publish(
    'GUILD_MEMBER_REMOVE',
    { guild_id: guildId, user_id: userId },
    to.guild(guildId),
  );
  world.bus.publish('GUILD_DELETE', { id: guildId }, to.user(userId));
  world.bus.membership({ op: 'guild_remove', userId, guildId });
}

/** Resolves when the gateway has dealt with all that the database has answered by
 *  now: a sign-in takes several questions, one after the other. */
const databaseFence = async () => void (await world.connect(await createUser()));

describe('servers and DMs come and go', () => {
  it('F1 whoever joins gets the server, and from then on what happens in it', async () => {
    const { G1, A, X, general, voice, stage, secret } = await createCast();
    const online = await connect({ A, X });

    await addMember(G1, X);
    const viewableChannelIds = [general, voice, stage];
    world.bus.membership({ op: 'guild_add', userId: X, guildId: G1, viewableChannelIds });
    world.bus.publish('GUILD_CREATE', { id: G1 }, to.user(X));
    world.bus.publish('GUILD_MEMBER_ADD', { guildId: G1, userId: X }, to.guild(G1));

    expect(await readers(online, general, G1)).toBe('A X');
    expect(await readers(online, secret, G1)).toBe('A');
    expect(news(online.X)).toEqual(['GUILD_CREATE', 'GUILD_MEMBER_ADD', 'MESSAGE_CREATE']);
  });

  it('F2 whoever is thrown out hears of it, and then nothing more of that server', async () => {
    const { G1, G2, A, B, general, lobby } = await createCast();
    const online = await connect({ A, B });

    await sql`DELETE FROM guild_members WHERE guild_id = ${G1} AND user_id = ${B}`;
    sayLeft(B, G1);
    world.bus.publish('GUILD_UPDATE', { id: G1 }, to.guild(G1));

    expect(await readers(online, general, G1)).toBe('A');
    expect(await readers(online, lobby, G2)).toBe('A B');
    expect(news(online.B)).toEqual(['GUILD_MEMBER_REMOVE', 'GUILD_DELETE', 'MESSAGE_CREATE']);
  });

  it('F3 a deleted server is gone for all its members, whom nobody lists', async () => {
    const { G1, G2, A, B, C, general, lobby } = await createCast();
    const online = await connect({ A, B, C });

    await sql`DELETE FROM guilds WHERE id = ${G1}`;
    world.bus.publish('GUILD_DELETE', { id: G1 }, to.guild(G1));
    world.bus.membership({ op: 'guild_drop', guildId: G1 });
    world.bus.publish('GUILD_UPDATE', { id: G1 }, to.guild(G1));

    expect(await readers(online, general, G1)).toBe('');
    expect(await readers(online, lobby, G2)).toBe('A B');
    expect(news(online.C)).toEqual(['GUILD_DELETE']);
  });

  it('F4 a DM starts when it is opened and stops for whoever closes it', async () => {
    const { A, D } = await createCast();
    const online = await connect({ A, D });

    const dm = await createDmChannel([A, D]);
    world.bus.membership({ op: 'dm_add', userIds: [A, D], channelId: dm });
    expect(await readers(online, dm, null)).toBe('A D');

    await sql`DELETE FROM dm_recipients WHERE channel_id = ${dm} AND user_id = ${D}`;
    world.bus.membership({ op: 'dm_remove', userId: D, channelId: dm });
    expect(await readers(online, dm, null)).toBe('A');
  });
});

describe('channels appear and disappear', () => {
  it('F5 a channel that is hidden goes for those who lose it and nobody else', async () => {
    const { G1, R1, O, A, B, general } = await createCast();
    const online = await connect({ O, A, B });

    await setView(general, 'role', R1, 'allow'); // A has that role
    await setView(general, 'role', G1, 'deny');
    world.bus.viewabilityChanged(G1);

    const { d } = await online.B.event('CHANNEL_DELETE');
    // Rust may say the type too: without it Android can't take the channel away.
    const { type = 'guild_text', ...rest } = d;
    expect({ type, ...rest }).toEqual({
      type: 'guild_text',
      id: String(general),
      guildId: String(G1),
    });
    expect(await readers(online, general, G1)).toBe('O A');
    expect(news(online.A)).toEqual(['MESSAGE_CREATE']);
    expect(news(online.B)).toEqual(['CHANNEL_DELETE']);
  });

  it('F6 a channel that opens up comes whole, with its threads', async () => {
    const { G1, A, B, secret, secretThread } = await createCast();
    const online = await connect({ A, B });

    await setView(secret, 'role', G1, 'allow');
    world.bus.viewabilityChanged(G1);
    const { d } = await online.B.event('CHANNEL_CREATE', { id: secret });
    const [row] = await sql`SELECT created_at FROM channels WHERE id = ${secret}`;
    const whole = {
      id: String(secret),
      type: 'guild_text',
      guildId: String(G1),
      parentId: null,
      name: `guild_text-${secret}`,
      topic: null,
      position: 0,
      nsfw: false,
      rateLimitPerUser: 0,
      voiceDisabled: false,
      lastMessageId: null,
      parentMessageId: null,
      threadArchivedAt: null,
      threadLastActivityAt: null,
      threadAutoArchiveMinutes: null,
      threadResolvedAt: null,
      linkUrl: null,
      createdAt: new Date(row!.created_at).toISOString(),
    };
    expect(d).toEqual(whole);
    const isInNodesOrder = Object.keys(d).join() === Object.keys(whole).join();
    if (!isInNodesOrder) console.log('CHANNEL_CREATE orders its keys unlike Node');
    await online.B.event('CHANNEL_CREATE', { id: secretThread });
    expect(await readers(online, secret, G1)).toBe('A B');
    expect(await readers(online, secretThread, G1)).toBe('A B');
    expect(news(online.A)).toEqual(['MESSAGE_CREATE', 'MESSAGE_CREATE']);
  });

  it('F6 a new channel comes to those who can see it, with all it has', async () => {
    const { G1, A, B, general, staff } = await createCast();
    const online = await connect({ A, B });

    // The same names in the table and in the event.
    const columns = {
      name: 'Zoë "Z" 🐾 \\ </script>',
      topic: 'line one\nline two',
      position: 7,
      nsfw: true,
      rateLimitPerUser: 30,
      voiceDisabled: true,
      threadAutoArchiveMinutes: 1440,
      linkUrl: 'https://example.test/?a=1&b=2',
    };
    const thread = await addChannel(G1, 'public_thread', {
      ...columns,
      parentId: general,
      lastMessageId: 1234567890123456789n,
      parentMessageId: 1234567890123456788n,
    });
    // Times are cut to milliseconds, not rounded.
    await sql`
      UPDATE channels SET thread_archived_at = '2026-01-02T03:04:05.678Z',
             thread_last_activity_at = '2026-01-02T03:04:06Z',
             thread_resolved_at = '2026-01-02T03:04:07.080Z',
             created_at = '2026-01-02T03:04:05.999999Z'
       WHERE id = ${thread}`;
    const forA = await addChannel(G1, 'guild_text', { parentId: staff });
    world.bus.viewabilityChanged(G1);

    const { d } = await online.B.event('CHANNEL_CREATE', { id: thread });
    expect(d).toEqual({
      ...columns,
      id: String(thread),
      type: 'public_thread',
      guildId: String(G1),
      parentId: String(general),
      lastMessageId: '1234567890123456789',
      parentMessageId: '1234567890123456788',
      threadArchivedAt: '2026-01-02T03:04:05.678Z',
      threadLastActivityAt: '2026-01-02T03:04:06.000Z',
      threadResolvedAt: '2026-01-02T03:04:07.080Z',
      createdAt: '2026-01-02T03:04:05.999Z',
    });
    await online.A.event('CHANNEL_CREATE', { id: forA });
    expect(await readers(online, thread, G1)).toBe('A B');
    expect(await readers(online, forA, G1)).toBe('A');
    expect(news(online.B)).toEqual(['CHANNEL_CREATE', 'MESSAGE_CREATE']);
  });

  it('F5, F6 a role that is given and taken changes that member alone', async () => {
    const { G1, R1, B, C, secret, secretThread } = await createCast();
    const online = await connect({ B, C });

    await assignRole(G1, B, R1);
    world.bus.viewabilityChanged(G1, B);
    await online.B.event('CHANNEL_CREATE', { id: secret });
    expect(await readers(online, secret, G1)).toBe('B');
    expect(await readers(online, secretThread, G1)).toBe('B');

    await sql`DELETE FROM member_roles WHERE guild_id = ${G1} AND user_id = ${B}`;
    world.bus.viewabilityChanged(G1, B);
    await online.B.event('CHANNEL_DELETE', { id: secret });
    expect(await readers(online, secret, G1)).toBe('');
    expect(await readers(online, secretThread, G1)).toBe('');
    expect(news(online.C)).toEqual([]);
  });

  it('F7 whoever is in a voice channel or on a stage they lose is taken out of it', async () => {
    const { G1, R1, O, A, B, C, voice, stage } = await createCast();
    for (const channel of [voice, stage]) await setView(channel, 'role', R1, 'allow');
    await joinVoice(B, voice, G1);
    await joinVoice(C, stage, G1);
    for (const userId of [A, C]) {
      await db.insert(schema.stageParticipants).values({ channelId: stage, userId });
    }
    const online = await connect({ A, B, C });

    const api = await world.startApi();
    const { token } = await signIn(O);
    for (const channel of [voice, stage]) {
      const body = { type: 'role', deny: '2' }; // VIEW_CHANNEL
      const path = `/channels/${channel}/permissions/${G1}`;
      expect(await api.request('PUT', path, { token, body })).toMatchObject({ status: 200 });
    }

    for (const client of Object.values(online)) {
      for (const gone of [B, C]) {
        const { d } = await client.event('VOICE_STATE_UPDATE', { userId: gone });
        expect(d).toEqual({
          userId: String(gone),
          channelId: null,
          guildId: String(G1),
          sessionId: null,
          selfMute: false,
          selfDeaf: false,
        });
      }
    }
    const roster = await online.A.event('STAGE_PARTICIPANTS_UPDATE', { channel_id: stage });
    expect(roster.d.participants).toMatchObject([{ userId: String(A) }]);
    expect(await sql`SELECT * FROM voice_states WHERE guild_id = ${G1}`).toEqual([]);
    const removed = world.livekit.requests.filter(({ method }) => method === 'RemoveParticipant');
    // C was in the room twice, by voice and by a seat.
    expect(new Set(removed.map(({ identity }) => identity))).toEqual(new Set([String(B), String(C)]));
  });

  it('F9 nothing comes from a channel after it went, however much is on its way', async () => {
    const { G1, A, B, R1, general } = await createCast();
    await setView(general, 'role', R1, 'allow');
    const online = await connect({ A, B });

    const messages = () => online.A.events('MESSAGE_CREATE').length;
    const fiveHundredPerSecond = setInterval(() => {
      for (let i = 0; i < 5; i++) world.bus.message(general, G1);
    }, 10);
    try {
      await online.B.event('MESSAGE_CREATE');
      await setView(general, 'role', G1, 'deny');
      const saidAt = Date.now();
      world.bus.viewabilityChanged(G1);
      const { at } = await online.B.event('CHANNEL_DELETE');
      expect(at - saidAt).toBeLessThan(1_000);
      const enough = messages() + 250;
      await online.A.until('half a second more of them', () => messages() >= enough);
    } finally {
      clearInterval(fiveHundredPerSecond);
    }
    await world.fence(online.B);
    expect(news(online.B).at(-1)).toBe('CHANNEL_DELETE');
  });

  it('F10 a signal behind which nothing changed brings nothing', async () => {
    const { G1, B } = await createCast();
    const b = await world.connect(B);
    world.bus.viewabilityChanged(G1);
    world.bus.viewabilityChanged(G1, B);
    // One that does change something is dealt with after them.
    await databaseFence();
    const channel = await addChannel(G1, 'guild_text');
    world.bus.viewabilityChanged(G1);
    await b.event('CHANNEL_CREATE', { id: channel });
    await world.fence(b);
    expect(news(b)).toEqual(['CHANNEL_CREATE']);
  });

  it('F11 a device that was away for a moment gets the changes when it comes back', async () => {
    const { G1, B, C, general } = await createCast();
    const [before, c] = [await world.connect(B), await world.connect(C)];
    before.drop();
    await setView(general, 'role', G1, 'deny');
    world.bus.viewabilityChanged(G1);
    await c.event('CHANNEL_DELETE', { id: general }); // for everybody at once
    world.bus.message(general, G1);

    const b = await world.resume(before);
    expect(news(b)).toEqual(['CHANNEL_DELETE']);
    expect(await readers({ b }, general, G1)).toBe('');
  });

  itFailsOnNode('F11 it gets them too if it comes back in the middle of them', async () => {
    const { G1, R1, B, secret } = await createCast();
    await assignRole(G1, B, R1);
    const before = await world.connect(B);
    before.drop();
    await sql`DELETE FROM member_roles WHERE guild_id = ${G1} AND user_id = ${B}`;
    const gate = await world.gate('permission_overrides');
    world.bus.viewabilityChanged(G1, B);
    await gate.reached();
    const b = await world.resume(before);
    await gate.open();
    await databaseFence();
    await world.fence(b);
    expect(b.events('CHANNEL_DELETE', { id: secret })).toHaveLength(1);
  });

  it('F12 one signal costs the same few statements however many are online', async () => {
    const { G1, general } = await createCast();
    const clients: Client[] = [];

    /** Hides or shows the channel to everybody and counts the questions that only
     *  this asks. */
    const cost = async (view: 'allow' | 'deny') => {
      const before = world.postgres.statements.length;
      await setView(general, 'role', G1, view);
      world.bus.viewabilityChanged(G1);
      const name = view === 'deny' ? 'CHANNEL_DELETE' : 'CHANNEL_CREATE';
      await Promise.all(clients.map((client) => client.event(name, { id: general })));
      const asked = world.postgres.statements.slice(before);
      return asked.filter((text) => /permission_overrides|member_roles/.test(text)).length;
    };
    const connectMore = async (count: number) => {
      const more = Array.from({ length: count }, async () => {
        const userId = await createUser();
        await addMember(G1, userId);
        return world.connect(userId);
      });
      clients.push(...(await Promise.all(more)));
    };

    await connectMore(5);
    const forFive = await cost('deny');
    for (let i = 0; i < 5; i++) await connectMore(20);
    expect(await cost('allow')).toBe(forFive);
    // One about the channels, and one on each of four threads about its people.
    expect(forFive).toBeLessThanOrEqual(5);
  });
});

describe('F8 a channel is shown and hidden again at once', () => {
  // Rust holds up the bus for a look at the database, but no longer than 500 ms.
  for (const ms of [200, 800]) {
    itFailsOnNode(`it ends up hidden, also if the first look takes ${ms} ms`, async () => {
      const { G1, B, general } = await createCast();
      await setView(general, 'role', G1, 'deny');
      const b = await world.connect(B);

      const older = world.postgres.holdAnswer('permission_overrides');
      await setView(general, 'role', G1, 'allow');
      world.bus.viewabilityChanged(G1);
      await older.given();
      await setView(general, 'role', G1, 'deny');
      const newer = await addChannel(G1, 'guild_text');
      world.bus.viewabilityChanged(G1);
      // Node looks again right away, and has the newer answer first.
      await b.event('CHANNEL_CREATE', { id: newer }, ms).catch(() => {});
      older.release();

      await b.event('CHANNEL_CREATE', { id: newer });
      await databaseFence();
      expect(await readers({ b }, general, G1)).toBe('');
      expect(await readers({ b }, newer, G1)).toBe('b');
    });
  }

  itFailsOnNode('200 times: what is said behind the second signal stays hidden', async () => {
    const { G1, B, general } = await createCast();
    await setView(general, 'role', G1, 'deny');
    const b = await world.connect(B);
    for (let round = 0; round < 200; round++) {
      await setView(general, 'role', G1, 'allow');
      world.bus.viewabilityChanged(G1);
      await setView(general, 'role', G1, 'deny');
      world.bus.viewabilityChanged(G1);
      world.bus.message(general, G1);
      await world.fence(b); // or it might be shown again by the time that counts
    }
    expect(b.events('MESSAGE_CREATE')).toHaveLength(0);
  });
});

describe('the order of the bus holds across signals (spec 02, section 14)', () => {
  itFailsOnNode('2. the first message in a new channel comes behind the channel', async () => {
    const { G1, B } = await createCast();
    const b = await world.connect(B);
    const forum = await addChannel(G1, 'guild_forum');
    for (let post = 0; post < 20; post++) {
      const thread = await addChannel(G1, 'public_thread', { parentId: forum });
      world.bus.viewabilityChanged(G1);
      const id = world.bus.message(thread, G1);
      const channel = await b.event('CHANNEL_CREATE', { id: thread });
      await world.fence(b);
      const messages = b.events('MESSAGE_CREATE', { id });
      expect(messages).toHaveLength(1);
      expect(messages[0]!.s).toBeGreaterThan(channel.s!);
    }
  });

  itFailsOnNode('3. who gets a role and is thrown out gets no channels after that', async () => {
    const { G1, R1, B } = await createCast();
    const b = await world.connect(B);
    await assignRole(G1, B, R1);
    // The gateway has read that B is a member, and waits for the rest.
    const gate = await world.gate('permission_overrides');
    world.bus.viewabilityChanged(G1, B);
    await gate.reached();
    await sql`DELETE FROM guild_members WHERE guild_id = ${G1} AND user_id = ${B}`;
    sayLeft(B, G1);
    await world.fence(b);
    await gate.open();
    await databaseFence();
    await world.fence(b);
    expect(news(b).at(-1)).toBe('GUILD_DELETE');
  });

  it('4. those who saw a channel that is deleted hear who was in it', async () => {
    const { G1, A, B, C, staff } = await createCast();
    const room = await addChannel(G1, 'guild_voice', { parentId: staff });
    await setView(room, 'member', C, 'allow');
    const online = await connect({ A, B, C });

    // There is no signal: the channel stays in everybody's list until the next one.
    await sql`UPDATE channels SET deleted_at = now() WHERE id = ${room}`;
    world.bus.publish('CHANNEL_DELETE', { id: room, guildId: G1 }, to.channel(room, G1));
    for (const userId of [A, C]) {
      const left = { userId, channelId: null, guildId: G1 };
      world.bus.publish('VOICE_STATE_UPDATE', left, to.channel(room, G1));
    }
    await world.fence(...Object.values(online));
    const all = ['CHANNEL_DELETE', 'VOICE_STATE_UPDATE', 'VOICE_STATE_UPDATE'];
    expect(news(online.A)).toEqual(all);
    expect(news(online.C)).toEqual(all);
    expect(news(online.B)).toEqual([]);
  });

  it('5. who moves between two servers leaves first, also during a refresh', async () => {
    const { G1, G2, A, B, voice } = await createCast();
    const lounge = await addChannel(G2, 'guild_voice');
    const b = await world.connect(B);
    const gate = await world.gate('permission_overrides');
    world.bus.viewabilityChanged(G1);
    await gate.reached();
    const left = { userId: A, channelId: null, guildId: G1 };
    const joined = { userId: A, channelId: lounge, guildId: G2 };
    world.bus.publish('VOICE_STATE_UPDATE', left, to.channel(voice, G1));
    world.bus.publish('VOICE_STATE_UPDATE', joined, to.channel(lounge, G2));
    await world.fence(b);
    const channels = b.events('VOICE_STATE_UPDATE').map(({ d }) => d.channelId);
    expect(channels).toEqual([null, String(lounge)]);
  });

  it('6. a slow refresh holds up other servers for half a second, and still comes', async () => {
    const { G1, G2, B, general, lobby } = await createCast();
    const b = await world.connect(B);
    await setView(general, 'role', G1, 'deny');
    const gate = await world.gate('permission_overrides');
    const saidAt = Date.now();
    world.bus.viewabilityChanged(G1);
    const id = world.bus.message(lobby, G2);
    const { at } = await b.event('MESSAGE_CREATE', { id });
    expect(at - saidAt).toBeLessThan(1_000); // 500 ms, and some for a busy machine
    await gate.open();
    await b.event('CHANNEL_DELETE', { id: general });
    expect(await readers({ b }, general, G1)).toBe('');
  });
});

/** Messages as Node put them on the bus, and what each connection got of them:
 *  the same file the Rust unit tests go by. */
describe('the recorded cases', () => {
  interface Snapshot {
    guilds: string[];
    dms: string[];
    viewable: string[];
  }
  interface Case {
    name: string;
    redis: string[];
    frames: Record<string, string[]>;
    closed: Record<string, string[]>;
    after: Record<string, Snapshot>;
  }
  const file = '../../../../rust/crates/zk-gateway/tests/vectors/fanout.json';
  const recorded: { population: Record<string, { user: string }>; cases: Case[] } = JSON.parse(
    readFileSync(new URL(file, import.meta.url), 'utf8'),
  );

  /** The people of the file. 101 sees one channel of 201, 102 none, 104 owns it. */
  const POPULATION = `
    INSERT INTO users (id, email, username, display_name, password_hash)
    SELECT id, id || '@test.local', 'u_' || id, 'Seed User', '-'
      FROM unnest(ARRAY['101', '102', '103', '104', '999']::bigint[]) AS id;
    INSERT INTO guilds (id, name, owner_id) VALUES ('201', 'One', '104'), ('202', 'Two', '103');
    INSERT INTO roles (id, guild_id, name, permissions)
    VALUES ('201', '201', '@everyone', 0), ('202', '202', '@everyone', 2);
    INSERT INTO guild_members (guild_id, user_id)
    VALUES ('201', '101'), ('201', '102'), ('201', '104'), ('202', '103'), ('202', '104');
    INSERT INTO channels (id, type, guild_id) VALUES ('301', 'guild_text', '201'),
      ('302', 'guild_text', '201'), ('311', 'guild_text', '202'), ('401', 'dm', NULL);
    INSERT INTO permission_overrides (channel_id, target_type, target_id, allow)
    VALUES ('301', 'member', '101', 2);
    INSERT INTO dm_recipients (channel_id, user_id) VALUES ('401', '101'), ('401', '102');`;

  /** What had been written to the database when the messages of a case went out. */
  const WRITTEN: Record<string, string> = {
    'presence: a frame per shared guild, one null frame, chosen_status to self only': `
      UPDATE users SET status = 'invisible', chosen_status = 'invisible' WHERE id = '101'`,
    'presence: friend with nothing shared': `
      UPDATE users SET status = 'online' WHERE id = '999';
      INSERT INTO relationships (user_id, target_id, type)
      VALUES ('103', '999', 'friend'), ('999', '103', 'friend')`,
    'join, then a message in the joined guild': `
      INSERT INTO guild_members (guild_id, user_id) VALUES ('201', '103');
      INSERT INTO permission_overrides (channel_id, target_type, target_id, allow)
      VALUES ('301', 'member', '103', 2)`,
    'join without a channel list': `
      INSERT INTO guild_members (guild_id, user_id) VALUES ('201', '103')`,
    'leave / kick / ban, then a message': `
      DELETE FROM guild_members WHERE user_id = '101';
      DELETE FROM permission_overrides WHERE target_id = '101'`,
    'guild deleted, then an event for it': `DELETE FROM guilds WHERE id = '201'`,
    'DM opened': `
      INSERT INTO channels (id, type) VALUES ('402', 'dm');
      INSERT INTO dm_recipients (channel_id, user_id) VALUES ('402', '101'), ('402', '103')`,
    'DM closed by one side, then a message': `
      DELETE FROM dm_recipients WHERE user_id = '101'`,
    'channel deleted, then the voice users of it leave': `
      UPDATE channels SET deleted_at = now() WHERE id = '301'`,
  };

  const withoutNumber = (text: string) => text.replace(/,"s":\d+}$/, '}');

  /** The last text about each server, or without one: a repeat changes no dot. */
  const lastDots = (texts: string[]) =>
    Object.fromEntries(texts.map((text) => [JSON.parse(text).d.guild_id, text]));

  const cases = recorded.cases.map(
    (recording, index) => [recording.name, recording, index] as const,
  );
  it.each(cases)('%s', async (caseName, { redis, frames, closed, after }, index) => {
    /** Every case has people and places of its own: 101 is 1101, 2101 and so on. */
    const id = (number: string) => String((index + 1) * 1000 + Number(number));
    const own = (text: string) => text.replace(/(["'])(\d{3})\1/g, (_, q, n) => q + id(n) + q);
    const isAboutDots = caseName.startsWith('presence');

    await sql.unsafe(own(POPULATION));
    const online: Online<string> = {};
    for (const [name, { user }] of Object.entries(recorded.population)) {
      online[name] = await world.connect(BigInt(id(user)));
    }
    const ghost = 'u-ghost';
    online[ghost]!.drop();
    const live = Object.keys(online).filter((name) => name !== ghost && !closed[name]);
    await world.fence(...live.map((name) => online[name]!));
    const seen = Object.fromEntries(live.map((name) => [name, online[name]!.frames.length]));

    await sql.unsafe(own(WRITTEN[caseName] ?? 'SELECT 1'));
    // The friend is connected to another server, and says so.
    const connected = JSON.stringify({ l: 1, a: 1, r: 1, t: Date.now() });
    world.redis.call('HSET', `zekktris:presence:u:${id('999')}`, 'NODE-A', connected);
    const target = world.bus.sent('PRESENCE_UPDATE')[0]!.i;
    for (const message of redis) {
      // A first n of 7 has come to mean that six messages are missing.
      world.redis.publish(own(message).replace('PEER-B', target).replace('"n":7,', ''));
    }
    for (const [name, closes] of Object.entries(closed)) {
      const { code, reason } = (await online[name]!.end())!;
      expect([`${code} ${reason}`], name).toEqual(closes);
    }
    await world.fence(...live.map((name) => online[name]!));

    // Whoever comes back is announced to those who are still away.
    const noise = isAboutDots ? ['FENCE'] : ['FENCE', 'PRESENCE_UPDATE'];
    const texts = (got: Frame[]) =>
      got.filter(({ t }) => !noise.includes(t!)).map(({ text }) => withoutNumber(text));
    const expected = (name: string) => (frames[name] ?? []).map((text) => withoutNumber(own(text)));
    for (const name of live) {
      const got = () => texts(online[name]!.frames.slice(seen[name]));
      if (isAboutDots) {
        // 101 isn't in 202, so Rust tells nobody there: it goes by the database,
        // and what it asks there is overtaken by the fence.
        const dots = (texts: string[]) => ({ ...lastDots(texts), [id('202')]: undefined });
        await vi.waitFor(() => expect(dots(got()), name).toEqual(dots(expected(name))), 5_000);
      } else {
        expect(got(), name).toEqual(expected(name));
      }
    }

    // The others come back: they get what they missed, and are as far as the rest.
    for (const name of [ghost, ...Object.keys(closed)]) {
      const back = await world.resume(online[name]!);
      online[name] = back;
      const end = back.frames.findIndex(({ t }) => t === 'RESUMED');
      // Dots needn't be kept for a replay.
      if (!isAboutDots) expect(texts(back.frames.slice(1, end)), name).toEqual(expected(name));
    }

    const probes: Array<[keyof Snapshot, string, Audience]> = [
      ['guilds', '201', to.guild(id('201'))],
      ['guilds', '202', to.guild(id('202'))],
      ['dms', '401', to.channel(id('401'), null)],
      ['dms', '402', to.channel(id('402'), null)],
      ['viewable', '301', to.channel(id('301'), id('201'))],
      ['viewable', '302', to.channel(id('302'), id('201'))],
      ['viewable', '311', to.channel(id('311'), id('202'))],
    ];
    for (const [list, item, audience] of probes) {
      world.bus.publish('PROBE', { list, item }, audience);
    }
    await world.fence(...Object.values(online));
    for (const [name, client] of Object.entries(online)) {
      const snapshot: Snapshot = { guilds: [], dms: [], viewable: [] };
      for (const { d } of client.events('PROBE')) snapshot[d.list as keyof Snapshot].push(d.item);
      const { guilds, ...rest } = after[name]!;
      expect(snapshot, name).toEqual({ guilds: [...guilds].sort(), ...rest });
    }
  });
});
