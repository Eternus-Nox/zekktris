import { describe, expect, it } from 'vitest';
import type { Channel, Message, PendingPoke, PokeEventPayload, PublicUser } from '@zekktris/client';
import {
  isLegacyPoke,
  isNewerPokeId,
  mergeDmListPokes,
  ownMessageAnswers,
  pokeAge,
  pokeExpired,
  pokeRows,
  pokeVerb,
  unseenPokeEmoji,
  withPokeEvent,
  withPokeSeen,
  withPokeState,
  withoutPoke,
  type PendingPokes,
} from '../src/lib/pendingPokes';
import { appStateReducer, initialAppState } from '../src/state/AppState';

// Pending pokes (servers with READY features.poke_state): a poke stays in
// front of its recipient until answered — poking back, a live message in the
// DM — or dismissed; opening the DM only marks it seen. Without the feature
// the old rules stay: a live POKE sets it, opening the DM clears it.

type State = typeof initialAppState;
type Action = Parameters<typeof appStateReducer>[1];

const T0 = Date.parse('2026-12-08T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

function pending(id: string, extra: Partial<PendingPoke> = {}): PendingPoke {
  return {
    id,
    pokeType: 'poke',
    emoji: '👉',
    initiatorId: '200',
    createdAt: iso(T0 - 60_000),
    count: 1,
    seen: false,
    ...extra,
  };
}

function pokeEvent(channelId: string, extra: Partial<PokeEventPayload> = {}): PokeEventPayload {
  return {
    channel_id: channelId,
    poke_type: 'poke',
    emoji: '👉',
    initiator_id: '200',
    initiator_name: 'Alice',
    ...extra,
  };
}

function user(id: string, displayName: string): PublicUser {
  return {
    id,
    username: displayName.toLowerCase(),
    displayName,
    avatarUrl: null,
  } as unknown as PublicUser;
}

function dm(id: string, extra: Partial<Channel> = {}): Channel {
  return {
    id,
    type: 'dm',
    guildId: null,
    name: null,
    lastMessageId: null,
    recipients: [user('200', 'Alice')],
    ...extra,
  } as unknown as Channel;
}

function msg(id: string, channelId: string, extra: Partial<Message> = {}): Message {
  return {
    id,
    channelId,
    authorId: '100',
    author: null,
    type: 'default',
    content: 'hi',
    nonce: 'n1',
    ...extra,
  } as unknown as Message;
}

function run(state: State, ...actions: Action[]): State {
  return actions.reduce((s, a) => appStateReducer(s, a), state);
}

describe('pending pokes: ids and words', () => {
  it("tells an older server's poke (no id) from one the server keeps", () => {
    expect(isLegacyPoke(pending(''))).toBe(true);
    expect(isLegacyPoke(pending('500'))).toBe(false);
    expect(isLegacyPoke(undefined)).toBe(false);
  });

  it('orders snowflakes as numbers, and never an id-less poke', () => {
    expect(isNewerPokeId('1000', '999')).toBe(true);
    expect(isNewerPokeId('999', '1000')).toBe(false);
    expect(isNewerPokeId('5', '5')).toBe(false);
    expect(isNewerPokeId('', '5')).toBe(false);
    expect(isNewerPokeId('5', '')).toBe(false);
  });

  it('reads each variant the way the push does, an unknown one as a poke', () => {
    expect(pokeVerb('poke')).toBe('poked you');
    expect(pokeVerb('heart')).toBe('sent you a heart');
    expect(pokeVerb('fire')).toBe('sent you fire');
    expect(pokeVerb('mystery')).toBe('poked you');
  });

  it('says how long ago in the history style', () => {
    expect(pokeAge(iso(T0 - 10_000), T0)).toBe('just now');
    expect(pokeAge(iso(T0 - 50_000), T0)).toBe('1m');
    expect(pokeAge(iso(T0 - 59 * 60_000 - 59_000), T0)).toBe('59m');
    expect(pokeAge(iso(T0 - 2 * 3600_000), T0)).toBe('2h');
    expect(pokeAge(iso(T0 - 3 * 86400_000), T0)).toBe('3d');
    // A clock a little behind the server never shows a negative age.
    expect(pokeAge(iso(T0 + 5_000), T0)).toBe('just now');
    expect(pokeAge('nonsense', T0)).toBe('');
  });

  it('expires with the server after 72 hours', () => {
    expect(pokeExpired(pending('1', { createdAt: iso(T0 - 71 * 3600_000) }), T0)).toBe(false);
    expect(pokeExpired(pending('1', { createdAt: iso(T0 - 72 * 3600_000) }), T0)).toBe(true);
  });
});

describe('pending pokes: a live POKE', () => {
  it('makes the DM pending and unseen', () => {
    const next = withPokeEvent({}, pokeEvent('1', { id: '500', created_at: iso(T0) }), T0 + 5);
    expect(next['1']).toEqual({
      id: '500',
      pokeType: 'poke',
      emoji: '👉',
      initiatorId: '200',
      createdAt: iso(T0),
      count: 1,
      seen: false,
    });
  });

  it('upserts by id: the same poke again, or an older one late, changes nothing', () => {
    const held: PendingPokes = { '1': pending('500', { seen: true }) };
    expect(withPokeEvent(held, pokeEvent('1', { id: '500' }), T0)).toBe(held);
    expect(withPokeEvent(held, pokeEvent('1', { id: '499' }), T0)).toBe(held);
  });

  it('a newer poke replaces it, unseen again, and counts', () => {
    const held: PendingPokes = { '1': pending('500', { seen: true, count: 2 }) };
    const next = withPokeEvent(
      held,
      pokeEvent('1', { id: '501', poke_type: 'heart', emoji: '❤️' }),
      T0,
    );
    expect(next['1']).toMatchObject({
      id: '501',
      pokeType: 'heart',
      emoji: '❤️',
      count: 3,
      seen: false,
    });
    // The server keeps 6.
    const many: PendingPokes = { '1': pending('500', { count: 6 }) };
    expect(withPokeEvent(many, pokeEvent('1', { id: '501' }), T0)['1']!.count).toBe(6);
  });

  it("stamps an older server's poke (no id, no time) with when it arrived", () => {
    const next = withPokeEvent({}, pokeEvent('1'), T0);
    expect(next['1']).toMatchObject({ id: '', createdAt: iso(T0), count: 1, seen: false });
    // Each one counts: there's no id to tell them apart.
    expect(withPokeEvent(next, pokeEvent('1'), T0 + 1000)['1']!.count).toBe(2);
  });
});

describe('pending pokes: POKE_STATE', () => {
  const wire = (id: string, seen: boolean, count = 1) => ({
    id,
    poke_type: 'wave',
    emoji: '👋',
    initiator_id: '200',
    created_at: iso(T0),
    count,
    seen,
  });

  it('sets what the server says is pending, seen or not', () => {
    const next = withPokeState({}, { channel_id: '1', pending: wire('500', true, 2) });
    expect(next['1']).toEqual({
      id: '500',
      pokeType: 'wave',
      emoji: '👋',
      initiatorId: '200',
      createdAt: iso(T0),
      count: 2,
      seen: true,
    });
  });

  it('null: answered or dismissed on another device', () => {
    const held: PendingPokes = { '1': pending('500'), '2': pending('600') };
    const next = withPokeState(held, { channel_id: '1', pending: null });
    expect(next).toEqual({ '2': pending('600') });
    expect(withPokeState(next, { channel_id: '1', pending: null })).toBe(next);
  });

  it('a report about an older poke than ours keeps ours (it was read before ours was stored)', () => {
    const held: PendingPokes = { '1': pending('501') };
    expect(withPokeState(held, { channel_id: '1', pending: wire('500', true) })).toBe(held);
  });

  it('the same state again changes nothing', () => {
    const held = withPokeState({}, { channel_id: '1', pending: wire('500', true) });
    expect(withPokeState(held, { channel_id: '1', pending: wire('500', true) })).toBe(held);
  });

  it('seen and removed locally', () => {
    const held: PendingPokes = { '1': pending('500') };
    const seen = withPokeSeen(held, '1');
    expect(seen['1']!.seen).toBe(true);
    expect(withPokeSeen(seen, '1')).toBe(seen);
    expect(withPokeSeen(held, 'nope')).toBe(held);
    expect(withoutPoke(seen, '1')).toEqual({});
    expect(withoutPoke(seen, 'nope')).toBe(seen);
  });
});

describe('pending pokes: the DM list', () => {
  it('with the feature, the list is the truth', () => {
    const held: PendingPokes = { '1': pending('400'), '9': pending('900') };
    const next = mergeDmListPokes(
      held,
      [dm('1', { pendingPoke: pending('500', { seen: true }) }), dm('2'), dm('9')],
      new Set(),
      true,
    );
    expect(next).toEqual({ '1': pending('500', { seen: true }) });
  });

  it('keeps what moved while the list was in flight', () => {
    // DM 1 got a newer poke over the socket meanwhile; DM 2 was dismissed
    // here meanwhile (nothing held): the list's older word loses on both.
    const held: PendingPokes = { '1': pending('501') };
    const next = mergeDmListPokes(
      held,
      [dm('1', { pendingPoke: pending('500') }), dm('2', { pendingPoke: pending('600') })],
      new Set(['1', '2']),
      true,
    );
    expect(next).toEqual({ '1': pending('501') });
  });

  it('a DM that left the list drops out even when kept', () => {
    const held: PendingPokes = { '1': pending('501') };
    expect(mergeDmListPokes(held, [dm('2')], new Set(['1']), true)).toEqual({});
  });

  it('without the feature, the session keeps its pokes (minus DMs that left the list)', () => {
    const held: PendingPokes = { '1': pending(''), '3': pending('') };
    expect(mergeDmListPokes(held, [dm('1'), dm('2')], new Set(), false)).toEqual({
      '1': pending(''),
    });
  });

  it("trusts a list that carries pendingPoke even before READY's flag", () => {
    const next = mergeDmListPokes({}, [dm('1', { pendingPoke: pending('500') })], new Set(), false);
    expect(next).toEqual({ '1': pending('500') });
  });

  it('ignores group DMs and anything malformed', () => {
    const next = mergeDmListPokes(
      {},
      [
        dm('1', { type: 'group_dm', pendingPoke: pending('500') } as Partial<Channel>),
        dm('2', { pendingPoke: { id: 5 } as unknown as PendingPoke }),
      ],
      new Set(),
      true,
    );
    expect(next).toEqual({});
  });

  it('returns the same map when nothing changed', () => {
    const held: PendingPokes = { '1': pending('500') };
    expect(
      mergeDmListPokes(held, [dm('1', { pendingPoke: pending('500') })], new Set(), true),
    ).toBe(held);
  });
});

describe('pending pokes: our own message', () => {
  const p = pending('500');

  it('a live send answers the poke', () => {
    expect(ownMessageAnswers(p, msg('600', '1'))).toBe(true);
    expect(ownMessageAnswers(p, msg('600', '1', { type: 'reply' }))).toBe(true);
  });

  it('a scheduled message firing (no nonce) does not — the server agrees', () => {
    expect(ownMessageAnswers(p, msg('600', '1', { nonce: null }))).toBe(false);
    expect(ownMessageAnswers(p, msg('600', '1', { nonce: undefined }))).toBe(false);
  });

  it('nor does a notice the server posts, or a message from before the poke', () => {
    expect(ownMessageAnswers(p, msg('600', '1', { type: 'system_pet' }))).toBe(false);
    expect(ownMessageAnswers(p, msg('600', '1', { type: 'system_disappearing' }))).toBe(false);
    expect(ownMessageAnswers(p, msg('499', '1'))).toBe(false);
  });

  it('nothing pending, nothing to answer', () => {
    expect(ownMessageAnswers(undefined, msg('600', '1'))).toBe(false);
  });

  it("an older server's poke (no id) is answered by any live send", () => {
    expect(ownMessageAnswers(pending(''), msg('600', '1'))).toBe(true);
  });
});

describe('pending pokes: the rows of the inbox and the Home badge', () => {
  const channels = [
    dm('1', { recipients: [user('200', 'Alice')] }),
    dm('2', { recipients: [user('300', 'Bob')] }),
    dm('3', { recipients: [user('400', 'Cleo')] }),
  ];
  const none = () => false;

  it('newest first, one per DM, named as the viewer names them', () => {
    const held: PendingPokes = {
      '1': pending('500', { createdAt: iso(T0 - 3600_000) }),
      '2': pending('600', { initiatorId: '300', createdAt: iso(T0 - 60_000) }),
    };
    const rows = pokeRows(held, channels, none, { '200': 'Al' }, T0);
    expect(rows.map((r) => [r.channelId, r.name])).toEqual([
      ['2', 'Bob'],
      ['1', 'Al'],
    ]);
    expect(rows[0]!.user?.id).toBe('300');
  });

  it('leaves out muted DMs, DMs not on the list, and expired pokes', () => {
    const held: PendingPokes = {
      '1': pending('500'),
      '2': pending('600', { initiatorId: '300' }),
      '3': pending('700', { initiatorId: '400', createdAt: iso(T0 - 73 * 3600_000) }),
      '9': pending('900'),
    };
    const rows = pokeRows(held, channels, (cid) => cid === '2', {}, T0);
    expect(rows.map((r) => r.channelId)).toEqual(['1']);
  });

  it("the badge is the newest unseen poke's emoji, outside muted DMs", () => {
    const held: PendingPokes = {
      '1': pending('500', { emoji: '👉', createdAt: iso(T0 - 3600_000) }),
      '2': pending('600', { emoji: '❤️', createdAt: iso(T0 - 60_000) }),
      '3': pending('700', { emoji: '🔥', createdAt: iso(T0), seen: true }),
    };
    expect(unseenPokeEmoji(held, none)).toBe('❤️');
    expect(unseenPokeEmoji(held, (cid) => cid === '2')).toBe('👉');
    expect(unseenPokeEmoji({ '3': held['3']! }, none)).toBeNull();
    expect(unseenPokeEmoji({}, none)).toBeNull();
  });
});

describe('pending pokes in the AppState reducer', () => {
  const on = run(initialAppState, { type: 'POKE_FEATURE_SET', enabled: true });

  it('starts empty, off, and resets with the account', () => {
    expect(initialAppState.pendingPokes).toEqual({});
    expect(initialAppState.pokeStateEnabled).toBe(false);
    const s = run(
      on,
      { type: 'POKE_RECEIVED', payload: pokeEvent('1', { id: '500' }), receivedAt: T0 },
      { type: 'RESET' },
    );
    expect(s.pendingPokes).toEqual({});
    expect(s.pokeStateEnabled).toBe(false);
  });

  it('hydrates from the DM list, then follows POKE and POKE_STATE', () => {
    let s = run(on, {
      type: 'DMS_SET',
      channels: [dm('1', { pendingPoke: pending('500') }), dm('2')],
    });
    expect(s.pendingPokes['1']?.id).toBe('500');
    s = run(s, { type: 'POKE_RECEIVED', payload: pokeEvent('2', { id: '600' }), receivedAt: T0 });
    expect(Object.keys(s.pendingPokes).sort()).toEqual(['1', '2']);
    // Seen on another device; then answered there.
    s = run(s, {
      type: 'POKE_STATE_SET',
      payload: {
        channel_id: '1',
        pending: {
          id: '500',
          poke_type: 'poke',
          emoji: '👉',
          initiator_id: '200',
          created_at: iso(T0),
          count: 1,
          seen: true,
        },
      },
    });
    expect(s.pendingPokes['1']?.seen).toBe(true);
    s = run(s, { type: 'POKE_STATE_SET', payload: { channel_id: '1', pending: null } });
    expect(s.pendingPokes['1']).toBeUndefined();
    expect(s.pendingPokes['2']).toBeDefined();
  });

  it('a DMS_SET keeps what moved while it was in flight', () => {
    let s = run(on, {
      type: 'POKE_RECEIVED',
      payload: pokeEvent('1', { id: '501' }),
      receivedAt: T0,
    });
    s = run(s, {
      type: 'DMS_SET',
      channels: [dm('1', { pendingPoke: pending('500') })],
      keepPokes: ['1'],
    });
    expect(s.pendingPokes['1']?.id).toBe('501');
  });

  it('opening the DM only marks it seen, with the feature', () => {
    let s = run(on, {
      type: 'POKE_RECEIVED',
      payload: pokeEvent('1', { id: '500' }),
      receivedAt: T0,
    });
    s = run(s, { type: 'POKE_LEGACY_CLEAR', channelId: '1' });
    expect(s.pendingPokes['1']).toBeDefined();
    s = run(s, { type: 'POKE_PENDING_SEEN', channelId: '1' });
    expect(s.pendingPokes['1']?.seen).toBe(true);
  });

  it("a kept poke survives a DM opened before READY's flag lands (a page loaded straight into it)", () => {
    // The DM list came first and carried it; READY hasn't said poke_state yet.
    let s = run(initialAppState, {
      type: 'DMS_SET',
      channels: [dm('1', { pendingPoke: pending('500') })],
    });
    expect(s.pokeStateEnabled).toBe(false);
    s = run(s, { type: 'POKE_LEGACY_CLEAR', channelId: '1' });
    expect(s.pendingPokes['1']?.id).toBe('500');
  });

  it('without the feature, opening (or acking) the DM clears it as before', () => {
    let s = run(initialAppState, {
      type: 'POKE_RECEIVED',
      payload: pokeEvent('1'),
      receivedAt: T0,
    });
    expect(s.pendingPokes['1']?.emoji).toBe('👉');
    // The DM list of an older server knows nothing about pokes: kept.
    s = run(s, { type: 'DMS_SET', channels: [dm('1')] });
    expect(s.pendingPokes['1']).toBeDefined();
    s = run(s, { type: 'POKE_LEGACY_CLEAR', channelId: '1' });
    expect(s.pendingPokes['1']).toBeUndefined();
  });

  it('our own live message answers it; a scheduled one firing does not', () => {
    let s = run(on, {
      type: 'POKE_RECEIVED',
      payload: pokeEvent('1', { id: '500' }),
      receivedAt: T0,
    });
    const before = s;
    s = run(s, { type: 'POKE_OWN_MESSAGE', message: msg('600', '1', { nonce: null }) });
    expect(s).toBe(before);
    s = run(s, { type: 'POKE_OWN_MESSAGE', message: msg('601', '1') });
    expect(s.pendingPokes['1']).toBeUndefined();
  });

  it('our own poke (POKE_PENDING_REMOVE) answers it; a refused dismiss puts it back', () => {
    let s = run(on, {
      type: 'POKE_RECEIVED',
      payload: pokeEvent('1', { id: '500' }),
      receivedAt: T0,
    });
    const held = s.pendingPokes['1']!;
    s = run(s, { type: 'POKE_PENDING_REMOVE', channelId: '1' });
    expect(s.pendingPokes['1']).toBeUndefined();
    s = run(s, { type: 'POKE_PENDING_RESTORE', channelId: '1', pending: held });
    expect(s.pendingPokes['1']).toEqual(held);
    // …but never over a newer one that came meanwhile.
    s = run(
      s,
      { type: 'POKE_PENDING_REMOVE', channelId: '1' },
      { type: 'POKE_RECEIVED', payload: pokeEvent('1', { id: '700' }), receivedAt: T0 },
      { type: 'POKE_PENDING_RESTORE', channelId: '1', pending: held },
    );
    expect(s.pendingPokes['1']?.id).toBe('700');
  });

  it('a closed DM takes its poke with it', () => {
    let s = run(on, { type: 'DMS_SET', channels: [dm('1', { pendingPoke: pending('500') })] });
    s = run(s, { type: 'CHANNEL_REMOVE', channelId: '1', guildId: null });
    expect(s.pendingPokes).toEqual({});
  });

  it('no-ops keep the same state object (no re-render)', () => {
    const s = run(on, {
      type: 'POKE_RECEIVED',
      payload: pokeEvent('1', { id: '500' }),
      receivedAt: T0,
    });
    expect(
      run(s, { type: 'POKE_RECEIVED', payload: pokeEvent('1', { id: '500' }), receivedAt: T0 }),
    ).toBe(s);
    expect(run(s, { type: 'POKE_PENDING_REMOVE', channelId: '9' })).toBe(s);
    expect(run(s, { type: 'POKE_PENDING_SEEN', channelId: '9' })).toBe(s);
    expect(run(s, { type: 'POKE_FEATURE_SET', enabled: true })).toBe(s);
  });
});
