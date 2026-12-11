/**
 * GlobalCallOverlay
 * -----------------
 * Mounts the IncomingCallModal / OutgoingCallModal at the application
 * root so call popups appear no matter which view the user is on.
 *
 * The per-channel modals (IncomingCallModal, OutgoingCallModal) gate
 * their own visibility on the specific channel they're passed. This
 * wrapper scans ALL DM channels to find the one (if any) currently
 * in a calling state, then forwards that channel to the appropriate
 * modal.
 *
 * Detection rules (lib/callRing.ts resolveCallOverlay, where the tests
 * hold them) — these mirror the gates inside each modal, lifted to a
 * global scope:
 *
 *   Incoming: there exists a 1:1 DM channel where another user is in
 *     voice AND the current user is not in voice anywhere. The user
 *     is being rung; surface the modal so they can answer or decline.
 *
 *   Outgoing: the current user is in voice inside a 1:1 DM channel
 *     AND no other recipient is in voice in that same channel. The
 *     user is ringing out; surface the hangup modal.
 *
 * Incoming and outgoing are mutually exclusive — incoming requires
 * the user NOT to be in voice, outgoing requires them TO be in voice.
 *
 * Multi-call edge case: if two different DMs are ringing the user
 * simultaneously, we pick the first one we find. After the user
 * accepts or declines, the scan re-evaluates and surfaces the next
 * one automatically.
 */

import { useMemo, useRef } from 'react';
import { useAuth } from '../auth/AuthContext';
import { useAppStateSelector, selfVoiceState } from '../state/AppState';
import { nextPartnerSeen, resolveCallOverlay, type PartnerSeen } from '../lib/callRing';
import { IncomingCallModal } from './IncomingCallModal';
import { OutgoingCallModal } from './OutgoingCallModal';

export function GlobalCallOverlay() {
  // Mounted unconditionally in the Shell — subscribe only to the two
  // slices the call scan reads (voice states + DM list) instead of the
  // whole state, so unrelated dispatches don't re-render it.
  const voiceStatesByUser = useAppStateSelector((v) => v.state.voiceStatesByUser);
  const dmChannels = useAppStateSelector((v) => v.state.dmChannels);
  const { user } = useAuth();
  const selfId = user?.id;
  const myVoiceChannelId = selfVoiceState(voiceStatesByUser, selfId)?.channelId ?? null;

  // ── Teardown-flash guard ──────────────────────────────────────────────
  //
  // Without it a normal hang-up briefly re-shows the "Calling…" modal (with
  // ringback) before our own voice state clears — reads as "it called them
  // again for a second then ended." The rule is lib/callRing nextPartnerSeen;
  // kept in a ref (not state — it must not trigger a re-render) and updated
  // idempotently during render from the current voice snapshot. Mirrors the
  // Shell DM-call auto-end's partnerWasHereRef.
  const partnerSeenRef = useRef<PartnerSeen | null>(null);
  partnerSeenRef.current = nextPartnerSeen(partnerSeenRef.current, selfId, myVoiceChannelId, voiceStatesByUser);
  const partnerEverSeen = partnerSeenRef.current?.seen ?? false;

  // Resolve incoming and outgoing channels in one pass (lib/callRing
  // resolveCallOverlay). useMemo gates the work on the inputs the scan
  // actually reads, so typing indicators, message arrivals, etc. don't
  // re-run it.
  const { incoming: incomingChannel, outgoing: outgoingChannel } = useMemo(
    () => resolveCallOverlay({ selfId, myVoiceChannelId, dmChannels, voiceStatesByUser, partnerEverSeen }),
    [selfId, myVoiceChannelId, dmChannels, voiceStatesByUser, partnerEverSeen],
  );

  return (
    <>
      {incomingChannel && <IncomingCallModal channel={incomingChannel} />}
      {outgoingChannel && <OutgoingCallModal channel={outgoingChannel} />}
    </>
  );
}
