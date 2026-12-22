import { describe, it, expect, afterEach } from 'vitest';
import { z } from 'zod';
import { boundedArray } from '../src/lib/boundedArray';
import { redactSnapshot } from '../src/services/reports';
import {
  eventAudience,
  publishEventCreate,
  publishEventDelete,
  publishEventUpdate,
} from '../src/services/events';
import { eventBus, setEventBus, type PublishedEvent } from '../src/gateway/bus';

describe('boundedArray', () => {
  const ids = boundedArray(z.array(z.string().regex(/^\d+$/)), 3);

  it('passes a list within the cap through the item schema', () => {
    expect(ids.parse(['1', '2', '3'])).toEqual(['1', '2', '3']);
    expect(ids.safeParse(['1', 'x']).success).toBe(false);
    expect(ids.safeParse('1').success).toBe(false);
  });

  it('refuses an over-long list without looking at its items', () => {
    let seen = 0;
    const counted = boundedArray(
      z.array(
        z.string().refine(() => {
          seen++;
          return true;
        }),
      ),
      3,
    );
    const r = counted.safeParse(['1', '2', '3', '4', 'x']);
    expect(r.success).toBe(false);
    expect(seen).toBe(0);
    if (!r.success) {
      expect(r.error.issues).toHaveLength(1);
      expect(r.error.issues[0]?.code).toBe('too_big');
    }
  });

  it('keeps the inner array rules', () => {
    const nonEmpty = boundedArray(z.array(z.number()).min(1), 5);
    expect(nonEmpty.safeParse([]).success).toBe(false);
    expect(nonEmpty.parse([1])).toEqual([1]);
  });
});

describe('redactSnapshot', () => {
  const report = { id: 1n, channelId: 10n, messageContent: 'secret words' };

  it('keeps the snapshot for a moderator who can read the channel', () => {
    expect(redactSnapshot(report, new Set([10n])).messageContent).toBe('secret words');
    expect(redactSnapshot(report, 'all').messageContent).toBe('secret words');
  });

  it('leaves it out for one who cannot', () => {
    const out = redactSnapshot(report, new Set([11n]));
    expect(out.messageContent).toBeNull();
    // Everything else stays as it was.
    expect(out.id).toBe(1n);
    expect(out.channelId).toBe(10n);
    expect(report.messageContent).toBe('secret words');
  });

  it('leaves it out when the channel is unknown, unless the viewer sees everything', () => {
    const noChannel = { ...report, channelId: null };
    expect(redactSnapshot(noChannel, new Set([10n])).messageContent).toBeNull();
    expect(redactSnapshot(noChannel, 'all').messageContent).toBe('secret words');
  });
});

describe('scheduled event broadcasts', () => {
  const original = eventBus();
  afterEach(() => setEventBus(original));

  function capture(): PublishedEvent[] {
    const out: PublishedEvent[] = [];
    setEventBus({
      publish: (e) => out.push(e),
      publishRemote: () => undefined,
      subscribe: () => () => undefined,
    });
    return out;
  }

  it('goes to the channel for an event in one, to the guild otherwise', () => {
    expect(eventAudience({ guildId: 1n, locationChannelId: 5n })).toEqual({
      kind: 'channel',
      channelId: 5n,
      guildId: 1n,
    });
    expect(eventAudience({ guildId: 1n, locationChannelId: null })).toEqual({
      kind: 'guild',
      guildId: 1n,
    });
  });

  it('publishes create, update and delete to the event audience', () => {
    const out = capture();
    const ev = { id: 9n, guildId: 1n, locationChannelId: 5n };
    publishEventCreate(ev, { id: '9' });
    publishEventUpdate(ev, ev, { id: '9' });
    publishEventDelete(ev);
    expect(out.map((e) => e.t)).toEqual([
      'SCHEDULED_EVENT_CREATE',
      'SCHEDULED_EVENT_UPDATE',
      'SCHEDULED_EVENT_DELETE',
    ]);
    for (const e of out) expect(e.audience).toEqual({ kind: 'channel', channelId: 5n, guildId: 1n });
    // Same delete payload the clients already read.
    expect(out[2]?.d).toEqual({ event_id: '9', guild_id: '1' });
  });

  it('takes a moved event away from its old audience before updating the new one', () => {
    const out = capture();
    const before = { guildId: 1n, locationChannelId: null };
    const after = { id: 9n, guildId: 1n, locationChannelId: 5n };
    publishEventUpdate(before, after, { id: '9' });
    expect(out.map((e) => [e.t, e.audience.kind])).toEqual([
      ['SCHEDULED_EVENT_DELETE', 'guild'],
      ['SCHEDULED_EVENT_UPDATE', 'channel'],
    ]);
  });

  it('sends a plain update when the event stays put', () => {
    const out = capture();
    const ev = { id: 9n, guildId: 1n, locationChannelId: 5n };
    publishEventUpdate(null, ev, { id: '9' });
    publishEventUpdate({ guildId: 1n, locationChannelId: 5n }, ev, { id: '9' });
    expect(out.map((e) => e.t)).toEqual(['SCHEDULED_EVENT_UPDATE', 'SCHEDULED_EVENT_UPDATE']);
  });
});
