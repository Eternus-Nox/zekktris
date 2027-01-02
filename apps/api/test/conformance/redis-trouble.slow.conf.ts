/** N: a Redis that is away for longer than anything it holds stays good. */
import { expect, it } from 'vitest';
import { activity, createCast, eventually, sql, useWorld } from './rig';

const OUTAGE_MS = 60_000;
/** Everybody's entry is written again every 15 s. The line may be back 2 s after
 *  Redis is. */
const BEAT_MS = 18_000;

const world = useWorld();

it('N4 a minute without Redis costs nobody the connection, nor the right status', async () => {
  const { O, A, B, C } = await createCast();
  const [a, b] = [await world.connect(A), await world.connect(B)];
  const c = await world.connect(C, { active: 'away' });
  await world.redis.stop();
  const backAt = Date.now() + OUTAGE_MS;

  // Meanwhile O comes, B leaves for good, and A puts the device down.
  const o = await world.connect(O);
  b.drop();
  a.send({ op: 3, d: activity('away') });
  await o.event('PRESENCE_UPDATE', { user_id: A, status: 'idle' }, 15_000);
  await o.event('PRESENCE_UPDATE', { user_id: B, status: 'offline' }, 15_000);
  await eventually('the end of the outage', () => Date.now() >= backAt, OUTAGE_MS);

  world.redis.flush(); // it keeps nothing on disk
  await world.redis.start();
  const entries = (userId: bigint) =>
    Object.values(world.redis.hash(`zekktris:presence:u:${userId}`)).map((entry) => {
      const { l, a: inUse } = JSON.parse(entry);
      return { l, a: inUse };
    });
  await eventually(
    'an entry for everybody',
    () => [O, A, C].every((userId) => entries(userId).length > 0),
    BEAT_MS,
  );
  expect(entries(O)).toEqual([{ l: 1, a: 1 }]);
  expect(entries(A)).toEqual([{ l: 1, a: 0 }]);
  expect(entries(C)).toEqual([{ l: 1, a: 0 }]);
  expect(entries(B)).toEqual([]);

  const rows = await sql`SELECT id, status FROM users WHERE id IN ${sql([O, A, B, C])} ORDER BY id`;
  expect(rows.map(({ status }) => status)).toEqual(['online', 'idle', 'offline', 'idle']);
  await world.fence(o, a, c);
}, 120_000);
