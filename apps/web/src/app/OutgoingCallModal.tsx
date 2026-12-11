/**
 * OutgoingCallModal
 * -----------------
 * Centered ringing screen shown to the caller of a 1:1 DM. Replaces
 * the previous OutgoingCallStrip (a row above the composer) with a
 * full-screen popup that mirrors IncomingCallModal — caller and
 * callee both see a consistent prominent UI during the ring phase.
 *
 * UX:
 *   - Large callee avatar (96px) with alien-pulse ring.
 *   - Quiet grey "Calling…" subtitle (no pulsing dot — iOS parity).
 *   - One large red Cancel button (no Accept — the caller initiated
 *     the call; the only positive action here is canceling it).
 *
 * The modal automatically goes away the moment the partner answers
 * (call becomes active, DmCallBar at the top takes over) or the
 * caller hangs up.
 *
 * Ringback (lib/sounds startRingback; when: lib/callRing shouldRingback):
 * only on the device that placed the call — the caller's other signed-in
 * devices show this modal too, silently — and not while deafened. Every
 * shell plays it, the Capacitor Android wrapper included (no native shell
 * makes an outgoing ringback of its own). Unanswered for
 * RINGBACK_NO_ANSWER_MS, the call hangs up with "No answer" — after a last
 * look at the server's roster (callRing answeredInRoster).
 *
 * Answered is read from the voice states AND from LiveKit (voice.ts
 * subscribeRemoteParticipants): someone else in this call's room is an
 * answer even when their VOICE_STATE_UPDATE was lost or is late (a gateway
 * resume, a zombie socket) — until the 10 s roster reconcile brings it, the
 * caller would hear ringback over them, and the no-answer hang-up could end
 * a call they had joined. Latched for the call, as on iOS
 * (onRemoteParticipantSeen): no "Calling…", ringback or hang-up after it.
 *
 * Hangup: AppState's hangUpCall (the modal goes at the click, the
 * teardown and the server leave run behind it) + a "Call ended" toast
 * once the server has us out.
 * The black-hole-swallow animation lives on the VoiceView side and
 * fires when the user hangs up an answered call; here the call is
 * still ringing, so we just exit cleanly.
 */

import { useState, useEffect, useRef } from 'react';
import { type Channel } from '@zekktris/client';
import { useAuth } from '../auth/AuthContext';
import { useAppState, selfVoiceState } from '../state/AppState';
import { useToasts } from '../state/Toasts';
import { startRingback, stopRingback } from '../lib/sounds';
import { isDeafened, isSelfVoiceTarget, subscribeRemoteParticipants } from '../lib/voice';
import { RINGBACK_NO_ANSWER_MS, answeredInRoster, isRingingOut, shouldRingback } from '../lib/callRing';
import { PhoneOff } from '../lib/icons';
import { AvatarImage } from '../lib/AvatarImage';
import { avatarColor } from '../lib/avatar';
import { Portal } from '../lib/Portal';

export function OutgoingCallModal({ channel }: { channel: Channel }) {
  const { state, hangUpCall, rest, mergeChannelVoiceStates } = useAppState();
  const { user } = useAuth();
  const toasts = useToasts();
  const [busy, setBusy] = useState(false);

  const selfId = user?.id;
  const myVoice = selfVoiceState(state.voiceStatesByUser, selfId);

  // The call whose room LiveKit has shown someone else in (see the header).
  // Kept by channel id, so it can't carry over to another call.
  const [peerSeenIn, setPeerSeenIn] = useState<string | null>(null);
  useEffect(
    () =>
      subscribeRemoteParticipants((remotes) => {
        if (remotes.channelId === channel.id && remotes.identities.size > 0) setPeerSeenIn(channel.id);
      }),
    [channel.id],
  );

  // Gates: 1:1 DM only, we're in voice in THIS channel, and the
  // other party isn't in voice yet — by the voice states, or by LiveKit.
  // The moment they answer, the call becomes active and DmCallBar (in the
  // chrome area) takes over — this modal naturally disappears.
  const ringing = peerSeenIn !== channel.id && isRingingOut(channel, selfId, state.voiceStatesByUser);
  // This device placed the call (its join is claimed or connected here),
  // not one of the caller's other signed-in devices.
  const placedHere = ringing && isSelfVoiceTarget(channel.id);
  const ringbackOn = shouldRingback({
    ringing,
    placedHere,
    // The server's flag re-renders us on a deafen from any device; the
    // local one is already set by a deafen on this one.
    deafened: (myVoice?.selfDeaf ?? false) || isDeafened(),
  });

  // Outgoing ringback — the tone the caller hears while waiting for an
  // answer. Stops on answer, Cancel, a decline (our voice state goes),
  // deafen and the no-answer cap; stopRingback is idempotent. This used
  // to bail out under Capacitor ("the OS provides call audio") — no shell
  // does for an outgoing call, so the Android wrapper's caller sat in
  // silence.
  useEffect(() => {
    if (!ringbackOn) return;
    startRingback();
    return () => stopRingback();
  }, [ringbackOn]);

  // Nobody answered: hang up by ourselves ("No answer"), as iOS and Android
  // do — callees on web and Android never stop ringing on their own, so a
  // caller could otherwise ring forever. Only on the device that placed the
  // call; the server records the missed call for the solo leave. Read
  // through refs so a re-render can't restart the clock.
  //
  // It must never end a call the callee has joined, so it asks the server
  // first: an answer the gateway never delivered is taken in instead (the
  // roster merge ends the ring), and the call goes on.
  const hangUpRef = useRef(hangUpCall);
  hangUpRef.current = hangUpCall;
  const toastsRef = useRef(toasts);
  toastsRef.current = toasts;
  const restRef = useRef(rest);
  restRef.current = rest;
  const mergeRef = useRef(mergeChannelVoiceStates);
  mergeRef.current = mergeChannelVoiceStates;
  useEffect(() => {
    if (!placedHere) return;
    // Answered, cancelled or no longer ours meanwhile (the effect re-ran):
    // the last look's answer is for nobody.
    let stale = false;
    const t = setTimeout(() => {
      stopRingback();
      void (async () => {
        const roster = await answeredInRoster(() => restRef.current.listVoiceStates(channel.id), channel.id, selfId);
        if (stale) return;
        if (roster) {
          mergeRef.current(channel.id, roster);
          return;
        }
        const ended = await hangUpRef.current(channel.id);
        if (ended) toastsRef.current.push('No answer', 'info');
      })();
    }, RINGBACK_NO_ANSWER_MS);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [placedHere, channel.id, selfId]);

  if (!ringing) return null;

  const recipient = channel.recipients?.find((r) => r.id !== selfId);
  const calleeName = recipient?.displayName ?? recipient?.username ?? 'Direct call';
  const initials = calleeName.slice(0, 1).toUpperCase();
  const tone = recipient ? avatarColor(recipient.id) : 'bg-bg-3';

  async function hangup() {
    if (busy) return;
    setBusy(true);
    // The caller pressed Cancel: the ring stops now, not once the server
    // has agreed.
    stopRingback();
    try {
      // The modal goes at once (hangUpCall drops our row, which is what
      // `ringing` reads) while the teardown — cancelling a connect that is
      // still under way — and the server leave run behind it. A failed
      // leave is toasted there (a 404 counts as ended).
      const ended = await hangUpCall(channel.id);
      if (ended) toasts.push('Call ended', 'info');
    } finally {
      // Belt and braces: the optimistic leave unmounts this modal, whose
      // effect cleanup stops the ring too. (If the leave failed and the
      // server still has our ring-out, the modal comes back — and rings —
      // as a fresh instance, after this runs.) stopRingback() is idempotent.
      stopRingback();
      setBusy(false);
    }
  }

  return (
    <Portal>
      <div
        className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-bg-1/70 backdrop-blur-sm"
        aria-modal="true"
        role="dialog"
        aria-label={`Calling ${calleeName}`}
      >
        <div className="w-full max-w-sm bg-bg-2 border border-line zk-modal shadow-xl px-6 py-8 flex flex-col items-center gap-5">
          {/* Callee avatar */}
          <div
            className={`relative w-24 h-24 rounded-full flex items-center justify-center text-3xl font-semibold overflow-hidden zk-alien-pulse ${tone}`}
            aria-hidden="true"
          >
            <span className="zk-avatar-initials">{initials}</span>
            <AvatarImage src={recipient?.avatarUrl ?? null} alt="" />
          </div>

          <div className="text-center">
            <div className="text-lg font-semibold text-ink-1 max-w-full break-words">
              {calleeName}
            </div>
            {/* Quiet grey "Calling…" with no pulsing dot — matches iOS
                (Voice.swift OutgoingCallView: 14pt Theme.ink3, no dot). */}
            <div className="text-sm text-ink-3 flex items-center justify-center gap-1.5 mt-1">
              <span>Calling…</span>
            </div>
          </div>

          <button
            type="button"
            onClick={() => void hangup()}
            disabled={busy}
            className="w-full flex items-center justify-center gap-2 px-4 py-3 rounded-full bg-red-500/15 hover:bg-red-500/25 border border-red-500/40 text-red-300 text-sm font-medium transition-colors disabled:opacity-60 disabled:cursor-wait"
            aria-label="Cancel"
          >
            <PhoneOff size={16} />
            <span>{busy ? 'Cancelling…' : 'Cancel'}</span>
          </button>
        </div>
      </div>
    </Portal>
  );
}
