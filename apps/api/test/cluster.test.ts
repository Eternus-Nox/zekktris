/**
 * src/cluster.ts against a stand-in for Redis: what a process holds when it has
 * just started, and after Redis came back empty.
 */
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { FakeRedis } from './helpers/fakeRedis';

const redis = await FakeRedis.start();
vi.stubEnv('REDIS_URL', redis.url);
vi.stubEnv('WORKER_ID', ''); // not pinned
const cluster = await import('../src/cluster');

const slots = (): string[][] => redis.calls('SET').filter(([key]) => key!.startsWith('zekktris:cluster:worker:'));

/** Until the next renewal. In two steps, so that the client gets the sign of
    life it asks Redis for every five seconds. */
async function tenSeconds(): Promise<void> {
  for (let i = 0; i < 2; i++) {
    vi.advanceTimersByTime(5_000);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
});
afterAll(async () => {
  vi.useRealTimers();
  await cluster.releaseCluster();
  await redis.stop();
});

it('a process that has just started holds a worker number, and leads the background jobs', async () => {
  await cluster.initClusterIdentity();
  expect(slots()).toEqual([[expect.any(String), cluster.clusterInstanceId(), 'PX', '30000', 'NX']]);
  expect(redis.call('GET', slots()[0]![0]!)).toBe(cluster.clusterInstanceId());
  cluster.startLeaderElection();
  await vi.waitFor(() => expect(cluster.isLeader()).toBe(true));
});

it('takes its number again when Redis has come back empty', async () => {
  const key = slots()[0]![0]!;
  redis.call('DEL', key);
  await tenSeconds();
  await vi.waitFor(() => expect(redis.call('GET', key)).toBe(cluster.clusterInstanceId()));
});

it('leaves it to another process that has taken it meanwhile', async () => {
  const key = slots()[0]![0]!;
  redis.call('SET', key, 'another');
  const before = redis.heard.length;
  await tenSeconds();
  expect(redis.heard.slice(before)).toContainEqual(['GET', key]);
  expect(redis.call('GET', key)).toBe('another');
  expect(redis.accepted).toBe(1);
});
