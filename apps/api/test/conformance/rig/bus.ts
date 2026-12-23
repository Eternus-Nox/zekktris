/**
 * The event bus as another replica uses it: whom a message is for, and what the
 * services tell the gateways. The shapes are those of src/gateway/redis-bus.ts
 * and dispatch.ts.
 */
import { randomUUID } from 'node:crypto';
import { nextSnowflake } from '../../../src/snowflake';
import type { FakeRedis } from './redis';

type Id = bigint | string;

/** The audience of a message. */
export const to = {
  user: (userId: Id) => ({ kind: 'user', userId }),
  dmRecipient: (userId: Id, channelId: Id) => ({ kind: 'dmRecipient', userId, channelId }),
  users: (...userIds: Id[]) => ({ kind: 'users', userIds }),
  guild: (guildId: Id) => ({ kind: 'guild', guildId }),
  /** A guild's channel, or a DM when there is no guild. */
  channel: (channelId: Id, guildId: Id | null) => ({ kind: 'channel', channelId, guildId }),
  multiUser: (guildIds: Id[], userIds: Id[]) => ({ kind: 'multiUser', guildIds, userIds }),
  presence: (audience: {
    guildIds: Id[];
    dmChannelIds: Id[];
    userIds: Id[];
    self?: { userId: Id; chosenStatus: string };
  }) => ({ kind: 'presence', ...audience }),
};

export type Audience = ReturnType<(typeof to)[keyof typeof to]>;

/** `_zk.internal.membership`: whom a connection belongs with has changed. */
export type Membership =
  | { op: 'guild_add'; userId: Id; guildId: Id; viewableChannelIds?: Id[] }
  | { op: 'guild_remove'; userId: Id; guildId: Id }
  | { op: 'guild_drop'; guildId: Id }
  | { op: 'dm_add'; userIds: Id[]; channelId: Id }
  | { op: 'dm_remove'; userId: Id; channelId: Id };

export interface Envelope {
  /** Who published it. */
  i: string;
  t: string;
  d?: any;
  a: Audience;
  /** Which event of that process it is; a tick says which one was the last. */
  n?: number;
}

export class Bus {
  constructor(private readonly redis: FakeRedis) {}

  /** Publishes as another replica would, with the instance id `harness`. `more`
   *  goes into the envelope as well, or replaces what is in it. */
  publish(t: string, d: unknown, a: Audience, more: Record<string, unknown> = {}): void {
    this.redis.publish(toJson({ i: 'harness', t, d, a, ...more }));
  }

  /** A MESSAGE_CREATE with a new id, which it returns. */
  message(channelId: Id, guildId: Id | null, more: Record<string, unknown> = {}): string {
    const id = String(nextSnowflake());
    this.publish('MESSAGE_CREATE', { id, channelId, ...more }, to.channel(channelId, guildId));
    return id;
  }

  /** A channel, a role or an override changed; with a user, only their roles. */
  viewabilityChanged(guildId: Id, userId?: Id): void {
    const d = userId ? { scope: 'user', guildId, userId } : { scope: 'guild', guildId };
    this.publish('_zk.internal.viewability_invalidate', d, to.guild(guildId));
  }

  membership(d: Membership): void {
    const audience =
      d.op === 'guild_drop'
        ? to.guild(d.guildId)
        : d.op === 'dm_add'
          ? to.users(...d.userIds)
          : to.user(d.userId);
    this.publish('_zk.internal.membership', d, audience);
  }

  /** All connections of a person end. */
  forceDisconnect(userId: Id): void {
    this.publish('_zk.internal.force_disconnect', { userId }, to.user(userId));
  }

  /** A browser tab was closed: the connections of that sign-in end. */
  sessionDisconnect(userId: Id, sessionId: Id): void {
    this.publish('_zk.internal.session_disconnect', { userId, sessionId }, to.user(userId));
  }

  /** A 1:1 message was sent: whoever holds its recipient notes the delivery. */
  dmDelivery(d: { messageId: Id; channelId: Id; authorId: Id; recipientId: Id }): void {
    this.publish('_zk.internal.dm_delivery', d, to.user(d.recipientId));
  }

  /** What the servers have published so far: all, or the events of one name. A
   *  gateway tells its own sockets first, so wait for this with eventually(). */
  sent(t?: string): Envelope[] {
    return this.redis.published
      .filter(({ fromServer }) => fromServer)
      .map(({ message }) => JSON.parse(message) as Envelope)
      .filter((envelope) => !t || envelope.t === t);
  }
}

/** Another replica that numbers its events, as src/gateway/redis-bus.ts does, so
 *  that a listener notices when one is missing. */
export class Publisher {
  private readonly i = randomUUID();
  private n = 0;

  constructor(private readonly bus: Bus) {}

  publish(t: string, d: unknown, a: Audience): void {
    this.bus.publish(t, d, a, { i: this.i, n: ++this.n });
  }

  /** Publishes something that never arrives. */
  lose(): void {
    this.n++;
  }

  /** Says how far it got, as every process does every 5 s. */
  tick(): void {
    this.bus.publish('_zk.internal.tick', {}, to.user('0'), { i: this.i, n: this.n });
  }
}

/** JSON as the servers write it: ids are strings. */
export function toJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? String(v) : v));
}
