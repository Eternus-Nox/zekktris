/**
 * J: the status dot, and who hears of it. The cases of
 * test/multi-device-presence.integration.test.ts are in here too.
 */
import { isDeepStrictEqual } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  ACK,
  activity,
  addRelationship,
  type Client,
  createCast,
  createUser,
  eventually,
  type InUse,
  INVALID_SESSION,
  signIn,
  sql,
  TARGET,
  useWorld,
  type World,
} from './rig';

/** Apps from before a device said whether it is in use. The first two set Away
 *  by themselves after some idle minutes, the others never did. */
const OLD_IPHONE = { device: 'ios', active: null } as const;
const OLD_DESKTOP = { device: 'desktop', active: null } as const;
const OLD_ANDROID = { device: 'android', active: null } as const;
const OLD_TAB = { device: 'web', active: null } as const;

interface Row {
  /** What everybody sees, but for invisible. */
  status: string;
  /** What they picked. */
  pick: string;
  /** Nobody picked that, an old app set it by itself. */
  auto: boolean;
}
const ONLINE: Row = { status: 'online', pick: 'online', auto: false };
const OFFLINE: Row = { status: 'offline', pick: 'online', auto: false };
const INVISIBLE: Row = { status: 'invisible', pick: 'invisible', auto: false };
/** By an old app itself, and the dot follows the other devices meanwhile. */
const AWAY: Row = { status: 'idle', pick: 'idle', auto: true };
const AWAY_BUT_ONLINE: Row = { ...AWAY, status: 'online' };

async function row(user: bigint): Promise<Row> {
  const [found] = await sql<Row[]>`
    SELECT status, chosen_status AS pick, chosen_status_auto AS auto FROM users WHERE id = ${user}`;
  return { ...found! };
}

/** Waits until `probe` returns this. If it never does, shows what it returned. */
async function expectSoon<T>(probe: () => T | Promise<T>, expected: T, ms = 10_000): Promise<void> {
  let last: T | undefined;
  const isThere = async () => isDeepStrictEqual((last = await probe()), expected);
  await eventually('it', isThere, ms).catch(() => expect(last).toEqual(expected));
}

const withoutRepeats = (list: string[]) => list.filter((each, i) => each !== list[i - 1]).join(' ');

/** The statuses an app was told of somebody, one after the other. A repeat
 *  changes nothing on screen: Node says an unchanged status again when they
 *  connect, Rust doesn't. */
const dots = (app: Client, user: bigint) =>
  withoutRepeats(app.events('PRESENCE_UPDATE', { user_id: user }).map(({ d }) => d.status));

/** What an app was told of its own person, as status/pick: its own dot and its
 *  status menu go by these. */
const own = (app: Client) =>
  withoutRepeats(
    app
      .events('PRESENCE_UPDATE', (d) => 'chosen_status' in d)
      .map(({ d }) => `${d.status}/${d.chosen_status}`),
  );
const ownNow = (app: Client) => own(app).split(' ').at(-1);

const setActive = (app: Client, active: InUse) => app.send({ op: 3, d: activity(active) });

const presenceKey = (user: bigint) => `zekktris:presence:u:${user}`;

/** What the gateway says in Redis about somebody's devices, without the times:
 *  `l` of them, `a` in use, `w` away, `g` old apps that may have set Away, and
 *  so on. */
function devices(world: World, user: bigint): Record<string, number> | null {
  const [entry] = Object.values(world.redis.hash(presenceKey(user)));
  if (!entry) return null;
  const { t: _t, c: _c, ...counts } = JSON.parse(entry);
  return counts;
}

const LAST_SEEN = '2026-01-02T03:04:05.000Z';
const lastSeenIsUntouched = async (user: bigint) =>
  (await sql`SELECT 1 FROM users WHERE id = ${user} AND last_seen_at = ${LAST_SEEN}`).length > 0;

/** A new person, and friend of this one. */
async function friendOf(friend: bigint): Promise<bigint> {
  const user = await createUser();
  await addRelationship(user, friend, 'friend');
  await addRelationship(friend, user, 'friend');
  return user;
}

/** Somebody, and a friend who is online and sees their dot. */
async function withFriend(world: World) {
  const friend = await world.connect(await createUser());
  return { user: await friendOf(friend.user!), friend };
}

describe.concurrent('presence', () => {
  const CLOSE_GRACE_MS = 800;
  const VOICE_GRACE_MS = 2_500;
  const world = useWorld({
    sideBySide: true,
    seams: {
      closeGraceMs: CLOSE_GRACE_MS,
      voiceGraceMs: VOICE_GRACE_MS,
      resumeWindowMs: 3_000,
      bootGraceMs: 0,
    },
  });
  beforeAll(async () => {
    await world.startApi();
  });

  /** What was just seen took its time: `ms`, give or take a timer. */
  const expectWait = (since: number, ms: number) =>
    expect(Date.now() - since).toBeGreaterThan(0.9 * ms);

  async function patchStatus(app: { token: string }, body: object, userAgent = 'Zekktris/412') {
    const api = await world.startApi();
    const headers = { 'user-agent': userAgent };
    const answer = await api.request('PATCH', '/users/@me', { token: app.token, body, headers });
    if (answer.status !== 200) return answer.status;
    const { status, chosenStatus, effectiveStatus } = answer.body.user;
    return { status, chosenStatus, effectiveStatus };
  }
  /** Somebody chooses a status in a current app. */
  const pick = (app: { token: string }, status: string) =>
    patchStatus(app, { status, statusSource: 'manual' });
  const apiHasTold = (user: bigint) =>
    eventually('the word of the API on the bus', () =>
      world.bus.sent('PRESENCE_UPDATE').some(({ d }) => d.user_id === String(user)),
    );
  /** An old app sets one. It doesn't say whether somebody chose it. */
  const setByOldApp = (app: { token: string }, status: string, userAgent?: string) =>
    patchStatus(app, { status }, userAgent);

  describe('devices come and go', () => {
    it('J2 the dot follows the device in use, and goes out after the grace', async () => {
      const { user, friend } = await withFriend(world);
      const mac = await world.connect(user, { active: 'away' });
      await expectSoon(() => dots(friend, user), 'idle');
      const phone = await world.connect(user, { device: 'ios' });
      await expectSoon(() => dots(friend, user), 'idle online');
      setActive(phone, false);
      await expectSoon(() => dots(friend, user), 'idle online idle');
      setActive(phone, true);
      await expectSoon(() => dots(friend, user), 'idle online idle online');

      const phoneLeft = Date.now();
      phone.close();
      await expectSoon(() => dots(friend, user), 'idle online idle online idle');
      expectWait(phoneLeft, CLOSE_GRACE_MS);
      const macWasTold = 'idle/online online/online idle/online online/online idle/online';
      await expectSoon(() => own(mac), macWasTold);

      const macLeft = Date.now();
      mac.close();
      await expectSoon(() => dots(friend, user), 'idle online idle online idle offline');
      expectWait(macLeft, CLOSE_GRACE_MS);
      expect(await row(user)).toEqual(OFFLINE);
      // Whether they are still in a call is another question, and still open.
      expect(devices(world, user)).toEqual({ l: 1, a: 0, h: 1 });
      const stamped = await sql`
        SELECT 1 FROM users WHERE id = ${user} AND last_seen_at >= ${new Date(macLeft).toISOString()}`;
      expect(stamped).toHaveLength(1);
    });

    it('J2 a phone in a pocket is connected, and its owner offline', async () => {
      const { user, friend } = await withFriend(world);
      await sql`UPDATE users SET last_seen_at = ${LAST_SEEN} WHERE id = ${user}`;
      const phone = await world.connect(user, { device: 'ios', active: false });
      expect(own(phone)).toBe('offline/online');
      expect(await row(user)).toEqual(OFFLINE);
      expect(devices(world, user)).toEqual({ l: 1, a: 0 });
      expect(await lastSeenIsUntouched(user)).toBe(true);

      setActive(phone, true);
      await expectSoon(() => dots(friend, user), 'online');
      const locked = Date.now();
      setActive(phone, false);
      await expectSoon(() => dots(friend, user), 'online offline');
      expectWait(locked, CLOSE_GRACE_MS);
      expect(await lastSeenIsUntouched(user)).toBe(false);
      await sql`UPDATE users SET last_seen_at = ${LAST_SEEN} WHERE id = ${user}`;
      phone.drop();
      const woken = await world.resume(phone, { active: false });
      await world.fence(friend, woken);
      expect(dots(friend, user)).toBe('online offline');
      expect(await lastSeenIsUntouched(user)).toBe(true);
    });

    it('J2 two that leave together go like one', async () => {
      const { user, friend } = await withFriend(world);
      const [phone, mac] = [await world.connect(user), await world.connect(user)];
      const left = Date.now();
      phone.close();
      mac.close();
      await expectSoon(() => dots(friend, user), 'online offline');
      expectWait(left, CLOSE_GRACE_MS);
    });

    it('J6 coming back in time changes nothing for others', async () => {
      const { user, friend } = await withFriend(world);
      const first = await world.connect(user);
      first.drop();
      const resumed = await world.resume(first);
      resumed.close();
      const reloaded = await world.connect(user);
      // They themselves are told each time.
      for (const app of [first, resumed, reloaded]) {
        const [toldLast] = app.events('PRESENCE_UPDATE', { guild_id: null }).slice(-1);
        expect(toldLast!.d).toMatchObject({ user_id: String(user), chosen_status: 'online' });
      }

      // Somebody else leaves for good. When the friend hears of that, everything
      // that could have been waiting for this person is over.
      const other = await friendOf(friend.user!);
      (await world.connect(other)).drop();
      await expectSoon(() => dots(friend, other), 'online offline');
      await world.fence(friend);
      expect(dots(friend, user)).toBe('online');
    });

    it('J6 everybody who may see them hears of a change, for each server and without one', async () => {
      const cast = await createCast();
      const { A, G1, G2 } = cast;
      const everybody = ['O', 'B', 'C', 'D', 'E', 'X'] as const;
      const connected = everybody.map(async (name) => [name, await world.connect(cast[name])]);
      const apps: Record<string, Client> = Object.fromEntries(await Promise.all(connected));
      /** The servers each of them was told this for. */
      const told = (status: string) =>
        everybody.map((name) => {
          const events = apps[name]!.events('PRESENCE_UPDATE', { user_id: A, status });
          return [name, new Set(events.map(({ d }) => d.guild_id))];
        });
      const expected = [
        ['O', new Set([`${G1}`])],
        ['B', new Set([`${G1}`, `${G2}`, null])],
        ['C', new Set([`${G1}`])],
        ['D', new Set([null])],
        ['E', new Set([null])],
        ['X', new Set()],
      ];
      // A phone goes by the person alone, so for that it needn't be each server.
      const phone = await world.connect(cast.C, { device: 'ios' });
      const app = await world.connect(A);
      await expectSoon(() => told('online'), expected);
      setActive(app, 'away');
      await expectSoon(() => told('idle'), expected);
      app.close();
      await expectSoon(() => told('offline'), expected);
      await expectSoon(() => dots(phone, A), 'online idle offline');
    });

    it('an app that says nothing of its device counts as in use', async () => {
      const { user, friend } = await withFriend(world);
      await world.connect(user, { active: 'away' });
      const old = await world.connect(user, OLD_IPHONE);
      await expectSoon(() => dots(friend, user), 'idle online');
      old.close();
      await expectSoon(() => dots(friend, user), 'idle online idle');
    });

    it('RESUME tells how the device is now, or else it is as it was', async () => {
      const { user, friend } = await withFriend(world);
      const first = await world.connect(user);
      first.drop();
      const second = await world.resume(first, { active: 'away' });
      // So long the first one counts on.
      await expectSoon(() => own(second), 'online/online idle/online');
      second.drop();
      const third = await world.resume(second, { active: null });
      expect(ownNow(third)).toBe('idle/online');
      await world.fence(friend);
      expect(dots(friend, user)).toBe('online idle');
    });

    it.each(['cuts the line', 'keeps it'])(
      'RESUME goes by the last word, also one that didn’t count yet: it %s',
      async (how) => {
        const { user, friend } = await withFriend(world);
        const first = await world.connect(user);
        const said = Date.now();
        setActive(first, 'away');
        await world.fence(first);
        if (how === 'cuts the line') first.drop();
        const second = await world.resume(first, { active: null });
        await expectSoon(() => own(second), 'online/online idle/online');
        expectWait(said, CLOSE_GRACE_MS);
        await world.fence(friend);
        expect(dots(friend, user)).toBe('online idle');
      },
    );

    it('closing a browser tab ends that sign-in and leaves the phone alone', async () => {
      const { user, friend } = await withFriend(world);
      const { token, refreshToken } = await signIn(user);
      const phone = await world.connect(user);
      const browser = await world.connect(user, { token, active: false });
      const api = await world.startApi();
      const answer = await api.request('POST', '/auth/disconnect-beacon', {
        headers: { cookie: `zekktris_refresh=${refreshToken}` },
      });
      expect(answer.status).toBe(204);
      expect(await browser.end()).toEqual({ code: 1000, reason: 'page hide beacon' });
      await expectSoon(() => devices(world, user), { l: 1, a: 1, r: 1 });
      await world.fence(phone, friend);
      expect(dots(friend, user)).toBe('online');
    });
  });

  describe('J7 op 3', () => {
    it('before IDENTIFY counts for nothing', async () => {
      const { user, friend } = await withFriend(world);
      const app = await world.open();
      setActive(app, false);
      app.identify((await signIn(user)).token, null);
      await expectSoon(() => dots(friend, user), 'online');
      expect(devices(world, user)).toEqual({ l: 1, a: 1, r: 1 });
    });

    it('that says nothing new or makes no sense is ignored', async () => {
      const { user, friend } = await withFriend(world);
      const app = await world.connect(user);
      setActive(app, true);
      for (const active of [undefined, null, 'no', 0, {}]) {
        app.send({ op: 3, d: { active, away: true } });
      }
      for (const d of [undefined, null, 'idle', [], { away: true }]) app.send({ op: 3, d });
      app.heartbeat();
      await app.until('an ack', () => app.frames.some((frame) => frame.text === ACK));
      // Then something that does count, to be sure that all of that has passed.
      setActive(friend, 'away');
      await expectSoon(() => own(friend), 'online/online idle/online');
      await world.fence(friend);
      expect(dots(friend, user)).toBe('online');
    });

    it('means away only with `away: true`, and only if not in use', async () => {
      const said = [
        [{ active: false, away: true }, { l: 1, a: 0, w: 1 }],
        [{ active: false, away: false }, { l: 1, a: 0 }],
        [{ active: false, away: 'yes' }, { l: 1, a: 0 }],
        [{ active: false, away: null }, { l: 1, a: 0 }],
        [{ active: true, away: true }, { l: 1, a: 1, r: 1 }],
      ] as const;
      for (const [d, counts] of said) {
        const user = await createUser();
        // Each of them is something else than before.
        const before = 'w' in counts ? false : 'away';
        const app = await world.connect(user, { active: 'a' in d && d.active ? 'away' : true });
        if (!d.active) setActive(app, before);
        app.send({ op: 3, d });
        await expectSoon(() => devices(world, user), { ...counts });
      }
    });

    it('counts at once if it is more than before, and after the grace if it is less', async () => {
      const { user, friend } = await withFriend(world);
      const app = await world.connect(user, { active: 'away' });
      setActive(friend, 'away'); // a moment before
      await world.fence(friend);
      setActive(app, true);
      await expectSoon(() => dots(friend, user), 'idle online');
      expect(own(friend)).toBe('online/online');
      await expectSoon(() => own(friend), 'online/online idle/online');

      const sent = Date.now();
      setActive(app, false);
      await expectSoon(() => dots(friend, user), 'idle online offline');
      expectWait(sent, CLOSE_GRACE_MS);
    });

    it('counts for nothing if it is taken back in time, however often', async () => {
      const { user, friend } = await withFriend(world);
      const app = await world.connect(user);
      for (let i = 0; i < 10; i++) setActive(app, i % 2 === 1 || (i % 4 === 0 && 'away'));
      await world.fence(app);
      // The friend's app says so a little later and leaves it at that: when it
      // counts, this is over.
      setActive(friend, 'away');
      await expectSoon(() => own(friend), 'online/online idle/online');
      await world.fence(app, friend);
      expect(dots(friend, user)).toBe('online');
    });

    it('waits anew only for something else', async () => {
      const { user, friend } = await withFriend(world);
      const app = await world.connect(user);
      const sent = Date.now();
      setActive(app, 'away');
      await new Promise((resolve) => setTimeout(resolve, 0.55 * CLOSE_GRACE_MS));
      setActive(friend, 'away');
      await new Promise((resolve) => setTimeout(resolve, 0.35 * CLOSE_GRACE_MS));
      setActive(app, 'away');
      await expectSoon(() => dots(friend, user), 'online idle');
      expectWait(sent, CLOSE_GRACE_MS);
      // Repeating it began no new wait: the friend's own one, begun in between, ends last.
      await expectSoon(() => own(friend), 'online/online idle/online');
      const idle = friend.events('PRESENCE_UPDATE', (d) => d.status === 'idle');
      expect(idle[0]!.d.user_id).toBe(String(user));
    });
  });

  describe('a picked status', () => {
    it.each([
      { pick: 'online', auto: false, status: 'online', chosenStatus: 'online', told: 'online' },
      { pick: 'idle', auto: false, status: 'idle', chosenStatus: 'idle', told: 'idle' },
      { pick: 'dnd', auto: false, status: 'dnd', chosenStatus: 'dnd', told: 'dnd' },
      {
        pick: 'invisible',
        auto: false,
        status: 'invisible',
        chosenStatus: 'invisible',
        told: 'offline',
      },
      // `status` is for old apps, and one of them set this.
      { pick: 'idle', auto: true, status: 'idle', chosenStatus: 'online', told: 'online' },
    ])(
      'is in READY and in the frame behind it: $pick, by an old app itself: $auto',
      async ({ pick, auto, status, chosenStatus, told }) => {
        const user = await createUser();
        await sql`
          UPDATE users SET chosen_status = ${pick}, chosen_status_auto = ${auto} WHERE id = ${user}`;
        const app = await world.connect(user);
        expect(app.events('READY')[0]!.d.user).toMatchObject({ status, chosenStatus });
        expect(app.events('PRESENCE_UPDATE', { guild_id: null }).at(-1)!.d).toEqual({
          user_id: String(user),
          status: told,
          guild_id: null,
          chosen_status: chosenStatus,
        });
      },
    );

    it('J4 reaches the other devices, and others hear only what they may', async () => {
      const { user, friend } = await withFriend(world);
      const [phone, mac] = [await world.connect(user), await world.connect(user)];
      await pick(phone, 'invisible');
      await expectSoon(() => own(phone), 'online/online offline/invisible');
      await expectSoon(() => own(mac), 'online/online offline/invisible');
      await expectSoon(() => dots(friend, user), 'online offline');
      for (const { d } of friend.events('PRESENCE_UPDATE', { user_id: user })) {
        expect(Object.keys(d).sort()).toEqual(['guild_id', 'status', 'user_id']);
      }
    });

    it('J4 is in the answer of the API, with what everybody sees', async () => {
      const app = await world.connect(await createUser(), { active: 'away' });
      let told = 'idle/online';
      for (const [picked, seen, now] of [
        ['idle', 'idle', 'idle/idle'],
        ['online', 'idle', 'idle/online'],
        ['invisible', 'invisible', 'offline/invisible'],
      ] as const) {
        const answer = { status: picked, chosenStatus: picked, effectiveStatus: seen };
        expect(await pick(app, picked)).toEqual(answer);
        told += ` ${now}`;
        await expectSoon(() => own(app), told);
      }
      expect(await pick(app, 'offline')).toBe(400);
      expect(await patchStatus(app, { status: 'idle', statusSource: 'robot' })).toBe(400);
    });

    it.each(['dnd', 'idle'])('%s stays as long as a device is there', async (picked) => {
      const { user, friend } = await withFriend(world);
      const app = await world.connect(user);
      await pick(app, picked);
      await expectSoon(() => dots(friend, user), `online ${picked}`);
      setActive(app, 'away');
      await expectSoon(() => devices(world, user), { l: 1, a: 0, w: 1 });
      setActive(app, true);
      await expectSoon(() => devices(world, user), { l: 1, a: 1, r: 1 });
      await world.fence(friend);
      expect(dots(friend, user)).toBe(`online ${picked}`);
      setActive(app, false);
      await expectSoon(() => dots(friend, user), `online ${picked} offline`);
      expect(await row(user)).toEqual({ status: 'offline', pick: picked, auto: false });
      setActive(app, true);
      await expectSoon(() => dots(friend, user), `online ${picked} offline ${picked}`);
      app.close();
      await expectSoon(() => dots(friend, user), `online ${picked} offline ${picked} offline`);
      const again = await world.connect(user);
      await expectSoon(() => ownNow(again), `${picked}/${picked}`);
    });

    it('J5 Invisible is that: they come, idle, return and go, and nobody hears a thing', async () => {
      const { A, O, B, C, D, E } = await createCast();
      await sql`
        UPDATE users SET chosen_status = 'invisible', last_seen_at = ${LAST_SEEN} WHERE id = ${A}`;
      const [b, ...others] = await Promise.all([B, C, O, D, E].map((user) => world.connect(user)));

      const mac = await world.connect(A, { active: 'away' });
      const phone = await world.connect(A);
      setActive(phone, false);
      await expectSoon(() => devices(world, A), { l: 2, a: 0, w: 1 });
      phone.drop();
      const again = await world.resume(phone);
      for (const app of [mac, phone, again]) expect(own(app)).toBe('offline/invisible');
      again.close();
      mac.close();
      await expectSoon(() => devices(world, A), null);

      // Something of B's that they do hear, to be sure that all of A's has passed.
      setActive(b!, 'away');
      await others[0]!.event('PRESENCE_UPDATE', { user_id: B, status: 'idle' });
      await world.fence(b!, ...others);
      for (const other of [b!, ...others]) {
        expect(other.events('PRESENCE_UPDATE', { user_id: A })).toEqual([]);
      }
      expect(await row(A)).toEqual(INVISIBLE);
      expect(await lastSeenIsUntouched(A)).toBe(true);
    });

    it('J5 whoever turns Invisible was last seen at that moment, like whoever leaves', async () => {
      const user = await createUser();
      const app = await world.connect(user);
      const before = new Date().toISOString();
      await pick(app, 'invisible');
      const seen = sql`SELECT 1 FROM users WHERE id = ${user} AND last_seen_at >= ${before}`;
      expect(await seen).toHaveLength(1);
    });

    it.each([
      ['Away', OFFLINE, { status: 'offline', pick: 'idle', auto: false }],
      ['Invisible', OFFLINE, INVISIBLE],
      ['Online after Invisible', INVISIBLE, OFFLINE],
    ])('%s, with nothing connected, is told to nobody', async (_name, before, after) => {
      const { user, friend } = await withFriend(world);
      await sql`
        UPDATE users SET status = ${before.status}, chosen_status = ${before.pick},
               last_seen_at = ${LAST_SEEN}
         WHERE id = ${user}`;
      expect(await pick(await signIn(user), after.pick)).toEqual({
        status: after.pick,
        chosenStatus: after.pick,
        effectiveStatus: after.status,
      });
      expect(await row(user)).toEqual(after);
      expect(await lastSeenIsUntouched(user)).toBe(true);
      await apiHasTold(user);
      await world.fence(friend);
      expect(dots(friend, user)).toBe('');
    });
  });

  describe('Away, set by an old app itself', () => {
    /** Somebody with an old iPhone and another device. The iPhone comes first: a
     *  new session of an old app ends such an Away, and with the second device
     *  up, the gateway is done with that. */
    async function withOldIphone(options: { active: InUse; device?: 'android' }) {
      const { user, friend } = await withFriend(world);
      const iphone = await world.connect(user, OLD_IPHONE);
      return { user, friend, iphone, mac: await world.connect(user, options) };
    }

    it('ends when the last device leaves', async () => {
      const { user, friend, iphone, mac } = await withOldIphone({ active: 'away' });
      expect(await setByOldApp(iphone, 'idle')).toEqual({
        status: 'idle', // what it sent, or it would send it again and again
        chosenStatus: 'online',
        effectiveStatus: 'idle',
      });
      expect(await row(user)).toEqual(AWAY);
      iphone.drop();
      mac.drop();
      await expectSoon(() => row(user), OFFLINE);
      const app = await world.connect(user);
      await expectSoon(() => dots(friend, user), 'online idle offline online');
      await expectSoon(() => ownNow(app), 'online/online');
    });

    it('ends once the old app is gone for good while another device is in use', async () => {
      const { user, iphone, mac } = await withOldIphone({ active: false });
      await setByOldApp(iphone, 'idle');
      expect(await row(user)).toEqual(AWAY); // the iPhone is there, if not in use
      iphone.drop();
      // It may be on its way back.
      await expectSoon(() => devices(world, user), { l: 1, a: 0, g: 1 });
      await expectSoon(() => row(user), { ...AWAY, status: 'offline' });
      setActive(mac, true);
      await expectSoon(() => row(user), AWAY_BUT_ONLINE);
      await expectSoon(() => row(user), ONLINE);
    });

    it('stays as long as nothing is in use', async () => {
      const { user, iphone } = await withOldIphone({ active: 'away' });
      await setByOldApp(iphone, 'idle');
      iphone.drop();
      await expectSoon(() => devices(world, user), { l: 1, a: 0, w: 1 });
      const laptop = await world.connect(user, { active: false });
      expect(await row(user)).toEqual(AWAY);
      setActive(laptop, true);
      await expectSoon(() => row(user), ONLINE);
    });

    it('stays while the old app may be on its way from another gateway', async () => {
      const { user, friend } = await withFriend(world);
      await sql`
        UPDATE users SET chosen_status = 'idle', chosen_status_auto = true WHERE id = ${user}`;
      const left = JSON.stringify({ l: 0, a: 0, g: 1, t: Date.now() });
      world.redis.call('HSET', presenceKey(user), 'another gateway', left);
      await world.connect(user);
      await expectSoon(() => dots(friend, user), 'online');
      expect(await row(user)).toEqual(AWAY_BUT_ONLINE);
    });

    it('leaves the dot to the devices that say how they are', async () => {
      const { user, friend, iphone, mac } = await withOldIphone({ active: true });
      expect(await setByOldApp(iphone, 'idle')).toEqual({
        status: 'idle',
        chosenStatus: 'online',
        effectiveStatus: 'online',
      });
      expect(await row(user)).toEqual(AWAY_BUT_ONLINE);
      setActive(mac, 'away');
      await expectSoon(() => own(mac), 'online/online idle/online');
      await setByOldApp(iphone, 'idle');
      expect(await row(user)).toEqual(AWAY);
      setActive(mac, true);
      await expectSoon(() => own(mac), 'online/online idle/online online/online');
      expect(await row(user)).toEqual(AWAY_BUT_ONLINE);
      await expectSoon(() => dots(friend, user), 'online idle online');
    });

    it('says nothing about old apps that never did this', async () => {
      const { user, friend, iphone } = await withOldIphone(OLD_ANDROID);
      await setByOldApp(iphone, 'idle');
      await world.connect(user, OLD_TAB); // nor does their new session end it
      expect(await row(user)).toEqual(AWAY_BUT_ONLINE);
      iphone.drop();
      await expectSoon(() => row(user), ONLINE);
      await world.fence(friend);
      expect(dots(friend, user)).toBe('online');
    });

    it('ends with a new session of the old app, not when it reconnects', async () => {
      const { user, iphone, mac } = await withOldIphone({ active: 'away' });
      await setByOldApp(iphone, 'idle');
      iphone.drop();
      const resumed = await world.resume(iphone, { active: null });
      expect(await row(user)).toEqual(AWAY);
      resumed.drop();
      const restarted = await world.connect(user, OLD_IPHONE);
      await expectSoon(() => row(user), ONLINE);

      // However long it was gone.
      await world.resume(mac, { active: 'away' }); // now the gateway is done with that
      await setByOldApp(restarted, 'idle');
      restarted.drop();
      await expectSoon(() => devices(world, user), { l: 1, a: 0, w: 1 });
      expect(await row(user)).toEqual(AWAY);
      await world.connect(user, OLD_IPHONE);
      await expectSoon(() => row(user), ONLINE);
    });

    it('stays when the old app has to IDENTIFY because its RESUME was refused', async () => {
      const { user, iphone } = await withOldIphone({ active: 'away' });
      await setByOldApp(iphone, 'idle');
      iphone.drop();
      await identifyAfterRefusal(world, user, iphone.token);
      expect(await row(user)).toEqual(AWAY);
    });

    it('stays when Online is picked in a current app, and ends when the old one is used', async () => {
      const { user, iphone, mac } = await withOldIphone({ active: true });
      await setByOldApp(iphone, 'idle');
      const answer = { chosenStatus: 'online', effectiveStatus: 'online' };
      expect(await pick(mac, 'online')).toMatchObject(answer);
      expect(await row(user)).toEqual(AWAY_BUT_ONLINE);
      await setByOldApp(iphone, 'online');
      expect(await row(user)).toEqual(ONLINE);
    });

    it('is a pick if another status was picked elsewhere', async () => {
      const PICKED: Row = { status: 'idle', pick: 'idle', auto: false };
      const { user, iphone, mac } = await withOldIphone({ active: true });
      await pick(mac, 'idle');
      await setByOldApp(iphone, 'idle');
      expect(await row(user)).toEqual(PICKED);
      iphone.drop();
      await expectSoon(() => devices(world, user), { l: 1, a: 1, r: 1 });
      await world.resume(mac);
      expect(await row(user)).toEqual(PICKED);
      await pick(mac, 'dnd');
      await setByOldApp(iphone, 'idle');
      expect(await row(user)).toEqual(PICKED);
    });

    it('gives way to a pick', async () => {
      const { user, iphone, mac } = await withOldIphone({ active: true });
      const picks = ['idle', 'dnd', 'invisible'].map((status) => [mac, pick, status] as const);
      const onOldApp = ['dnd', 'invisible'].map((status) => [iphone, setByOldApp, status] as const);
      for (const [app, set, status] of [...picks, ...onOldApp]) {
        await setByOldApp(iphone, 'online');
        await setByOldApp(iphone, 'idle');
        expect(await row(user)).toEqual(AWAY_BUT_ONLINE);
        await set(app, status);
        expect(await row(user)).toEqual({ status, pick: status, auto: false });
      }
    });

    const MOZILLA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko)';
    it.each([
      ['an old iPhone', OLD_IPHONE, 'Zekktris/412 CFNetwork/1568.100.1 Darwin/24.0.0', true],
      ['the old desktop app', OLD_DESKTOP, `${MOZILLA} Electron/37.2.0 Safari/537.36`, true],
      ['an old Android phone', OLD_ANDROID, 'ktor-client', false],
      ['an old browser tab', OLD_TAB, `${MOZILLA} Chrome/141.0.0.0 Safari/537.36`, false],
    ])('or a pick, if it comes from %s?', async (_name, options, userAgent, auto) => {
      const user = await createUser();
      const old = await world.connect(user, options);
      await world.connect(user, { active: 'away' });
      await setByOldApp(old, 'idle', userAgent);
      expect(await row(user)).toEqual({ ...AWAY, auto });
    });

    it.each([
      ['offline', ''],
      ['online', 'offline'], // left by a crash
    ])('ends at once if nothing is connected and the row said %s', async (status, told) => {
      const { user, friend } = await withFriend(world);
      await sql`UPDATE users SET status = ${status} WHERE id = ${user}`;
      expect(await setByOldApp(await signIn(user), 'idle')).toEqual({
        status: 'idle',
        chosenStatus: 'online',
        effectiveStatus: 'offline',
      });
      expect(await row(user)).toEqual(OFFLINE);
      await apiHasTold(user);
      await world.fence(friend);
      await expectSoon(() => dots(friend, user), told);
    });
  });
});

/** An old iPhone comes back after a restart: the gateway doesn't know its session
 *  any more, and it signs in again on the same socket. */
async function identifyAfterRefusal(world: World, user: bigint, token: string): Promise<void> {
  const app = await world.open(OLD_IPHONE);
  app.resume(token, 'x'.repeat(21), 1, null);
  await app.until('INVALID_SESSION', () => app.frames[1]?.text === INVALID_SESSION);
  app.identify(token, null);
  await app.event('PRESENCE_UPDATE', { user_id: user, guild_id: null });
}

describe('presence in Redis', () => {
  const world = useWorld({ seams: { closeGraceMs: 100 } });

  it('J1 has an entry of the gateway for everybody who is online', async () => {
    const [user, other] = [await createUser(), await createUser()];
    const from = Date.now();
    await world.connect(user);
    await world.connect(other);
    const entries = Object.entries(world.redis.hash(presenceKey(user)));
    const expiresIn = world.redis.call('PTTL', presenceKey(user));
    const now = Date.now();

    expect(entries).toHaveLength(1);
    const [name, entry] = entries[0]!;
    expect(name).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    expect(Object.keys(world.redis.hash(presenceKey(other)))).toEqual([name]);
    const { t, ...counts } = JSON.parse(entry);
    expect(counts).toEqual({ l: 1, a: 1, r: 1 });
    expect(t).toBeGreaterThanOrEqual(from);
    expect(t).toBeLessThanOrEqual(now);
    expect(expiresIn).toBeGreaterThanOrEqual(90_000 - (now - from));
    expect(expiresIn).toBeLessThanOrEqual(90_000);
  });

  it('J1 has another name for the gateway after a restart', async () => {
    const user = await createUser();
    const names = () => Object.keys(world.redis.hash(presenceKey(user)));
    await world.connect(user);
    const [before] = names();
    await world.target.stop();
    await world.startTarget();
    await world.connect(user);
    // What the last one left may still be there.
    expect(names().filter((name) => name !== before)).toHaveLength(1);
  });

  it.each([
    ['in use', {}, { l: 1, a: 1, r: 1 }, {}],
    ['away', { active: 'away' }, { l: 1, a: 0, w: 1 }, {}],
    ['not there', { active: false }, { l: 1, a: 0 }, {}],
    ['an old iPhone', OLD_IPHONE, { l: 1, a: 1, g: 1 }, { g: 1 }],
    ['the old desktop app', OLD_DESKTOP, { l: 1, a: 1, g: 1 }, { g: 1 }],
    ['an old Android phone', OLD_ANDROID, { l: 1, a: 1, r: 1 }, {}],
    ['an old browser tab', OLD_TAB, { l: 1, a: 1, r: 1 }, {}],
  ] as const)('J3 says what a device is, and that it left: %s', async (_name, options, here, g) => {
    const user = await createUser();
    const app = await world.connect(user, options);
    expect(devices(world, user)).toEqual(here);
    const left = Date.now();
    app.close();
    await expectSoon(() => devices(world, user), { l: 1, a: 0, h: 1, ...g });
    if (TARGET === 'rust') {
      // And when: the API ends a call by that. Node, which does so itself, doesn't
      // write it.
      const [entry] = Object.values(world.redis.hash(presenceKey(user)));
      const { c } = JSON.parse(entry!);
      expect(c).toBeGreaterThanOrEqual(left);
      expect(c).toBeLessThanOrEqual(Date.now());
    }
  });

  it('J3 adds up the devices', async () => {
    const user = await createUser();
    const some = [{}, { active: 'away' }, { active: false }, OLD_IPHONE, OLD_ANDROID] as const;
    for (const options of some) await world.connect(user, options);
    await expectSoon(() => devices(world, user), { l: 5, a: 3, w: 1, r: 2, g: 1 });
  });

  describe('J3 what other gateways say counts as well', () => {
    const now = () => Date.now();
    const elsewhere = (user: bigint, entry: string) =>
      void world.redis.call('HSET', presenceKey(user), 'another gateway', entry);

    it.each([
      ['a device in use', () => ({ l: 1, a: 1, r: 1, t: now() }), 'online'],
      ['one that is away', () => ({ l: 1, a: 0, w: 1, t: now() }), 'idle'],
      ['one that is not there', () => ({ l: 1, a: 0, t: now() }), 'offline'],
      ['one that left', () => ({ l: 1, a: 0, h: 1, t: now() }), 'offline'],
      ['one that left, in the words of 2026', () => ({ l: 1, a: 0, h: 1, ha: 1, t: now() }), 'offline'],
      ['a device in use, 46 s ago', () => ({ l: 1, a: 1, r: 1, t: now() - 46_000 }), 'offline'],
      ['something without a time', () => ({ l: 1, a: 1, r: 1 }), 'offline'],
      ['something new', () => ({ l: 1, a: 1, t: now(), z: 'later' }), 'online'],
      ['nonsense', () => 'nonsense', 'offline'],
    ])('%s, next to one here that is not there', async (_name, entry, status) => {
      const user = await createUser();
      elsewhere(user, JSON.stringify(entry()));
      const app = await world.connect(user, { active: false });
      expect(ownNow(app)).toBe(`${status}/online`);
    });

    it('so a device that left counts for nothing while there is one elsewhere', async () => {
      const { user, friend } = await withFriend(world);
      elsewhere(user, JSON.stringify({ l: 1, a: 0, w: 1, t: now() }));
      const app = await world.connect(user);
      app.close();
      await expectSoon(() => dots(friend, user), 'online idle');
    });
  });
});

describe('a restarted gateway', () => {
  const world = useWorld({ seams: { recheckMs: 5_000 } });

  it('leaves an old app its Away if it comes back, and ends it if not', async () => {
    const [returns, isGone, second] = [await createUser(), await createUser(), await createUser()];
    await world.target.stop();
    await sql`
      UPDATE users SET status = 'idle', chosen_status = 'idle', chosen_status_auto = true
       WHERE id IN (${returns}, ${isGone}, ${second})`;
    await world.startTarget();

    const comeBack = async (user: bigint) =>
      identifyAfterRefusal(world, user, (await signIn(user)).token);
    await comeBack(returns);
    // Another device of theirs was faster. In the first minute that says nothing.
    await world.connect(second);
    await expectSoon(() => row(second), AWAY_BUT_ONLINE);
    await comeBack(second);

    await expectSoon(() => row(isGone), OFFLINE);
    expect(await row(returns)).toEqual(AWAY);
    expect(await row(second)).toEqual(AWAY_BUT_ONLINE);
  });
});

describe.runIf(process.env.ZK_CONFORM_SLOW).concurrent('presence, with the real waits', () => {
  const world = useWorld({ sideBySide: true });
  const secondsSince = (start: number) => (Date.now() - start) / 1_000;

  it('J2 a device counts for 10 s more when it leaves, and when it is put away', async () => {
    const { user, friend } = await withFriend(world);
    const mac = await world.connect(user, { active: 'away' });
    const phone = await world.connect(user);
    await expectSoon(() => dots(friend, user), 'idle online');
    const expectTenSeconds = async (since: number, seen: string) => {
      await expectSoon(() => dots(friend, user), seen, 15_000);
      expect(secondsSince(since)).toBeGreaterThanOrEqual(10);
      expect(secondsSince(since)).toBeLessThan(12);
    };
    const phoneLeft = Date.now();
    phone.close();
    await expectTenSeconds(phoneLeft, 'idle online idle');
    const macLocked = Date.now();
    setActive(mac, false);
    await expectTenSeconds(macLocked, 'idle online idle offline');
    setActive(mac, true);
    await expectSoon(() => dots(friend, user), 'idle online idle offline online');
    const macLeft = Date.now();
    mac.close();
    await expectTenSeconds(macLeft, 'idle online idle offline online offline');
  }, 60_000);

  it('J1 the entry in Redis is renewed as long as they are here, or may be in a call', async () => {
    const [online, justLeft] = [await createUser(), await createUser()];
    await world.connect(online);
    (await world.connect(justLeft)).drop();
    const start = Date.now();
    while (secondsSince(start) < 40) {
      for (const user of [online, justLeft]) {
        const [entry] = Object.values(world.redis.hash(presenceKey(user)));
        // There is a beat every 15 s. After 45 s others take an entry for dead.
        expect(secondsSince(JSON.parse(entry!).t)).toBeLessThan(20);
        expect(world.redis.call('PTTL', presenceKey(user))).toBeGreaterThan(70_000);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }, 60_000);
});
