/** M1 to M4, M8: clients that read slowly, or not at all. */
import { execFileSync } from 'node:child_process';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  ACK,
  activity,
  addMember,
  addRelationship,
  type Audience,
  type Client,
  createGuild,
  createUser,
  eventually,
  OPCODE,
  Permissions,
  type RawClient,
  signIn,
  sql,
  TARGET,
  to,
  useWorld,
} from './rig';

// Without graces, whoever is dropped reads offline at once and their friends
// hear of it.
const world = useWorld({ seams: { closeGraceMs: 0, voiceGraceMs: 0 } });

const MIB = 2 ** 20;
const BLOB = 'x'.repeat(65_536);

/** Publishes so many events of 64 KiB, numbered from `first` on. */
function publishBlobs(count: number, audience: Audience, first = 0): void {
  for (let n = first; n < first + count; n++) {
    world.bus.publish('BLOB', { n, blob: BLOB }, audience);
  }
}

const numbers = (client: RawClient) => client.events('BLOB').map(({ d }) => d.n);
const upTo = (count: number) => Array.from({ length: count }, (_, n) => n);

async function createFriends(): Promise<[bigint, bigint]> {
  const [one, other] = [await createUser(), await createUser()];
  await addRelationship(one, other, 'friend');
  await addRelationship(other, one, 'friend');
  return [one, other];
}

async function createCrowd(size: number): Promise<{ guildId: bigint; people: bigint[] }> {
  const guildId = await createGuild(await createUser(), Permissions.VIEW_CHANNEL);
  const people = await Promise.all(Array.from({ length: size }, () => createUser()));
  for (const userId of people) await addMember(guildId, userId);
  return { guildId, people };
}

describe('M1 whoever stops reading', () => {
  it('is dropped once more than 4 MiB wait for them', async () => {
    const [userId, friendId] = await createFriends();
    const friend = await world.connect(friendId);
    const client = await world.connectRaw(userId);
    client.stopReading();

    let published = 0;
    const isOffline = async (ms: number) => {
      await world.fence(friend);
      const news = friend.event('PRESENCE_UPDATE', { user_id: userId, status: 'offline' }, ms);
      return news.catch(() => null);
    };
    // The first 4 MiB can't be too much. From there on we look after each event.
    while (!(await isOffline(published < 64 ? 0 : 50))) {
      expect(published).toBeLessThan(500);
      publishBlobs(1, to.user(userId), published++);
    }

    client.startReading();
    expect(await client.end()).toBeNull(); // no close frame
    const arrived = numbers(client);
    expect(arrived).toEqual(upTo(arrived.length));
    // What had left the gateway still arrived. The rest was waiting there.
    const waiting = (published - arrived.length) * BLOB.length;
    expect(waiting).toBeGreaterThan(4 * MIB);
    expect(waiting).toBeLessThan(6 * MIB);
  });

  it('costs the gateway no more than 5 MiB', async () => {
    const memory = () =>
      Number(execFileSync('ps', ['-o', 'rss=', '-p', String(world.target.pid)])) * 1_024;
    const { guildId, people } = await createCrowd(21);
    const reader = await world.connect(people.pop()!);
    for (const userId of people) (await world.connectRaw(userId)).stopReading();
    await world.fence(reader);

    const before = memory();
    let most = before;
    for (let n = 0; n < 400; n += 5) {
      publishBlobs(5, to.guild(guildId), n);
      await world.fence(reader);
      most = Math.max(most, memory());
    }
    // 25 MiB were for each of them. Node's garbage comes on top.
    const garbage = TARGET === 'node' ? 200 * MIB : 0;
    expect(most - before).toBeLessThan(people.length * 5 * MIB + garbage);
  });
});

it('M2 whoever reads slowly but steadily is never dropped', async () => {
  const userId = await createUser();
  const client = await world.connectRaw(userId);
  client.stopReading();
  // Always a little less than 4 MiB are on their way. On Node 2 MiB: it counts a
  // batch as waiting until the last byte of it has left.
  let published = TARGET === 'node' ? 32 : 62;
  publishBlobs(published, to.user(userId));
  for (let read = 16; read <= 128; read += 16) {
    client.startReading();
    await client.until(`event ${read}`, () => client.events('BLOB').length >= read);
    client.stopReading();
    publishBlobs(16, to.user(userId), published);
    published += 16;
  }
  client.startReading();
  await world.fence(client);
  expect(numbers(client)).toEqual(upTo(published));
});

describe('a READY of 6 MB on a line that is stuck', () => {
  beforeAll(async () => {
    await sql`
      INSERT INTO channels (id, type)
      SELECT n, 'group_dm' FROM generate_series(100000000000000001, 100000000000070000) n`;
  });

  /** Somebody with 70,000 read markers signs in and doesn't read what comes. */
  async function getStuck(): Promise<{ userId: bigint; client: RawClient; friend: Client }> {
    const [userId, friendId] = await createFriends();
    await sql`
      INSERT INTO read_states (user_id, channel_id, last_message_id)
      SELECT ${userId}, id, id FROM channels WHERE type = 'group_dm'`;
    const { token } = await signIn(userId);
    const friend = await world.connect(friendId);
    const client = await world.openRaw();
    client.identify(token);
    client.stopReading();
    // Others hear of it when READY has been sent.
    await friend.event('PRESENCE_UPDATE', { user_id: userId, status: 'online' });
    return { userId, client, friend };
  }

  it('M3 arrives, and 4 MiB of events behind it', async () => {
    const { userId, client, friend } = await getStuck();
    publishBlobs(63, to.user(userId));
    await world.fence(friend);
    client.startReading();
    const { text } = await client.event('READY');
    expect(text.length).toBeGreaterThan(6_000_000);
    await world.fence(client);
    expect(numbers(client)).toEqual(upTo(63));
  });

  it('M8 lets heartbeats and pings share an answer', async () => {
    const { userId, client, friend } = await getStuck();
    for (let i = 0; i < 50; i++) {
      client.heartbeat();
      client.sendFrame(OPCODE.ping);
    }
    client.send({ op: 3, d: activity('away') });
    // By then the gateway has had all that came before.
    await friend.event('PRESENCE_UPDATE', { user_id: userId, status: 'idle' });
    client.startReading();
    await client.event('READY');
    await world.fence(client);
    const acks = client.frames.filter(({ text }) => text === ACK).length;
    const pongs = client.wire.filter(({ opcode }) => opcode === OPCODE.pong).length;
    for (const answers of [acks, pongs]) {
      expect(answers).toBeGreaterThan(0);
      expect(answers).toBeLessThan(5);
    }
  });
});

it("M4 20 clients that don't read don't hold up 20 others in their guild", async () => {
  const { guildId, people } = await createCrowd(40);
  const stuck = [];
  for (const userId of people.slice(0, 20)) stuck.push(await world.connectRaw(userId));
  const readers: Client[] = [];
  for (const userId of people.slice(20)) readers.push(await world.connect(userId));
  for (const client of stuck) client.stopReading();
  publishBlobs(48, to.users(...people.slice(0, 20)));

  /** Publishes 100 events, 5 ms apart. 99 % arrived within so many ms. */
  async function p99(round: number): Promise<number> {
    const sent: number[] = [];
    for (let n = 0; n < 100; n++) {
      sent.push(Date.now());
      world.bus.publish('SOMETHING', { round, n }, to.guild(guildId));
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await world.fence(...readers);
    const ms = readers.flatMap((client) =>
      client.events('SOMETHING', { round }).map(({ at, d }) => at - sent[d.n]!),
    );
    expect(ms).toHaveLength(2_000);
    return ms.sort((a, b) => a - b)[1_980]!;
  }

  // One quiet round is enough: the machine may be busy with something else.
  let round = 0;
  await eventually('99 % within 100 ms', async () => (await p99(++round)) < 100);

  stuck[0]!.startReading();
  await world.fence(stuck[0]!); // it was there all along
});
