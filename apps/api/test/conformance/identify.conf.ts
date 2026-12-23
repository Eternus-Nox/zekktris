/** C and D: who gets in, and what READY says. */
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  addChannel,
  claims,
  createCast,
  createUser,
  db,
  INVALID_SESSION,
  joinVoice,
  schema,
  signIn,
  signToken,
  sql,
  useWorld,
} from './rig';

const world = useWorld();

/** What an IDENTIFY with this payload gets, up to the end of the connection. */
async function outcome(d: unknown) {
  const client = await world.open();
  client.send({ op: 2, d });
  const closed = await client.end();
  return { answer: client.frames.slice(1).map((frame) => frame.text), closed };
}

/** INVALID_SESSION, and then the end. The web app doesn't come back from that,
 *  so only a real refusal may look like it. */
const refusal = (reason: string) => ({
  answer: [INVALID_SESSION],
  closed: { code: 4004, reason },
});

describe('C1 a good token', () => {
  it('gets READY, the first event, with the number 1', async () => {
    const client = await world.connect(await createUser());
    expect(client.events()[0]).toMatchObject({ t: 'READY', s: 1 });
  });
});

describe('C2 no token', () => {
  it.each([
    ['no payload', undefined],
    ['null', null],
    ['a text', 'token'],
    ['a list', []],
    ['no token in it', {}],
    ['an empty token', { token: '' }],
    ['a number for a token', { token: 5 }],
  ])('%s', async (_name, d) => {
    expect(await outcome(d)).toEqual(refusal('missing token'));
  });
});

describe('C3 a bad token', () => {
  const now = () => Math.floor(Date.now() / 1000);

  /** Each is made from the claims of a real sign-in, with one thing wrong. */
  const BAD: Record<string, (good: Record<string, unknown>) => string> = {
    'not a JWT': () => 'rubbish',
    'three parts of rubbish': () => 'a.b.c',
    'a bot token': () => `zkbot_${'x'.repeat(43)}`,
    'another secret': (good) => signToken(good, { secret: 'x'.repeat(40) }),
    'alg none': (good) => signToken(good, { alg: 'none' }),
    'HS512 with our secret': (good) => signToken(good, { alg: 'HS512' }),
    'another issuer': (good) => signToken({ ...good, iss: 'commune' }),
    'no issuer': (good) => signToken({ ...good, iss: undefined }),
    'another audience': (good) => signToken({ ...good, aud: 'somebody-else' }),
    'no audience': (good) => signToken({ ...good, aud: undefined }),
    'the 30-day token of Siri and the widgets': (good) =>
      signToken({ ...good, aud: 'zekktris-intents', exp: now() + 30 * 86_400, upl: true }),
    'expired 5 s ago': (good) => signToken({ ...good, exp: now() - 5 }),
    'expires this very second': (good) => signToken({ ...good, exp: now() }),
    'not valid before a minute from now': (good) => signToken({ ...good, nbf: now() + 60 }),
    'no session id': (good) => signToken({ ...good, sid: undefined }),
    'a session id that is no number': (good) => signToken({ ...good, sid: 'abc' }),
    'a user id that is no number': (good) => signToken({ ...good, sub: 'abc' }),
  };

  it.each(Object.keys(BAD))('%s', async (name) => {
    const userId = await createUser();
    const { sessionId } = await signIn(userId);
    const token = BAD[name]!(claims(userId, sessionId));
    expect(await outcome({ token })).toEqual(refusal('invalid token'));
  });
});

describe('C4 the sign-in behind the token', () => {
  it('is gone', async () => {
    const token = signToken(claims(await createUser(), 12_345n));
    expect(await outcome({ token })).toEqual(refusal('session revoked'));
  });

  it('was revoked', async () => {
    const { token, sessionId } = await signIn(await createUser());
    await sql`UPDATE sessions SET revoked_at = now() WHERE id = ${sessionId}`;
    expect(await outcome({ token })).toEqual(refusal('session revoked'));
  });

  it('has run out, which only matters when the token is renewed', async () => {
    const userId = await createUser();
    const { token, sessionId } = await signIn(userId);
    await sql`UPDATE sessions SET expires_at = now() - interval '1 day' WHERE id = ${sessionId}`;
    await world.connect(userId, { token });
  });
});

describe('C5 the account', () => {
  const HOUR = 3_600_000;

  it.each([
    ['is banned for good', { bannedAt: -HOUR }],
    ['is banned for another hour', { bannedAt: -HOUR, bannedUntil: HOUR }],
    ['was deleted', { deletedAt: -HOUR }],
  ])('%s', async (_name, times) => {
    const { token } = await signIn(await createUserAt(times));
    expect(await outcome({ token })).toEqual(refusal('account unavailable'));
  });

  it.each([
    ['was banned until a second ago', { bannedAt: -HOUR, bannedUntil: -1_000 }],
    ['has the end of a ban but no ban', { bannedUntil: HOUR }],
  ])('%s, so it gets in', async (_name, times) => {
    await world.connect(await createUserAt(times));
  });

  /** Somebody with these columns set to so many ms from now. */
  async function createUserAt(times: Record<string, number>): Promise<bigint> {
    const userId = await createUser();
    const columns = Object.entries(times).map(([name, ms]) => [name, new Date(Date.now() + ms)]);
    await db
      .update(schema.users)
      .set(Object.fromEntries(columns))
      .where(eq(schema.users.id, userId));
    return userId;
  }
});

describe('READY', () => {
  const KEYS = 'session_id user guilds private_channels read_state voice_states features'.split(
    ' ',
  );
  const FEATURES = {
    presence_activity: true,
    zekk_pet: true,
    poke_state: true,
    send_attempts: true,
  };

  /** The four lists come in no particular order, and no app relies on one. */
  const unordered = <T>(rows: T[]) =>
    [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

  const inVoice = (userId: bigint, channelId: bigint, guildId: bigint | null) => ({
    userId: String(userId),
    channelId: String(channelId),
    guildId: guildId && String(guildId),
    sessionId: `voice-${userId}`,
    selfMute: false,
    selfDeaf: false,
  });

  it('D1 has everything about the person and where they are', async () => {
    const { A, E, O, G1, G2, general, voice, dmAE, groupABE } = await createCast();
    // The same names in the table and in READY.
    const profile = {
      emailVerified: true,
      displayName: 'Zoë "Z" 🐾 \\ </script>',
      avatarUrl: '/cdn/1/avatar.webp',
      bannerUrl: '/cdn/2/banner.webp',
      bio: 'line one\nline two\ttab \u007f',
      avatarDecoration: 'nebula',
      customStatus: 'busy',
      customStatusEmoji: '📚',
      isAdmin: true,
      isModerator: true,
      locale: 'nl-NL',
      guildOrder: [String(G2), String(G1)],
      guildFolders: [{ id: 'f1', name: 'Work', color: null, guildIds: [String(G1)] }],
      dmReadReceiptsEnabled: false,
      achievementsPublic: false,
      notifyAchievements: false,
      notifyReactions: false,
      allowDmsFromServerMembers: true,
      publicKey: 'AAAA',
      tagLabel: 'ZEK',
      tagColor: '#3dd7ec',
      staffColor: '#ff0000',
      staffGlow: true,
      showSubscriptionTier: false,
      dateOfBirth: '1990-02-03',
    };
    await db.update(schema.users).set(profile).where(eq(schema.users.id, A));
    // An old app's automatic Away: only that app is told, as `status`. Times are
    // cut to milliseconds, not rounded.
    await sql`
      UPDATE users SET chosen_status = 'idle', chosen_status_auto = true, dob_locked = false,
             custom_status_expires_at = '2027-01-02T03:04:05.678901Z',
             created_at = '2026-01-02T03:04:05.999999Z', updated_at = '2026-01-02T03:04:06Z'
       WHERE id = ${A}`;
    await sql`
      INSERT INTO read_states (user_id, channel_id, last_message_id, mention_count)
      VALUES (${A}, ${general}, ${1234567890123456789n}, 0), (${A}, ${dmAE}, NULL, 3)`;
    await joinVoice(O, voice, G1);
    await joinVoice(E, dmAE, null);

    const { d } = (await world.connect(A)).events('READY')[0]!;

    expect(Object.keys(d).sort()).toEqual([...KEYS].sort());
    if (Object.keys(d).join() !== KEYS.join()) console.log('READY orders its keys unlike Node');
    expect(d.session_id).toMatch(/^[\w-]{21}$/);
    expect(d.user).toEqual({
      id: String(A),
      email: `u-${A}@test.local`,
      username: `u_${A}`,
      ...profile,
      status: 'idle',
      chosenStatus: 'online',
      effectiveStatus: 'offline',
      customStatusExpiresAt: '2027-01-02T03:04:05.678Z',
      canChangeDob: true,
      createdAt: '2026-01-02T03:04:05.999Z',
      updatedAt: '2026-01-02T03:04:06.000Z',
    });
    const ids = (...list: bigint[]) => unordered(list.map((id) => ({ id: String(id) })));
    expect(unordered(d.guilds)).toEqual(ids(G1, G2));
    expect(unordered(d.private_channels)).toEqual(ids(dmAE, groupABE));
    expect(unordered(d.read_state)).toEqual(
      unordered([
        { channelId: String(general), lastMessageId: '1234567890123456789', mentionCount: 0 },
        { channelId: String(dmAE), lastMessageId: null, mentionCount: 3 },
      ]),
    );
    expect(unordered(d.voice_states)).toEqual(
      unordered([inVoice(O, voice, G1), inVoice(E, dmAE, null)]),
    );
  });

  it('D2 names the features apps may use', async () => {
    const client = await world.connect(await createUser());
    expect(client.events('READY')[0]!.d.features).toEqual(FEATURES);
  });

  it("D3 doesn't tell who is in a room one can't see", async () => {
    const { A, B, C, E, O, G1, staff, voice, groupABE } = await createCast();
    const vault = await addChannel(G1, 'guild_voice', { parentId: staff });
    await joinVoice(O, vault, G1);
    await joinVoice(C, voice, G1);
    await joinVoice(E, groupABE, null);

    const seenBy = async (userId: bigint) =>
      unordered((await world.connect(userId)).events('READY')[0]!.d.voice_states);
    const everybodySees = [inVoice(C, voice, G1), inVoice(E, groupABE, null)];
    expect(await seenBy(B)).toEqual(unordered(everybodySees));
    expect(await seenBy(A)).toEqual(unordered([inVoice(O, vault, G1), ...everybodySees]));
  });

  it("D3 has no read state of a channel one can't see", async () => {
    const { A, B, staff } = await createCast();
    for (const user of [A, B]) {
      await sql`INSERT INTO read_states (user_id, channel_id, last_message_id) VALUES (${user}, ${staff}, 7)`;
    }
    const readBy = async (userId: bigint) =>
      (await world.connect(userId)).events('READY')[0]!.d.read_state;
    expect(await readBy(A)).toEqual([
      { channelId: String(staff), lastMessageId: '7', mentionCount: 0 },
    ]);
    expect(await readBy(B)).toEqual([]);
  });

  it('D4 has empty lists for a new account, not null', async () => {
    const client = await world.connect(await createUser());
    expect(client.events('READY')[0]!.d).toMatchObject({
      guilds: [],
      private_channels: [],
      read_state: [],
      voice_states: [],
    });
  });
});
