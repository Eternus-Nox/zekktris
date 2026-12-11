/**
 * Call ring decisions
 * -------------------
 * Which call popup the app shows (GlobalCallOverlay) and when the caller
 * hears ringback (OutgoingCallModal), worked out from the voice-state
 * snapshot alone. Pure — no React, no audio — so test/callRing.test.ts
 * holds the truth tables. The same rules as iOS CallRingback.shouldRing and
 * Android Ringback.shouldRingback.
 */

import type { VoiceState } from '@zekktris/client';

/**
 * An unanswered 1:1 call hangs up by itself after this long, with "No
 * answer". Longer than the iOS callee's 45 s ring (which declines on the
 * server), so in practice it ends calls to web and Android callees, which
 * never time out on their own and would let a caller ring forever. The
 * hang-up is an ordinary leave, so the server still records the missed
 * call. iOS CallRingback.noAnswerSeconds, Android Ringback.CAP_MS.
 */
export const RINGBACK_NO_ANSWER_MS = 60_000;

/** The parts of a channel the ring decisions read. */
export interface RingChannel {
  id: string;
  type: string;
}

/** Whether anyone but `selfId` has a voice state in `channelId`. */
export function othersInCall(
  voiceStatesByUser: Record<string, VoiceState>,
  channelId: string,
  selfId: string,
): boolean {
  for (const v of Object.values(voiceStatesByUser)) {
    if (v.channelId === channelId && v.userId !== selfId) return true;
  }
  return false;
}

/**
 * "Has the partner been in THIS call yet?" — the teardown-flash latch.
 *
 * A ring-out is "I'm in voice and the partner has never picked up yet." But
 * `in voice && partner absent` is ALSO briefly true while a call ENDS: when
 * either side hangs up, the partner's voice state clears (via the gateway) a
 * beat before our own does, and for that window we look exactly like a
 * fresh ring-out — the "Calling…" popup (and its ringback) would flash. So
 * once the partner has been seen, absence means "ending", not "ringing".
 * Starts over for every call (a new channel) and clears out of voice.
 */
export interface PartnerSeen {
  channelId: string;
  seen: boolean;
}

export function nextPartnerSeen(
  prev: PartnerSeen | null,
  selfId: string | undefined,
  myVoiceChannelId: string | null,
  voiceStatesByUser: Record<string, VoiceState>,
): PartnerSeen | null {
  if (!myVoiceChannelId || !selfId) return null;
  const base = prev && prev.channelId === myVoiceChannelId ? prev : { channelId: myVoiceChannelId, seen: false };
  if (base.seen) return base;
  return othersInCall(voiceStatesByUser, myVoiceChannelId, selfId) ? { channelId: myVoiceChannelId, seen: true } : base;
}

/**
 * The call popup to show, if any:
 *
 *   Incoming: there's a 1:1 DM where someone else is in voice and we are in
 *     voice nowhere — we're being rung. First match wins; after an answer or
 *     a decline the next one surfaces.
 *   Outgoing: we're in voice in a 1:1 DM with nobody else there, and the
 *     partner hasn't been there during this call (`partnerEverSeen`, see
 *     nextPartnerSeen) — we're ringing out.
 *
 * Mutually exclusive: incoming needs us out of voice, outgoing in it. Group
 * DMs get neither — the server never rings them.
 */
export function resolveCallOverlay<C extends RingChannel>(input: {
  selfId: string | undefined;
  myVoiceChannelId: string | null;
  dmChannels: readonly C[];
  voiceStatesByUser: Record<string, VoiceState>;
  partnerEverSeen: boolean;
}): { incoming: C | null; outgoing: C | null } {
  const { selfId, myVoiceChannelId, dmChannels, voiceStatesByUser, partnerEverSeen } = input;
  const none = { incoming: null, outgoing: null };
  if (!selfId) return none;

  if (myVoiceChannelId) {
    // In voice: a ring-out, or nothing (a call that's up — DmCallBar shows
    // it — or voice somewhere that isn't a 1:1 DM).
    const ch = dmChannels.find((c) => c.id === myVoiceChannelId && c.type === 'dm');
    if (!ch || othersInCall(voiceStatesByUser, ch.id, selfId)) return none;
    // Partner seen and gone: the call is tearing down, not ringing out.
    return partnerEverSeen ? none : { incoming: null, outgoing: ch };
  }

  for (const c of dmChannels) {
    if (c.type !== 'dm') continue;
    // We're in voice nowhere, so any voice state in it is someone else's.
    for (const v of Object.values(voiceStatesByUser)) {
      if (v.channelId === c.id) return { incoming: c, outgoing: null };
    }
  }
  return none;
}

/**
 * Whether the caller's popup is ringing in `channel`: a 1:1 DM ("dm" — a
 * group DM never rings) that we're in voice in, with nobody else there yet.
 * OutgoingCallModal's own gate; GlobalCallOverlay has already applied the
 * teardown latch before mounting it.
 */
export function isRingingOut(
  channel: RingChannel,
  selfId: string | undefined,
  voiceStatesByUser: Record<string, VoiceState>,
): boolean {
  if (!selfId || channel.type !== 'dm') return false;
  if (voiceStatesByUser[selfId]?.channelId !== channel.id) return false;
  return !othersInCall(voiceStatesByUser, channel.id, selfId);
}

/**
 * Whether THIS device plays the ringback: the call is ringing out, this is
 * the device that placed it — the caller's other signed-in devices show
 * "Calling…" too (voice states are per user), but only the one in the call
 * should make a sound (voice.ts isSelfVoiceTarget) — and the caller isn't
 * deafened (deafened means no audio at all). Silent mode doesn't silence it:
 * it's call-progress audio, as in the phone's own dialer.
 */
export function shouldRingback(input: { ringing: boolean; placedHere: boolean; deafened: boolean }): boolean {
  return input.ringing && input.placedHere && !input.deafened;
}

/** How long the no-answer hang-up waits on its last look at the roster. */
export const NO_ANSWER_ROSTER_WAIT_MS = 5_000;

/**
 * The no-answer hang-up's last look before it ends the call: the server's
 * roster for it. The answer the gateway never delivered (a lost or late
 * VOICE_STATE_UPDATE) is there — and a callee still connecting to LiveKit,
 * who has answered but isn't in the room yet. Returns that roster, to merge
 * in so the call goes on as answered, or null to hang up: nobody else there,
 * or no reply within `waitMs` (a dead connection must not keep a caller
 * ringing out) or an error — no answer, as far as anyone can tell.
 */
export async function answeredInRoster(
  fetchRoster: () => Promise<{ voiceStates: VoiceState[] }>,
  channelId: string,
  selfId: string | undefined,
  waitMs: number = NO_ANSWER_ROSTER_WAIT_MS,
): Promise<VoiceState[] | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
  });
  try {
    const r = await Promise.race([fetchRoster(), gaveUp]);
    if (!r) return null;
    return r.voiceStates.some((v) => v.channelId === channelId && v.userId !== selfId) ? r.voiceStates : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
