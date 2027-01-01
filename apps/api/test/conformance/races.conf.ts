/** H: something happens in the middle of a sign-in, or while somebody comes back. */
import type { ISql } from 'postgres';
import { describe, expect, it } from 'vitest';
import {
  ACK,
  activity,
  type Cast,
  type Client,
  createCast,
  createDmChannel,
  createUser,
  eventually,
  INVALID_SESSION,
  itFailsOnNode,
  Permissions,
  setView,
  signIn,
  sql,
  TARGET,
  to,
  useWorld,
  type World,
} from './rig';

/** What a gateway asks for at an IDENTIFY, in the order of src/gateway/server.ts. */
const READS = [
  'sessions',
  'users',
  'guild_members',
  'dm_recipients',
  'read_states',
  'relationships',
  'guilds',
  'channels',
  'roles',
  'member_roles',
  'permission_overrides',
  'voice_states',
];

/** Node asks for these when it has the person's servers and DMs already, and for
 *  no other reason. What it misses while it waits here, it misses every time. */
const LATE = ['roles', 'member_roles', 'permission_overrides', 'voice_states'];

const ROUNDS = 200;
/** Even on a busy machine. */
const ROUNDS_MS = 120_000;

/** Runs `round` so often, ten at a time, until one fails. */
async function times(count: number, round: (n: number) => Promise<void>): Promise<void> {
  const failures: unknown[] = [];
  let next = 0;
  const lane = async () => {
    while (next < count && failures.length === 0) {
      await round(next++).catch((error: unknown) => failures.push(error));
    }
  };
  await Promise.all(Array.from({ length: 10 }, lane));
  if (failures.length > 0) throw failures[0];
}

/** Somewhere between the first question of a sign-in and a little after READY. */
const anyMoment = () => new Promise((resolve) => setTimeout(resolve, Math.random() * 20));

/** How somebody signs in. The token is made now: later its tables may be locked. */
async function signingIn(userId: bigint): Promise<(client: Client) => void> {
  const { token } = await signIn(userId);
  return (client) => client.identify(token);
}

/** Lets what `start` sets off wait for a table, if one is named, and then go on all at
 *  once. */
async function atOnce<T>(
  world: World,
  table: string | undefined,
  start: () => T,
): Promise<Awaited<T>> {
  const gate = table ? await world.gate(table) : null;
  const started = start();
  await gate?.reached();
  await gate?.open();
  return await started;
}

describe('meanwhile', () => {
  const world = useWorld({
    env: { GATEWAY_IDENTIFIES_PER_MINUTE_PER_USER: '0' },
    // When this is over, whoever left is looked up in voice_states. A gate that waits
    // for a sign-in would take that for one.
    seams: { voiceGraceMs: 600_000 },
  });

  interface Race {
    /** How somebody gets in. */
    enter: (client: Client) => void;
    /** What the API writes meanwhile, */
    write?: (sql: ISql<{ id: bigint }>) => Promise<unknown>;
    /** and what it says on the bus once that is committed. */
    say: () => void;
    /** What has to be so in the end. */
    check: (client: Client) => Promise<void>;
  }

  interface RaceOptions {
    /** The tables a gateway asks for on this way in. */
    reads?: string[];
    /** The table the API writes to. */
    writes?: string;
    /** Where Node is known to miss it. */
    missedAt?: string[];
    /** A pattern for the question somebody waits with, if other work of the gateway
     *  reads those tables as well. */
    asks?: string;
  }

  /** Runs a race once for each table the gateway asks for, everything happening
   *  while it waits for that table, and then many times without holding it up. */
  function race(
    name: string,
    { reads = READS, writes, missedAt = [], asks }: RaceOptions,
    prepare: (cast: Cast) => Promise<Race>,
  ): void {
    // Node asks for other tables at the same time as for the one that changes, or for
    // other reasons too. What it knows while it waits there is a matter of luck.
    const isMissed = missedAt.length > 0;
    const gates = isMissed && TARGET === 'node' ? ['sessions', writes!, ...missedAt] : reads;

    describe(name, () => {
      for (const table of new Set(gates)) {
        const scenario = async (context?: { skip(): void }) =>
          held(table, { writes, asks }, await prepare(await createCast()), context);
        const title = `while it waits for ${table}`;
        if (missedAt.includes(table)) itFailsOnNode(title, scenario);
        else it(title, scenario);
      }

      const scenario = () =>
        times(ROUNDS, async () => {
          const { enter, write, say, check } = await prepare(await createCast());
          const client = await world.open();
          enter(client);
          await anyMoment();
          await write?.(sql);
          say();
          await check(client);
          client.drop();
        });
      const title = `${ROUNDS} times at any moment`;
      if (isMissed) itFailsOnNode(title, scenario, ROUNDS_MS);
      else it(title, scenario, ROUNDS_MS);
    });
  }

  async function held(
    table: string,
    { writes, asks }: RaceOptions,
    { enter, write, say, check }: Race,
    context?: { skip(): void },
  ): Promise<void> {
    const witness = await world.connect(await createUser());
    const client = await world.open();
    const gate = await world.gate(table);
    enter(client);
    await Promise.race([gate.reached(), client.until('it to get in', () => client.events()[0])]);
    if (client.events().length > 0) return context!.skip(); // it doesn't need this table
    if (asks) await eventually('that very question', () => isWaiting(asks));

    if (table === writes) {
      await write!(gate.sql);
      await gate.open();
    } else if (write) {
      await sql.begin(async (transaction) => {
        // Or its foreign keys wait at the gate.
        await transaction`SET LOCAL session_replication_role = replica`;
        await write(transaction);
      });
    }
    say();
    await world.fence(witness);
    await gate.open();
    await check(client);
  }

  /** Whether a question like this waits at a gate. */
  async function isWaiting(pattern: string): Promise<boolean> {
    const waiting = await sql`
      SELECT 1 FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ~ ${pattern}`;
    return waiting.length > 0;
  }

  /** Says something in a channel and to the server it is in, and tells what of it
   *  arrives. */
  async function arrivals(client: Client, channelId: bigint, guildId: bigint | null) {
    const id = world.bus.message(channelId, guildId);
    if (guildId) world.bus.publish('GUILD_UPDATE', { id }, to.guild(guildId));
    await world.fence(client);
    return client.events(undefined, { id }).map(({ t }) => t);
  }

  race(
    'H2 a channel is hidden',
    { writes: 'permission_overrides', missedAt: ['voice_states'] },
    async ({ B, G1, general }) => {
      await setView(general, 'role', G1, 'allow');
      return {
        enter: await signingIn(B),
        write: (sql) => sql`
          UPDATE permission_overrides SET allow = 0, deny = ${Permissions.VIEW_CHANNEL}
           WHERE channel_id = ${general}`,
        say: () => {
          world.bus.viewabilityChanged(G1);
          world.bus.message(general, G1);
        },
        check: async (client) => {
          await client.event('READY');
          expect(await arrivals(client, general, G1)).toEqual(['GUILD_UPDATE']);
          expect(client.events('MESSAGE_CREATE')).toHaveLength(0);
        },
      };
    },
  );

  race(
    'H2 a channel opens up',
    { writes: 'permission_overrides', missedAt: ['voice_states'] },
    async ({ B, G1, general }) => {
      await setView(general, 'role', G1, 'deny');
      return {
        enter: await signingIn(B),
        write: (sql) => sql`
          UPDATE permission_overrides SET allow = ${Permissions.VIEW_CHANNEL}, deny = 0
           WHERE channel_id = ${general}`,
        say: () => world.bus.viewabilityChanged(G1),
        check: async (client) => {
          await client.event('READY');
          expect(await arrivals(client, general, G1)).toEqual(['MESSAGE_CREATE', 'GUILD_UPDATE']);
        },
      };
    },
  );

  race(
    'H3 they are thrown out of a server',
    { writes: 'guild_members', missedAt: LATE },
    async ({ B, G1, general }) => ({
      enter: await signingIn(B),
      write: (sql) => sql`DELETE FROM guild_members WHERE guild_id = ${G1} AND user_id = ${B}`,
      say: () => {
        world.bus.publish('GUILD_MEMBER_REMOVE', { guild_id: G1, user_id: B }, to.guild(G1));
        world.bus.publish('GUILD_DELETE', { id: G1 }, to.user(B));
        world.bus.membership({ op: 'guild_remove', userId: B, guildId: G1 });
        world.bus.message(general, G1);
      },
      check: async (client) => {
        await client.event('READY');
        expect(await arrivals(client, general, G1)).toEqual([]);
        expect(client.events('MESSAGE_CREATE')).toHaveLength(0);
      },
    }),
  );

  race(
    'H4 they join a server',
    { writes: 'guild_members', missedAt: LATE },
    async ({ C, G2, lobby }) => ({
      enter: await signingIn(C),
      write: (sql) => sql`INSERT INTO guild_members (guild_id, user_id) VALUES (${G2}, ${C})`,
      say: () => {
        const viewableChannelIds = [lobby];
        world.bus.membership({ op: 'guild_add', userId: C, guildId: G2, viewableChannelIds });
        world.bus.publish('GUILD_CREATE', { id: G2 }, to.user(C));
        world.bus.publish('GUILD_MEMBER_ADD', { guildId: G2, userId: C }, to.guild(G2));
      },
      check: async (client) => {
        await client.event('READY');
        expect(await arrivals(client, lobby, G2)).toEqual(['MESSAGE_CREATE', 'GUILD_UPDATE']);
      },
    }),
  );

  /** A opens a DM with C, who is signing in. */
  async function openDm({ A, C }: Cast) {
    const dm = await createDmChannel([A]);
    const subscribe = () => world.bus.membership({ op: 'dm_add', userIds: [A, C], channelId: dm });
    const race: Omit<Race, 'check'> = {
      enter: await signingIn(C),
      write: (sql) => sql`INSERT INTO dm_recipients (channel_id, user_id) VALUES (${dm}, ${C})`,
      say: () => {
        subscribe();
        world.bus.publish('CHANNEL_CREATE', { id: dm }, to.user(C));
      },
    };
    return { dm, subscribe, race };
  }

  race('H5 somebody opens a DM with them', { writes: 'dm_recipients' }, async (cast) => {
    const { dm, subscribe, race } = await openDm(cast);
    return {
      ...race,
      check: async (client) => {
        await client.event('READY');
        subscribe(); // the API repeats this before every message
        expect(await arrivals(client, dm, null)).toEqual(['MESSAGE_CREATE']);
      },
    };
  });

  race(
    'H5 somebody opens a DM with them and calls: the record of a call comes without a dm_add',
    { writes: 'dm_recipients', missedAt: LATE },
    async (cast) => {
      const { dm, race } = await openDm(cast);
      return {
        ...race,
        check: async (client) => {
          await client.event('READY');
          expect(await arrivals(client, dm, null)).toEqual(['MESSAGE_CREATE']);
        },
      };
    },
  );

  /** Within a second, whether or not READY came first. */
  const isShutOut = async (client: Client) =>
    expect(await client.end(1_000)).toMatchObject({ code: 4004 });

  race('H6 they are banned', { writes: 'users', missedAt: LATE }, async ({ B }) => ({
    enter: await signingIn(B),
    write: (sql) => sql`UPDATE users SET banned_at = now() WHERE id = ${B}`,
    say: () => world.bus.forceDisconnect(B),
    check: isShutOut,
  }));

  race(
    'H7 they are signed out everywhere while they come back',
    {
      reads: ['sessions', 'users'],
      writes: 'sessions',
      missedAt: ['users'],
      asks: 'revoked_at|banned_at',
    },
    async ({ B }) => {
      const before = await world.connect(B);
      before.drop();
      return {
        enter: (client) => client.resume(before.token, before.sessionId, before.seq),
        write: (sql) => sql`UPDATE sessions SET revoked_at = now() WHERE user_id = ${B}`,
        say: () => world.bus.forceDisconnect(B),
        check: isShutOut,
      };
    },
  );

  // The rig fails a scenario too if anything comes before READY.
  race('H11 things happen where they are', {}, async ({ B, G1, general, groupABE }) => ({
    enter: await signingIn(B),
    say: () => {
      world.bus.publish('SOMETHING', {}, to.user(B));
      world.bus.publish('SOMETHING', {}, to.guild(G1));
      world.bus.message(general, G1);
      world.bus.message(groupABE, null);
    },
    check: async (client) => {
      await client.event('READY');
      expect(client.events()[0]!.t).toBe('READY');
      expect(await arrivals(client, general, G1)).toEqual(['MESSAGE_CREATE', 'GUILD_UPDATE']);
    },
  }));

  /** By turns, a comeback waits for these or for nothing. */
  const waitsFor = (round: number) => ['sessions', 'users', undefined][round % 3];

  it('H8 of twenty that take up one session at once, one has it in the end', async () => {
    const { B } = await createCast();
    const isOut = ({ closed, frames }: Client) =>
      closed?.code === 4000 || frames.some(({ text }) => text === INVALID_SESSION);

    let holder = await world.connect(B);
    for (let round = 0; round < 12; round++) {
      if (round % 2 === 1) holder.drop(); // or it still looks alive
      const { token, sessionId, seq } = holder;
      const sockets = await Promise.all(Array.from({ length: 20 }, () => world.open()));
      await atOnce(world, waitsFor(round), () => {
        for (const socket of sockets) socket.resume(token, sessionId, seq);
      });
      await eventually('nineteen to be out', () => sockets.filter(isOut).length === 19);

      holder = sockets.find((socket) => !isOut(socket))!;
      holder.user = B;
      await holder.event('RESUMED');
      world.bus.publish('SOMETHING', { round }, to.user(B));
      await world.fence(holder);
      const copies = sockets.map((socket) => socket.events('SOMETHING', { round }).length);
      expect(copies).toEqual(sockets.map((socket) => (socket === holder ? 1 : 0)));
    }
  });

  it('H9 nothing is lost, doubled or out of order for who comes back under load', async () => {
    const { B } = await createCast();
    let client = await world.connect(B);
    const numbers: number[] = [];
    const note = () => numbers.push(...client.events('SOMETHING').map(({ d }) => d.n));

    let last = 0;
    const thousandPerSecond = setInterval(() => {
      for (let i = 0; i < 10; i++) world.bus.publish('SOMETHING', { n: ++last }, to.user(B));
    }, 10);
    try {
      for (let round = 0; round < 21; round++) {
        await client.until('fifty more', () => client.events('SOMETHING').length >= 50);
        client.drop();
        await client.end();
        note();
        client = await atOnce(world, waitsFor(round), () => world.resume(client));
      }
    } finally {
      clearInterval(thousandPerSecond);
    }
    await world.fence(client);
    note();
    expect(numbers).toEqual(Array.from({ length: last }, (_, i) => i + 1));
  });

  it.each(['sessions', 'users'])(
    'H12 heartbeats are answered while a comeback waits for %s',
    async (table) => {
      const { B } = await createCast();
      const before = await world.connect(B);
      before.drop();
      const client = await world.open();
      const gate = await world.gate(table);
      client.resume(before.token, before.sessionId, before.seq);
      await gate.reached();
      client.heartbeat();
      await client.until('an ack', () => client.frames.some(({ text }) => text === ACK));
      expect(client.events()).toHaveLength(0);
      await gate.open();
      await client.event('RESUMED');
    },
  );

});

describe('meanwhile, if nothing waits before it counts', () => {
  const world = useWorld({
    env: { GATEWAY_IDENTIFIES_PER_MINUTE_PER_USER: '0' },
    seams: { closeGraceMs: 0 },
  });

  it(
    `H13 a status picked as the device falls asleep or wakes up, ${ROUNDS} times`,
    async () => {
      const api = await world.startApi();
      const picks = ['online', 'idle', 'dnd', 'invisible'];

      /** Somebody whose device has just changed over to `active`. */
      const pickStatus = async (client: Client, pick: string, active: true | 'away') => {
        const body = { status: pick, statusSource: 'manual' };
        const answer = api.request('PATCH', '/users/@me', { token: client.token, body });
        await anyMoment();
        client.send({ op: 3, d: activity(active) });
        expect(await answer).toMatchObject({ status: 200 });
      };
      const check = async (client: Client, pick: string, active: true | 'away') => {
        const status = pick === 'online' && active === 'away' ? 'idle' : pick;
        await eventually(`the status ${status}`, async () => {
          const [row] = await sql`SELECT status FROM users WHERE id = ${client.user}`;
          return row!.status === status;
        });
        const shown = { status: status === 'invisible' ? 'offline' : status, chosen_status: pick };
        const own = { user_id: client.user, guild_id: null };
        const last = () => client.events('PRESENCE_UPDATE', own).at(-1)!.d;
        await client.until(
          `its own dot: ${shown.status}, picked ${pick}`,
          () => last().status === shown.status && last().chosen_status === pick,
        );
        await world.fence(client);
        expect(last()).toMatchObject(shown);
      };

      for (let round = 0; round < ROUNDS / 20; round++) {
        const connected = Array.from({ length: 20 }, async (_, i) => {
          const [pick, active] = [picks[i % 4]!, i % 8 < 4 || ('away' as const)];
          const before = active === 'away' || 'away';
          const client = await world.connect(await createUser(), { active: before });
          return [client, pick, active] as const;
        });
        const people = await Promise.all(connected);
        const table = round % 2 === 1 ? 'users' : undefined;
        await atOnce(world, table, () =>
          Promise.all(people.map((person) => pickStatus(...person))),
        );
        await Promise.all(people.map((person) => check(...person)));
      }
    },
    ROUNDS_MS,
  );
});

describe('when the graces are over', () => {
  const world = useWorld({ seams: { closeGraceMs: 50, voiceGraceMs: 1_000 } });

  const isGone = async (userId: bigint) => {
    const [row] = await sql`SELECT status FROM users WHERE id = ${userId}`;
    const entries = world.redis.hash(`zekktris:presence:u:${userId}`);
    return row!.status === 'offline' && Object.keys(entries).length === 0;
  };

  /** Checks that these people, who have left, are gone for everybody. */
  async function expectGone(people: bigint[]): Promise<void> {
    // Whoever leaves after them is gone, so they have had their time as well.
    const last = await createUser();
    (await world.connect(last)).drop();
    await eventually('the end of the graces', () => isGone(last), 10_000);
    const gone = await Promise.all(people.map(isGone));
    expect(people.filter((_, i) => !gone[i])).toEqual([]);
  }

  it('H1 whoever leaves in the middle of signing in is not there', async () => {
    const left: bigint[] = [];
    for (const table of READS) {
      const { B } = await createCast();
      const enter = await signingIn(B);
      const witness = await world.connect(await createUser());
      const client = await world.open();
      const gate = await world.gate(table);
      enter(client);
      await Promise.race([gate.reached(), client.event('READY')]);
      client.drop();
      await world.fence(witness);
      await gate.open();
      left.push(B);
    }
    await expectGone(left);
  });

  it(
    `H1 ${ROUNDS} times at any moment`,
    async () => {
      const left: bigint[] = [];
      await times(ROUNDS, async () => {
        const { B } = await createCast();
        const enter = await signingIn(B);
        const client = await world.open();
        enter(client);
        await anyMoment();
        client.drop();
        left.push(B);
      });
      await expectGone(left);
    },
    ROUNDS_MS,
  );

  it.each(['before', 'after'])(
    'H10 the end of the old socket is noticed %s its session has moved on',
    async (order) => {
      const { O, A, C } = await createCast();
      const watcher = await world.connect(O);
      const old = await world.connectRaw(A); // it answers no close frame
      let next: Client;
      if (order === 'before') {
        const gate = await world.gate('users');
        const resumed = world.resume(old);
        await gate.reached();
        old.drop();
        await world.fence(watcher);
        await gate.open();
        next = await resumed;
      } else {
        next = await world.resume(old);
        await old.until('a close frame', () => old.closed);
        expect(old.closed).toEqual({ code: 4000, reason: 'resumed on a new connection' });
        old.drop();
      }

      // Whoever really leaves after it is offline when the graces are over.
      (await world.connect(C)).drop();
      await watcher.event('PRESENCE_UPDATE', { user_id: C, status: 'offline' });
      await world.fence(watcher, next);
      const offline = { user_id: A, status: 'offline' };
      expect(watcher.events('PRESENCE_UPDATE', offline)).toHaveLength(0);
    },
  );
});
