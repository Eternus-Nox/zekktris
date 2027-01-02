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

it('leaves a job to Rust if it is told to, and for as long as somebody there does them', async () => {
  const left = (...names: string[]) => Promise.all(names.map((name) => cluster.isLeftToRust(name)));
  redis.call('SET', 'zekktris:cluster:jobs', 'a zk-server');
  expect(await left('polls', 'pets')).toEqual([false, false]);
  const { env } = await import('../src/env');
  env.RUST_JOBS = ['polls', 'events'];
  expect(await left('polls', 'pets', 'poll')).toEqual([true, false, false]);
  env.RUST_JOBS = ['all'];
  expect(await left('polls', 'pets')).toEqual([true, true]);
  redis.call('DEL', 'zekktris:cluster:jobs');
  expect(await left('polls', 'pets')).toEqual([false, false]);
  env.RUST_JOBS = [];
});

it('leaves all jobs to a Rust that answers everything, unless something else is said', async () => {
  const named = async (RUST_AREAS: string, RUST_JOBS: string) => {
    vi.stubEnv('RUST_AREAS', RUST_AREAS);
    vi.stubEnv('RUST_JOBS', RUST_JOBS);
    vi.resetModules();
    return (await import('../src/env')).env.RUST_JOBS;
  };
  expect(await named('all', '')).toEqual(['all']);
  expect(await named('all', 'none')).toEqual(['none']);
  expect(await named('all', 'polls, pets')).toEqual(['polls', 'pets']);
  expect(await named('messages', '')).toEqual([]);
  expect(await named('', '')).toEqual([]);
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
