/**
 * VoicePanel
 * ----------
 * Pinned bottom strip of the channel-list column, visible only when the
 * user is currently connected to a voice channel. Surfaces:
 *   - Which channel they're in
 *   - Mute toggle (round 1: presence-only — sends the flag to the server
 *     so other clients see the mute icon, but no audio is actually muted
 *     because there's no audio yet)
 *   - Disconnect button
 *
 * Round 2 will mount a LiveKit Room here and add real audio device
 * controls. The shape of this component is the right surface for that —
 * the mute toggle currently calls `updateVoiceState`; round 2 will
 * additionally toggle the local audio track. The leave button calls the
 * REST endpoint AND will also disconnect the LiveKit Room.
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { ApiError } from '@zekktris/client';
import { useAuth } from '../auth/AuthContext';
import { useAppStateSelector, selfVoiceState } from '../state/AppState';
import { useToasts } from '../state/Toasts';
import { Volume2, Mic, MicOff, PhoneOff, Headphones, HeadphonesOff } from '../lib/icons';
import {
  CANT_SPEAK,
  disconnectVoice,
  getCallRights,
  getMuteForServer,
  isDeafened,
  setDeafened,
  setMicMuted,
  subscribeMicrophoneNews,
  subscribeOwnState,
  subscribeVoiceError,
  type MicrophoneNews,
} from '../lib/voice';

const MICROPHONE_NEWS: Record<MicrophoneNews, string> = {
  taken: "You can't speak here at the moment. You can still listen.",
  on: 'You can speak again. Your microphone is on.',
  back: 'You can speak here now.',
};

export function VoicePanel({ activeChannelId }: { activeChannelId?: string | null }) {
  // Mounted in the Shell rail — subscribe to the narrow slices this panel
  // reads instead of the whole state (a full useAppState() re-rendered it
  // on every reducer dispatch).
  const voiceStatesByUser = useAppStateSelector((v) => v.state.voiceStatesByUser);
  const channelsByGuild = useAppStateSelector((v) => v.state.channelsByGuild);
  const rest = useAppStateSelector((v) => v.rest);
  const mergeChannelVoiceStates = useAppStateSelector((v) => v.mergeChannelVoiceStates);
  const hangUpCall = useAppStateSelector((v) => v.hangUpCall);
  const { user } = useAuth();
  const toasts = useToasts();
  const my = selfVoiceState(voiceStatesByUser, user?.id);
  const deafened = useSyncExternalStore(subscribeOwnState, isDeafened);
  const { microphone: mayTalk } = useSyncExternalStore(subscribeOwnState, getCallRights);

  useEffect(() => {
    return () => {
      void disconnectVoice();
    };
  }, []);

  useEffect(
    () => subscribeVoiceError((err) => toasts.push(err.message, err.code === 'screenshare_ended' ? 'info' : 'error')),
    [toasts],
  );

  useEffect(() =>
    subscribeMicrophoneNews((news) => {
      toasts.push(MICROPHONE_NEWS[news], 'info');
      // The microphone of someone who hasn't talked yet stays closed: from now
      // on it's they who are muted.
      if (news === 'back' && my?.channelId && !my.selfMute && getMuteForServer()) {
        const { channelId } = my;
        rest
          .updateVoiceState(channelId, { selfMute: true })
          .catch((e: unknown) => onServerSyncFailed(e, channelId, 'Server mute sync failed'));
      }
    }),
  );

  // Memoized channel lookup. Without memo, this walked every guild's
  // channel list on every render (O(guilds × channels)) just to map a
  // channelId → channel; with memo, it only re-walks when the channel
  // dict changes or the user moves to a different voice channel.
  // Calling useMemo unconditionally (before any early return) keeps
  // hook order stable.
  const channel = useMemo(() => {
    if (!my?.channelId) return null;
    for (const list of Object.values(channelsByGuild)) {
      const found = list.find((c) => c.id === my.channelId);
      if (found) return found;
    }
    return null;
  }, [channelsByGuild, my?.channelId]);

  if (!my || !my.channelId) return null;
  // Hide when the main view is already rendering the voice arena for
  // this channel — VoiceView's own controls bar is the canonical
  // surface in that case, and a copy of mute/deafen/leave in the rail
  // is just visual noise. Reappears the moment the user navigates to
  // a different channel, so they can still leave or mute without
  // returning.
  if (activeChannelId && my.channelId === activeChannelId) return null;

  const channelLabel = channel?.name ?? 'Voice channel';

  /**
   * A 409 from the mute/deafen sync means the server no longer has us in this
   * channel — typically the gateway evicted us after its socket had been down
   * a while, with LiveKit media still connected. Leaving that call running is
   * worse than ending it: audio works but every control fails, and our roster
   * disagrees with everyone else's. So end it cleanly, resync the roster from
   * the server, and say plainly what happened.
   */
  async function onServerSyncFailed(e: unknown, channelId: string, fallback: string) {
    if (e instanceof ApiError && e.status === 409) {
      await disconnectVoice();
      try {
        const r = await rest.listVoiceStates(channelId);
        mergeChannelVoiceStates(channelId, r.voiceStates);
      } catch {
        // The roster heals on the next gateway event; the call is already down.
      }
      toasts.push('You were disconnected from voice — rejoin to continue.', 'info');
      return;
    }
    toasts.push(e instanceof ApiError ? e.message : fallback, 'error');
  }

  async function toggleMute() {
    if (!my?.channelId) return;
    const nextMuted = !my.selfMute;
    // Unmuting while deafened also drops deafen (can't be audible while
    // deafened — matches Discord).
    const dropDeafen = !nextMuted && (deafened || my.selfDeaf);
    try {
      await setMicMuted(nextMuted);
      if (dropDeafen) await setDeafened(false);
    } catch (e) {
      toasts.push(e instanceof Error ? e.message : 'Failed to toggle mic', 'error');
      return;
    }
    try {
      await rest.updateVoiceState(my.channelId, {
        selfMute: getMuteForServer(),
        ...(dropDeafen && { selfDeaf: false }),
      });
    } catch (e) {
      await onServerSyncFailed(e, my.channelId, 'Server mute sync failed');
    }
  }

  async function toggleDeafen() {
    if (!my?.channelId) return;
    const next = !deafened;
    try {
      await setDeafened(next);
    } catch (e) {
      toasts.push(e instanceof Error ? e.message : 'Failed to deafen', 'error');
      return;
    }
    // Server-side: deafen and mute are coupled in both directions —
    // deafen → also muted (you can't broadcast while not listening);
    // undeafen → also unmuted (the user clicked the symmetric action
    // and expects to be fully back in the conversation). Previously
    // this only set selfMute=true on deafen and left it at whatever
    // the prior state was on undeafen, so users undeafening saw
    // their mute indicator persist until they clicked unmute too.
    try {
      await rest.updateVoiceState(my.channelId, {
        selfDeaf: next,
        selfMute: getMuteForServer(),
      });
    } catch (e) {
      await onServerSyncFailed(e, my.channelId, 'Server deafen sync failed');
    }
  }

  // The panel goes the moment it's pressed (hangUpCall drops our row now);
  // the teardown — cancelling a join still connecting — and the server
  // leave run behind it.
  function leave() {
    if (!my?.channelId) return;
    void hangUpCall(my.channelId);
  }

  return (
    <div className="border-t border-line bg-bg-2 px-3 py-2">
      <div className="flex items-center gap-2">
        <Volume2 size={14} className="text-emerald-500 shrink-0" />
        {/* iOS parity (Voice.swift VoicePanel): a green "Voice Connected"
            label over the channel title. The guild name is deliberately
            not shown here — iOS only carries the two lines. */}
        <div className="flex-1 min-w-0">
          <div className={`text-[11px] font-semibold truncate ${mayTalk ? 'text-emerald-500' : 'text-ink-2'}`}>
            {mayTalk ? 'Voice Connected' : 'Listening Only'}
          </div>
          <div className="text-xs text-ink-2 truncate">{channelLabel}</div>
        </div>
        <button
          onClick={() => void toggleMute()}
          disabled={!mayTalk}
          className={`w-8 h-8 flex items-center justify-center rounded-full bg-bg-3 transition-colors ${
            !mayTalk
              ? 'text-ink-3 opacity-50 cursor-not-allowed'
              : my.selfMute
                ? 'text-red-400 hover:brightness-110'
                : 'text-ink-1 hover:brightness-110'
          }`}
          title={!mayTalk ? CANT_SPEAK : my.selfMute ? 'Unmute' : 'Mute'}
          aria-label={!mayTalk ? CANT_SPEAK : my.selfMute ? 'Unmute microphone' : 'Mute microphone'}
        >
          {my.selfMute || !mayTalk ? <MicOff size={14} /> : <Mic size={14} />}
        </button>
        <button
          onClick={() => void toggleDeafen()}
          className={`w-8 h-8 flex items-center justify-center rounded-full bg-bg-3 transition-colors ${
            deafened ? 'text-red-400 hover:brightness-110' : 'text-ink-1 hover:brightness-110'
          }`}
          title={deafened ? 'Undeafen' : 'Deafen'}
          aria-label={deafened ? 'Undeafen' : 'Deafen'}
        >
          {deafened ? <HeadphonesOff size={14} /> : <Headphones size={14} />}
        </button>
        <button
          onClick={leave}
          className="w-8 h-8 flex items-center justify-center rounded-full bg-red-500 text-white hover:brightness-110 transition-colors"
          title="Leave call"
          aria-label="Leave call"
        >
          <PhoneOff size={14} />
        </button>
      </div>
    </div>
  );
}
