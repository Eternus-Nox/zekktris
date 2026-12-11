import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VoiceState } from '@zekktris/client';
import {
  NO_ANSWER_ROSTER_WAIT_MS,
  RINGBACK_NO_ANSWER_MS,
  answeredInRoster,
  isRingingOut,
  nextPartnerSeen,
  resolveCallOverlay,
  shouldRingback,
  type PartnerSeen,
} from '../src/lib/callRing';

const ME = '1';
const PEER = '2';
const dm = { id: '100', type: 'dm' };
const groupDm = { id: '200', type: 'group_dm' };
const otherDm = { id: '300', type: 'dm' };

const vs = (userId: string, channelId: string): VoiceState => ({
  userId,
  channelId,
  guildId: null,
  sessionId: null,
  selfMute: false,
  selfDeaf: false,
});
const states = (...list: VoiceState[]) => Object.fromEntries(list.map((v) => [v.userId, v]));

describe('which call popup shows', () => {
  const base = { selfId: ME, dmChannels: [dm, groupDm, otherDm], partnerEverSeen: false };

  it('rings out while we wait alone in a 1:1 DM call', () => {
    expect(resolveCallOverlay({ ...base, myVoiceChannelId: dm.id, voiceStatesByUser: states(vs(ME, dm.id)) })).toEqual({
      incoming: null,
      outgoing: dm,
    });
  });

  it('shows nothing once they answer (the call bar takes over)', () => {
    const live = states(vs(ME, dm.id), vs(PEER, dm.id));
    expect(resolveCallOverlay({ ...base, myVoiceChannelId: dm.id, voiceStatesByUser: live })).toEqual({
      incoming: null,
      outgoing: null,
    });
  });

  it('does not flash "Calling…" while an answered call tears down', () => {
    // They hung up; our own state hasn't cleared yet.
    expect(
      resolveCallOverlay({ ...base, partnerEverSeen: true, myVoiceChannelId: dm.id, voiceStatesByUser: states(vs(ME, dm.id)) }),
    ).toEqual({ incoming: null, outgoing: null });
  });

  it('never rings a group DM, either way (the server never does)', () => {
    expect(
      resolveCallOverlay({ ...base, myVoiceChannelId: groupDm.id, voiceStatesByUser: states(vs(ME, groupDm.id)) }),
    ).toEqual({ incoming: null, outgoing: null });
    expect(
      resolveCallOverlay({ ...base, myVoiceChannelId: null, voiceStatesByUser: states(vs(PEER, groupDm.id)) }),
    ).toEqual({ incoming: null, outgoing: null });
  });

  it('rings in when someone waits in a 1:1 DM and we are in voice nowhere', () => {
    expect(resolveCallOverlay({ ...base, myVoiceChannelId: null, voiceStatesByUser: states(vs(PEER, otherDm.id)) })).toEqual({
      incoming: otherDm,
      outgoing: null,
    });
  });

  it('is never both: in voice we are never being rung', () => {
    // We're ringing out in one DM while someone waits in another.
    const r = resolveCallOverlay({
      ...base,
      myVoiceChannelId: dm.id,
      voiceStatesByUser: states(vs(ME, dm.id), vs('3', otherDm.id)),
    });
    expect(r).toEqual({ incoming: null, outgoing: dm });
    // In voice in a server channel: no popup at all.
    expect(
      resolveCallOverlay({ ...base, myVoiceChannelId: '999', voiceStatesByUser: states(vs(ME, '999'), vs('3', otherDm.id)) }),
    ).toEqual({ incoming: null, outgoing: null });
  });

  it('needs a signed-in user', () => {
    expect(
      resolveCallOverlay({ ...base, selfId: undefined, myVoiceChannelId: null, voiceStatesByUser: states(vs(PEER, dm.id)) }),
    ).toEqual({ incoming: null, outgoing: null });
  });
});

describe('the partner-seen latch', () => {
  it('latches once the partner shows up and stays latched for the rest of the call', () => {
    let latch: PartnerSeen | null = null;
    latch = nextPartnerSeen(latch, ME, dm.id, states(vs(ME, dm.id)));
    expect(latch).toEqual({ channelId: dm.id, seen: false });
    latch = nextPartnerSeen(latch, ME, dm.id, states(vs(ME, dm.id), vs(PEER, dm.id)));
    expect(latch).toEqual({ channelId: dm.id, seen: true });
    // They left; still seen.
    latch = nextPartnerSeen(latch, ME, dm.id, states(vs(ME, dm.id)));
    expect(latch?.seen).toBe(true);
  });

  it('starts over for a new call, and clears out of voice', () => {
    const seen: PartnerSeen = { channelId: dm.id, seen: true };
    expect(nextPartnerSeen(seen, ME, otherDm.id, states(vs(ME, otherDm.id)))).toEqual({ channelId: otherDm.id, seen: false });
    expect(nextPartnerSeen(seen, ME, null, {})).toBeNull();
    expect(nextPartnerSeen(seen, undefined, dm.id, {})).toBeNull();
  });
});

describe('ringback', () => {
  it('rings while we wait alone in a 1:1 DM call', () => {
    expect(isRingingOut(dm, ME, states(vs(ME, dm.id)))).toBe(true);
    expect(isRingingOut(dm, ME, states(vs(ME, dm.id), vs(PEER, dm.id)))).toBe(false);
    expect(isRingingOut(groupDm, ME, states(vs(ME, groupDm.id)))).toBe(false);
    expect(isRingingOut(dm, ME, states(vs(ME, otherDm.id)))).toBe(false);
    expect(isRingingOut(dm, undefined, states(vs(ME, dm.id)))).toBe(false);
  });

  it('plays only on the device that placed the call, and never deafened', () => {
    expect(shouldRingback({ ringing: true, placedHere: true, deafened: false })).toBe(true);
    // The caller's other signed-in devices show "Calling…" silently.
    expect(shouldRingback({ ringing: true, placedHere: false, deafened: false })).toBe(false);
    expect(shouldRingback({ ringing: true, placedHere: true, deafened: true })).toBe(false);
    expect(shouldRingback({ ringing: false, placedHere: true, deafened: false })).toBe(false);
  });

  it('gives up after a minute — longer than any callee rings', () => {
    expect(RINGBACK_NO_ANSWER_MS).toBe(60_000);
    // The iOS callee's ring declines at 45 s.
    expect(RINGBACK_NO_ANSWER_MS).toBeGreaterThan(45_000);
  });
});

describe('the no-answer hang-up asks the roster first', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps a call the server has the callee in — the answer the gateway lost', async () => {
    const roster = [vs(ME, dm.id), vs(PEER, dm.id)];
    expect(await answeredInRoster(async () => ({ voiceStates: roster }), dm.id, ME)).toBe(roster);
  });

  it('hangs up when only we are there, or only in some other channel', async () => {
    expect(await answeredInRoster(async () => ({ voiceStates: [vs(ME, dm.id)] }), dm.id, ME)).toBeNull();
    expect(await answeredInRoster(async () => ({ voiceStates: [] }), dm.id, ME)).toBeNull();
    expect(
      await answeredInRoster(async () => ({ voiceStates: [vs(ME, dm.id), vs(PEER, otherDm.id)] }), dm.id, ME),
    ).toBeNull();
  });

  it('hangs up when the roster can’t be read', async () => {
    expect(
      await answeredInRoster(
        () => Promise.reject(new Error('offline')),
        dm.id,
        ME,
      ),
    ).toBeNull();
  });

  it('does not wait on a dead connection past its limit', async () => {
    vi.useFakeTimers();
    let answer: VoiceState[] | null | undefined;
    void answeredInRoster(() => new Promise(() => undefined), dm.id, ME).then((r) => {
      answer = r;
    });
    await vi.advanceTimersByTimeAsync(NO_ANSWER_ROSTER_WAIT_MS - 1);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(answer).toBeNull();
    // Short against the cap itself: the caller isn't left on a silent "Calling…".
    expect(NO_ANSWER_ROSTER_WAIT_MS).toBeLessThanOrEqual(RINGBACK_NO_ANSWER_MS / 6);
  });
});
