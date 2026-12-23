import { describe, it, expect, vi } from 'vitest';
import {
  encodeAudience,
  decodeAudience,
  serializeEvent,
  deserializeEvent,
  RedisEventBus,
  type RedisLike,
} from '../src/gateway/redis-bus';
import type { PublishedEvent } from '../src/gateway/bus';
import type { Audience } from '../src/gateway/types';
import { log } from '../src/log';

const ev = (over: Partial<PublishedEvent> = {}): PublishedEvent => ({
  t: 'MESSAGE_CREATE' as PublishedEvent['t'],
  d: {},
  audience: { kind: 'user', userId: 1n },
  ...over,
});

/** Minimal in-test stand-in for a Redis client. */
function fakeRedis() {
  const listeners: Array<(ch: string, msg: string) => void> = [];
  const api = {
    published: [] as Array<{ channel: string; message: string }>,
    subscribedTo: [] as string[],
    publish(channel: string, message: string) {
      api.published.push({ channel, message });
      return Promise.resolve(1);
    },
    subscribe(channel: string) {
      api.subscribedTo.push(channel);
      return Promise.resolve(1);
    },
    on(_event: 'message', listener: (ch: string, msg: string) => void) {
      listeners.push(listener);
      return api;
    },
    quit() {
      return Promise.resolve('OK');
    },
    /** test helper — simulate Redis delivering a message on a channel */
    emit(channel: string, message: string) {
      for (const l of listeners) l(channel, message);
    },
  };
  return api;
}

describe('audience codec', () => {
  it('round-trips every audience kind, preserving bigints', () => {
    const cases: Audience[] = [
      { kind: 'user', userId: 123n },
      { kind: 'dmRecipient', userId: 123n, channelId: 789n },
      { kind: 'guild', guildId: 456n },
      { kind: 'channel', channelId: 789n, guildId: 42n },
      { kind: 'channel', channelId: 789n, guildId: 42n, butNot: 790n },
      { kind: 'channel', channelId: 789n, guildId: null }, // DM channel
      { kind: 'users', userIds: [1n, 2n, 3n] },
      { kind: 'presence', guildIds: [4n], dmChannelIds: [5n], userIds: [6n] },
      {
        kind: 'presence',
        guildIds: [],
        dmChannelIds: [],
        userIds: [6n],
        self: { userId: 6n, chosenStatus: 'invisible' },
      },
    ];
    for (const a of cases) {
      expect(decodeAudience(encodeAudience(a))).toEqual(a);
    }
  });
});

describe('event serialization', () => {
  it('round-trips the instance id and audience exactly', () => {
    const { instanceId, event } = deserializeEvent(
      serializeEvent('inst-A', ev({ audience: { kind: 'channel', channelId: 789n, guildId: 42n } })),
    );
    expect(instanceId).toBe('inst-A');
    expect(event.t).toBe('MESSAGE_CREATE');
    expect(event.audience).toEqual({ kind: 'channel', channelId: 789n, guildId: 42n });
  });

  it('serializes bigints in the payload to strings (client wire form)', () => {
    const { event } = deserializeEvent(
      serializeEvent('x', ev({ d: { id: 999n, nested: { ownerId: 7n }, name: 'general' } })),
    );
    expect(event.d).toEqual({ id: '999', nested: { ownerId: '7' }, name: 'general' });
  });
});

describe('RedisEventBus', () => {
  it('delivers locally and publishes to Redis on the configured channel', () => {
    const pub = fakeRedis();
    const sub = fakeRedis();
    const bus = new RedisEventBus(pub as RedisLike, sub as RedisLike, {
      instanceId: 'A',
      channel: 'test',
    });
    const got: PublishedEvent[] = [];
    bus.subscribe((e) => got.push(e));

    bus.publish(ev({ d: { x: 1 }, audience: { kind: 'user', userId: 5n } }));

    expect(got).toHaveLength(1); // immediate local delivery
    expect(got[0]!.audience).toEqual({ kind: 'user', userId: 5n });
    expect(sub.subscribedTo).toContain('test'); // subscriber subscribed on construct
    expect(pub.published).toHaveLength(1); // also fanned out to Redis
    expect(pub.published[0]!.channel).toBe('test');
  });

  it('publishRemote fans to Redis but SKIPS local delivery (no origin double-run)', () => {
    const pub = fakeRedis();
    const sub = fakeRedis();
    const bus = new RedisEventBus(pub as RedisLike, sub as RedisLike, {
      instanceId: 'A',
      channel: 'test',
    });
    const got: PublishedEvent[] = [];
    bus.subscribe((e) => got.push(e));

    bus.publishRemote(ev({ d: { x: 2 }, audience: { kind: 'guild', guildId: 7n } }));

    expect(got).toHaveLength(0); // NOT delivered locally — origin already handled it
    expect(pub.published).toHaveLength(1); // but fanned out to other replicas
    expect(pub.published[0]!.channel).toBe('test');
  });

  it("ignores its own echo but delivers other instances' events", () => {
    const pub = fakeRedis();
    const sub = fakeRedis();
    const bus = new RedisEventBus(pub as RedisLike, sub as RedisLike, {
      instanceId: 'A',
      channel: 'test',
    });
    const got: PublishedEvent[] = [];
    bus.subscribe((e) => got.push(e));

    // Redis echoes our own publish back to us → must be dropped (already
    // delivered locally), else every event delivers twice.
    sub.emit('test', serializeEvent('A', ev()));
    expect(got).toHaveLength(0);

    // A genuine event from another replica → delivered.
    sub.emit('test', serializeEvent('B', ev({ audience: { kind: 'guild', guildId: 9n } })));
    expect(got).toHaveLength(1);
    expect(got[0]!.audience).toEqual({ kind: 'guild', guildId: 9n });
  });

  it('reports malformed messages to onError without throwing or delivering', () => {
    const errors: unknown[] = [];
    const pub = fakeRedis();
    const sub = fakeRedis();
    const bus = new RedisEventBus(pub as RedisLike, sub as RedisLike, {
      instanceId: 'A',
      channel: 'test',
      onError: (e) => errors.push(e),
    });
    const got: PublishedEvent[] = [];
    bus.subscribe((e) => got.push(e));

    sub.emit('test', 'not-json {{{');

    expect(got).toHaveLength(0);
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe('RedisEventBus during a Redis outage', () => {
  it('skips (does not queue) cross-replica publishes while the publisher is not ready', async () => {
    const pub = Object.assign(fakeRedis(), { status: 'reconnecting' });
    const sub = fakeRedis();
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(log, 'info').mockImplementation(() => {});
    try {
      const bus = new RedisEventBus(pub as RedisLike, sub as RedisLike, {
        instanceId: 'A',
        channel: 'test',
      });
      const got: PublishedEvent[] = [];
      bus.subscribe((e) => got.push(e));

      for (let i = 0; i < 50; i++) bus.publish(ev());
      bus.publishRemote(ev());

      expect(got).toHaveLength(50); // local delivery is unaffected
      expect(pub.published).toHaveLength(0); // nothing handed to Redis
      expect(warn).toHaveBeenCalledTimes(1); // one warning per outage, not per event

      // Redis comes back: publishing resumes and the recovery is logged once.
      pub.status = 'ready';
      bus.publish(ev());
      await Promise.resolve();
      await Promise.resolve();
      expect(pub.published).toHaveLength(1);
      expect(info).toHaveBeenCalledWith(
        'gateway redis bus: cross-replica publish recovered',
        { dropped: 51 },
      );
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it('reports a rejected publish once per outage', async () => {
    const pub = fakeRedis();
    pub.publish = () => Promise.reject(new Error('Command timed out'));
    const sub = fakeRedis();
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      const bus = new RedisEventBus(pub as RedisLike, sub as RedisLike, {
        instanceId: 'A',
        channel: 'test',
      });
      bus.publish(ev());
      bus.publish(ev());
      bus.publish(ev());
      await new Promise((r) => setTimeout(r, 0));
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  // Redis keeps nothing for a listener that is away. The external gateway
  // notices from the numbers, and from the tick on a quiet server.
  it('numbers every event it is handed, also those it has to drop, and says how far it got', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      const pub = Object.assign(fakeRedis(), { status: 'ready' });
      const bus = new RedisEventBus(pub as RedisLike, null, { instanceId: 'A', channel: 'test' });
      bus.startTicking(5_000);
      const heard = () => pub.published.splice(0).map((p) => JSON.parse(p.message) as { t: string; n: number });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(heard()).toMatchObject([{ t: '_zk.internal.tick', n: 0 }]);
      bus.publish(ev());
      bus.publishRemote(ev());
      await vi.advanceTimersByTimeAsync(5_000);
      expect(heard().map((m) => [m.t, m.n])).toEqual([
        ['MESSAGE_CREATE', 1],
        ['MESSAGE_CREATE', 2],
        ['_zk.internal.tick', 2],
      ]);
      pub.status = 'reconnecting';
      bus.publish(ev()); // lost
      await vi.advanceTimersByTimeAsync(5_000);
      expect(heard()).toEqual([]);
      pub.status = 'ready';
      await vi.advanceTimersByTimeAsync(5_000);
      expect(heard().map((m) => m.n)).toEqual([3]);
      await bus.close();
      expect(heard()).toMatchObject([{ t: '_zk.internal.tick', d: { last: true }, n: 3 }]);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(heard()).toEqual([]);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('a tick reaches no client, and a process without connections doesn’t listen', () => {
    const sub = fakeRedis();
    const bus = new RedisEventBus(fakeRedis() as RedisLike, sub as RedisLike, { instanceId: 'B', channel: 'test' });
    const got: PublishedEvent[] = [];
    bus.subscribe((e) => got.push(e));
    const tick = { t: '_zk.internal.tick' as never, d: {}, audience: { kind: 'user' as const, userId: 0n } };
    sub.emit('test', serializeEvent('A', tick, 7));
    expect(got).toMatchObject([{ t: '_zk.internal.tick' }]); // registry.onPublished drops every `_zk.internal.`
    // Publishing only: what it publishes still reaches its own subscribers.
    const alone = new RedisEventBus(fakeRedis() as RedisLike, null, { instanceId: 'C', channel: 'test' });
    alone.subscribe((e) => got.push(e));
    alone.publish(ev());
    expect(got).toHaveLength(2);
  });

  it('waits until events can be sent, but not for ever', async () => {
    const pub = Object.assign(fakeRedis(), { status: 'connecting' });
    const bus = new RedisEventBus(pub as RedisLike, null, { instanceId: 'A', channel: 'test' });
    expect(await bus.whenReady(50)).toBe(false);
    setTimeout(() => (pub.status = 'ready'), 40);
    expect(await bus.whenReady(2_000)).toBe(true);
  });
});
