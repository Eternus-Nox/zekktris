/**
 * MessageView
 * -----------
 * Right column: header → message list → composer.
 *
 * Auto-scroll behavior: if the user is "pinned to bottom" (within 24px of
 * the scroll bottom when new content arrives), we keep them pinned. If
 * they've scrolled up to read history, we DON'T yank them down on new
 * messages — that's an anti-pattern. We just keep their position stable.
 *
 * Sending: optimistic UI is deliberately NOT used for v1. The REST round
 * trip is fast enough on local-network deployments and skipping optimism
 * means we never have to reconcile "the optimistic id vs the real id"
 * when MESSAGE_CREATE arrives via gateway. (Trade: very slight perceived
 * latency on send.)
 */

import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { hasLocalKey, subscribeToKeyChanges, getKeyVersion } from '../lib/e2ee';
import { ensurePurgeProofRegistered } from '../lib/e2eePurgeProof';
import type { Channel, Message, PokeHistoryEntry, PublicUser } from '@zekktris/client';
import { ApiError } from '@zekktris/client';
import { POKE_TYPES, POKE_VARIANTS, type PokeType } from '../lib/poke';
import { pokeAge } from '../lib/pendingPokes';
import { e2eeSupported, E2EE_INSECURE_MESSAGE } from '../lib/e2eeSupport';
import { useAuth } from '../auth/AuthContext';
import { useAppStateSelector, useDmNickname, voiceStatesForChannel, dmE2eeSuppressed, MESSAGES_CAP } from '../state/AppState';
import { LEAVING_END_EVENT, findMessageListRow, isOwnSendGoingIn, rowsChange, unsentIds } from '../lib/messageListScroll';
import { useTypingPing, useTypingUsers } from '../state/Typing';
import { useToasts } from '../state/Toasts';
import { MessageItem, replyPreviewText } from './MessageItem';
import { PinPanel } from './PinPanel';
import { SearchPanel } from './SearchPanel';
import { useLocation, useNavigate } from '../lib/router';
import { Hash, Paperclip, Camera, Pin, Search, CornerUpLeft, X, MessageSquare, Smile, BarChart, StickerSquare, Mic, Trash, Settings as SettingsIcon, Phone, PhoneOff, Archive, ArrowDown, ArrowUp, Calendar, ChevronDown, ChevronLeft, ChevronRight, CheckCircle, Lock, Timer, Users as UsersIcon } from '../lib/icons';
import { effectiveOffset, formatLong, formatShort, isDisappearingNotice, serverNow, showsUnstartedTimer, timeoutUntil } from '../lib/disappearing';
import { newestConfirmedId, planReadAck } from '../lib/readAck';
import { SchedulePickerModal } from './SchedulePickerModal';
import { avatarColor, avatarInitials } from '../lib/avatar';
import { AvatarImage } from '../lib/AvatarImage';
import { DmStreakPill } from './DMList';
import { DmPetButton, PetAdoptBanner } from './ZekkPet';
import { PokePendingBar } from './Pokes';
import {
  appendScrollKind,
  fetchPetWithRetry,
  isPetNotice,
  nextUtcMidnightRefreshAt,
  petBanner,
  petNextRefreshAt,
} from '../lib/zekkPet';
// Lazy-loaded: the DM settings/privacy panel only mounts when opened.
const DmSettingsPanel = lazy(() =>
  import('./DmSettingsPanel').then((m) => ({ default: m.DmSettingsPanel })),
);
// Lazy-loaded: the shared-media gallery (full-screen, body-portaled) only
// mounts when opened. Hosted here — NOT inside DmSettingsPanel — because a
// body-portaled child of the panel trips the panel's outside-click handler.
const MediaGalleryModal = lazy(() =>
  import('./MediaGalleryModal').then((m) => ({ default: m.MediaGalleryModal })),
);
// Lazy-loaded: the Disappearing Messages screen (full-screen on mobile,
// body-portaled). Hosted here for the same reason as the gallery: it opens
// from a row inside DmSettingsPanel, whose outside-click handler would close
// the panel — and unmount a modal portaled from inside it — on the first
// click.
const DisappearingMessagesModal = lazy(() =>
  import('./DisappearingMessagesModal').then((m) => ({ default: m.DisappearingMessagesModal })),
);
// Lazy-loaded: the Zekk Pet card (body-portaled) only mounts when opened.
const ZekkPetModal = lazy(() => import('./ZekkPetModal').then((m) => ({ default: m.ZekkPetModal })));
import {
  connectToVoice,
  VoiceError,
  prepareVoiceAudio,
  claimVoiceChannel,
  releaseVoiceChannel,
  isVoiceCancelled,
  isVoiceJoinCancelled,
} from '../lib/voice';
import { PollComposerModal, type PollDraft } from './PollComposerModal';
import { StickerPicker } from './StickerPicker';
import { useVoiceRecorder } from '../lib/useVoiceRecorder';
import { compressImage } from '../lib/compressImage';
import { screenNewAttachments, uploadLimitsForHost } from '../lib/transferProgress';
import { Virtualizer, type VirtualizerHandle } from 'virtua';
import { EmojiPicker } from './EmojiPicker';
import { useMentionAutocomplete } from '../lib/useMentionAutocomplete';
import { useEmojiAutocomplete } from '../lib/useEmojiAutocomplete';
import { ErrorBoundary } from '../lib/ErrorBoundary';
import { computeMemberGuildPerms, hasBit, threadToggleErrorMessage } from '../lib/permissions';
import { useProfileCard } from '../lib/useProfileCard';

// How far up the reader is before the chevron (and the "New messages" pill
// clearing) treat them as scrolled up. Display only: it no longer decides
// what follows the newest message (see STICK_SLOP_PX). Following everything
// within 200px pulled a reader who had scrolled up a notch or two back down
// on every change to the chat — a message, a "Delivered"/"Read" stamp, a
// reaction, their own send confirming — "when I'm messaging and scroll up,
// it pushes me back down".
const PIN_THRESHOLD_PX = 200;

// The list follows the newest message (an append, the newest row growing,
// the viewport shrinking under it) only while the reader is stuck to the
// bottom: within this many pixels, and not scrolled away by them since.
// iOS parity (MessageViews.swift nearBottomSlop, 18pt) with a little room
// for a trackpad's first small steps.
const STICK_SLOP_PX = 24;

// How long after a landing at the bottom that went through virtua's
// scrollToIndex its re-snap loop may still be running (it re-scrolls to the
// index on every row measured, until 150ms pass without one): the Scroller's
// retargetLanding.
const LANDING_LOOP_MS = 2000;
// virtua (0.49) ends a scrollToIndex's re-snap loop once 150ms pass with no
// row measured at a new size since the call or the last re-snap
// (core/scroller.ts createScrollScheduler); this, with slack.
const VIRTUA_RESNAP_IDLE_MS = 200;
/**
 * How far past the last row's end a landing at the bottom aims
 * (landAtEndViaVirtua): the browser clamps every one of virtua's snaps to
 * the real end. Far more than any rows that can arrive while a stale index
 * is still being snapped to.
 */
const PAST_END_PX = 1_000_000;

/** Keys that scroll the focused page (see the Scroller's keydown watch). */
const SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End', ' ']);

// An open chat keeps every row it loads (State.onScreenChannels), so the
// list trims itself — back to the store's cap, from the oldest end — once it
// holds more than this many and its reader is stuck at the bottom, where
// rows that far up are nowhere near the screen. A chat left open for hours
// otherwise grew without end, and every message to arrive cost more.
const TRIM_AT_BOTTOM_PAST = 2 * MESSAGES_CAP;

export function MessageView({
  channel,
  jumpToMessageId,
  onOpenMembers,
}: {
  channel: Channel;
  /** When supplied, MessageView loads a window of messages centered
      on this id (if not already in state) and scrolls to it with a
      brief highlight flash. Driven by the `/channels/G/C/M` route
      shape — used for message-link jumping. */
  jumpToMessageId?: string;
  /** Opens the member list (mobile drawer). Renders an inline members
      button in the header for guild channels, so the order reads
      search · pin · members. Desktop shows the member column instead,
      so the button is there only below that (wide:hidden). */
  onOpenMembers?: () => void;
}) {
  // Granular subscriptions (was `useAppState()`): the channel container now
  // re-renders only when a slice it actually reads changes, not on every
  // dispatch (typing/presence/voice in unrelated channels). `messages` and
  // `loaded` are selected as per-channel slices so a message landing in a
  // BACKGROUND channel doesn't re-render the open conversation.
  const loadMessages = useAppStateSelector((v) => v.loadMessages);
  const loadMessagesAround = useAppStateSelector((v) => v.loadMessagesAround);
  const isWindowAskCurrent = useAppStateSelector((v) => v.isWindowAskCurrent);
  const supersedeWindowJump = useAppStateSelector((v) => v.supersedeWindowJump);
  const reconcileChannel = useAppStateSelector((v) => v.reconcileChannel);
  const refreshChannelLatest = useAppStateSelector((v) => v.refreshChannelLatest);
  const ackChannel = useAppStateSelector((v) => v.ackChannel);
  const loadDmSettings = useAppStateSelector((v) => v.loadDmSettings);
  // The DM's disappearing-messages timer (undefined until fetched below).
  const dmTimer = useAppStateSelector((v) => v.state.dmTimers[channel.id]);
  // The DM's Zekk Pet (undefined until fetched below; 1:1 DMs on a server
  // with the feature only).
  const zekkPetEnabled = useAppStateSelector((v) => v.state.zekkPetEnabled);
  const loadDmPet = useAppStateSelector((v) => v.loadDmPet);
  const petState = useAppStateSelector((v) => v.state.dmPets[channel.id]);
  const pokeDmOpened = useAppStateSelector((v) => v.pokeDmOpened);
  const markPokeSeen = useAppStateSelector((v) => v.markPokeSeen);
  // The DM's pending poke (state.pendingPokes): the bar under the header, the
  // dot on the poke button.
  const pendingPoke = useAppStateSelector((v) => v.state.pendingPokes[channel.id]);
  const sendMessageOptimistic = useAppStateSelector((v) => v.sendMessageOptimistic);
  // While this chat is on screen the store keeps every row it has loaded:
  // trimmed to its newest 200 by each message to arrive, the history a
  // reader had scrolled up into was deleted under them.
  const setChannelOnScreen = useAppStateSelector((v) => v.setChannelOnScreen);
  useEffect(() => {
    setChannelOnScreen(channel.id, true);
    return () => setChannelOnScreen(channel.id, false);
  }, [channel.id, setChannelOnScreen]);
  const messages = useAppStateSelector((v) => v.state.messagesByChannel[channel.id]);
  const loaded = useAppStateSelector((v) => v.state.loadedChannels.has(channel.id));
  // For callbacks that land after the render that made them (a jump's).
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  const readStateByChannel = useAppStateSelector((v) => v.state.readStateByChannel);
  const channelsByGuild = useAppStateSelector((v) => v.state.channelsByGuild);
  const membersByGuild = useAppStateSelector((v) => v.state.membersByGuild);
  const guildsById = useAppStateSelector((v) => v.state.guildsById);
  const rolesByGuild = useAppStateSelector((v) => v.state.rolesByGuild);
  const supervision = useAppStateSelector((v) => v.state.supervision);
  // Opening the conversation clears a poke from a server without pending
  // pokes, as it always did (not folded into the ack: a poke creates no
  // message, so a DM with nothing unread never acks). A poke the server
  // keeps stays, in the bar under the header, until it is answered or
  // dismissed; being on screen only marks it seen (below).
  useEffect(() => {
    pokeDmOpened(channel.id);
  }, [channel.id, pokeDmOpened]);

  const nav = useNavigate();
  const location = useLocation();
  const { user, rest } = useAuth();
  const toasts = useToasts();
  // A jump is one NAVIGATION to a message, so the one-shot guards below key
  // on the navigation too: the same message again — a reply quote clicked a
  // second time after scrolling away — is a new jump, not a repeat of the
  // last one.
  const jumpKey = jumpToMessageId ? `${jumpToMessageId}@${location.key}` : undefined;
  // Sent here by a reply quote (MessageItem): scroll and flash only. The
  // reply prefill below is for a notification's deep link.
  const replyJump = (location.state as { replyJump?: unknown } | null)?.replyJump === true;

  // Load messages whenever we land on a channel that hasn't been loaded.
  // When a jumpToMessageId is present we load the around-window so the
  // target is in state before the scroll-into-view effect fires. If
  // the around-window comes back empty (deleted message, no access to
  // this specific channel slice, or the id simply doesn't exist), fall
  // back to a normal load so the user lands on the channel's recent
  // messages rather than an empty pane. A toast tells them what
  // happened — failing silently looks broken.
  // One-shot guard so the load below fires AT MOST once per jumpId
  // per channel session. Without this, the effect re-runs whenever
  // `loaded` flips (immediately after our own loadMessagesAround
  // completes), and since jumpToMessageId is still in the URL it
  // would re-fire — duplicate API call, then another, etc., until
  // the user navigates away. Same guard pattern as scrolledForRef
  // below; reset on channel change in the same effect that resets
  // scrolledForRef.
  const fetchedForJumpRef = useRef<string | null>(null);
  // The window ask this route's jump took (loadMessagesAround's onAsk). Once
  // the reader asks for something else — the newest (a send, the down
  // arrow), another jump — the jump is theirs no more: its target turning up
  // later, in the present they asked for or a page they read back to, must
  // not pull them to it (the Scroller's jump, the flash below). A jump with
  // no ask of its own yet (the commit that brings the route, before the
  // effect below runs) is live.
  const jumpAskRef = useRef<{ key: string; channelId: string; ask: number } | null>(null);
  const jumpLive = useCallback(
    (key: string) => {
      const a = jumpAskRef.current;
      return !a || a.key !== key || isWindowAskCurrent(a.channelId, a.ask);
    },
    [isWindowAskCurrent],
  );
  // The scroll-and-flash's one-shot guard (its effect is further down).
  const scrolledForRef = useRef<string | null>(null);
  // Reset the one-shot guards whenever the user navigates to a new
  // channel — otherwise switching channels with the same chat open
  // would skip the scroll if both URLs happen to share the same
  // messageId fragment (unlikely but cheap to handle). Ahead of the
  // effects that set them: run after them, it cleared the guards they had
  // just set on opening the chat, and the jump's window was asked for
  // again as soon as the chat loaded — over the reader's own message, sent
  // meanwhile into a chat a link had opened (the send gives the jump up).
  useEffect(() => {
    scrolledForRef.current = null;
    fetchedForJumpRef.current = null;
  }, [channel.id]);
  useEffect(() => {
    if (jumpToMessageId) {
      if (fetchedForJumpRef.current === jumpKey) return;
      fetchedForJumpRef.current = jumpKey ?? null;
      const key = jumpKey ?? jumpToMessageId;
      const channelId = channel.id;
      void loadMessagesAround(channelId, jumpToMessageId, {
        onAsk: (ask) => {
          jumpAskRef.current = { key, channelId, ask };
        },
      }).then(
        ({ found, superseded }) => {
          // The reader asked for another window meanwhile (the newest, by
          // sending or the down arrow): that one is theirs. Into a chat not
          // loaded yet (a link from a notification), that left nothing to
          // load it: their own message, sent meanwhile, sat behind the
          // skeleton. The present, then, in the background (it gives way to
          // any load of theirs on its way, or asked for meanwhile).
          if (superseded) {
            if (!loadedRef.current) {
              void loadMessages(channelId, { background: true, ifNotLoaded: true }).catch(() => undefined);
            }
            return;
          }
          if (!found) {
            toasts.push("That message isn't available — showing recent messages instead", 'info');
            void loadMessages(channelId).catch(() => undefined);
          }
        },
        () => {
          // Best-effort recovery: the around itself failed, with this jump
          // still the reader's latest ask (one failing after a later ask comes
          // back superseded instead), so try a normal load. If THAT errors too
          // we surface nothing — user can refresh. Only the around's own
          // failure: the fallback above failing took one more ask here, over
          // a jump they had made since.
          void loadMessages(channelId).catch(() => undefined);
        },
      );
      return;
    }
    if (!loaded) {
      void loadMessages(channel.id).catch(() => undefined);
    } else {
      // Already loaded this session — reconcile against the server so any
      // messages missed while this channel was closed (a missed live event,
      // a suspended socket, a resume-buffer gap) appear on re-open instead of
      // only after a full page refresh. Append-only; cheap no-op when current.
      void reconcileChannel(channel.id).catch(() => undefined);
    }
  }, [channel.id, loaded, loadMessages, loadMessagesAround, reconcileChannel, jumpToMessageId, jumpKey, toasts]);

  // The Scroller's "scrolled away from the newest row" (onScrolledUpChange
  // below), for the poll: a jump window's gap is paged in only while the
  // reader is at its bottom, heading for the present (iOS pages newer rows
  // in on reaching it) — at their pace. Paged in regardless, a jump far
  // back filled its whole gap, 50 rows a poll, into a list an open chat
  // never trims, under a reader who may never scroll down to it.
  const scrolledUpRef = useRef(false);
  // This chat's rows are a window that stops short of the newest (a reply
  // jump's), for the Scroller (no follow into its gap filling in) and for
  // the page in below: asked the moment the reader gets down to the
  // window's bottom, not at the next poll.
  const tailGapped = useAppStateSelector((v) => v.state.tailGapped.has(channel.id));
  const gapPageNowRef = useRef<(() => void) | null>(null);
  gapPageNowRef.current = tailGapped
    ? () => void reconcileChannel(channel.id).catch(() => undefined)
    : null;
  // The reader asked for the newest message — their own send, the jump to
  // newest — and hasn't scrolled since (the Scroller sets and clears it).
  // The list follows whatever goes in meanwhile, a gapped window's gap
  // included, and the page below isn't asked for: the present is on its way
  // instead (leaveGappedWindow).
  const toPresentRef = useRef(false);
  // A gapped window is left for the present when the reader sends from it or
  // asks for the newest: its end isn't the conversation's, and a send goes to
  // the end of the conversation. The newest page takes the window's place
  // (MESSAGES_SET keeps sends in flight, and one that has just landed) and
  // the Scroller lands on it. iOS parity (AppStore loadLatestWindow /
  // leaveGappedWindow). One load at a time.
  const tailGappedRef = useRef(tailGapped);
  tailGappedRef.current = tailGapped;
  // The present load leaveGappedWindow has on its way, and the window ask it
  // took: one at a time, while that ask is still the latest. Once the reader
  // asks for another window (a jump), the load on its way answers nothing
  // (its rows are dropped), and their next send or down arrow starts another:
  // skipped, their message sat at the end of the gapped window, or the jump
  // landed over the newest they asked for last.
  const presentLoadRef = useRef<{ channelId: string; ask: number | null; done: boolean } | null>(null);
  const leaveGappedWindow = useCallback(() => {
    const channelId = channel.id;
    // Not gapped, nothing to load — but a jump still on its way would land
    // over the newest they asked for: it lands nowhere (a gapped window's
    // load below supersedes one by itself).
    if (!tailGappedRef.current) {
      supersedeWindowJump(channelId);
      return;
    }
    const p = presentLoadRef.current;
    if (p && !p.done && p.channelId === channelId && (p.ask === null || isWindowAskCurrent(channelId, p.ask))) return;
    const load: { channelId: string; ask: number | null; done: boolean } = { channelId, ask: null, done: false };
    presentLoadRef.current = load;
    void loadMessages(channelId, {
      onAsk: (ask) => {
        load.ask = ask;
      },
    })
      .catch(() => undefined)
      .finally(() => {
        load.done = true;
      });
  }, [channel.id, loadMessages, supersedeWindowJump, isWindowAskCurrent]);

  // Browsers (especially laptops) silently kill or stall a backgrounded
  // tab's WebSocket with no close event, so live MESSAGE_CREATE events stop
  // arriving while the tab is hidden. When the tab regains focus/visibility,
  // reconcile the open channel so messages that landed while we were away
  // appear immediately — instead of the user having to refresh the page.
  // Append-only + cheap (a no-op `after` fetch when already current).
  useEffect(() => {
    // Return-from-background (tab regains focus/visibility): use the BULLETPROOF
    // latest-window catch-up — the same recovery re-opening the channel does —
    // so a message that arrived while the tab was hidden can never leave the
    // open chat stale. The after-cursor reconcile can miss here (stale cursor,
    // fetch racing the socket coming back); the latest fetch shares none of
    // those failure modes. Merged (dedup by id) so scroll/history are preserved.
    const catchUpIfVisible = () => {
      if (document.visibilityState === 'visible') {
        void refreshChannelLatest(channel.id).catch(() => undefined);
      }
    };
    // The frequent while-visible poll stays on the cheap after-cursor reconcile
    // (a no-op zero-row fetch when already current).
    const reconcileIfVisible = () => {
      if (document.visibilityState === 'visible') {
        void reconcileChannel(channel.id, { fillGap: !scrolledUpRef.current }).catch(() => undefined);
      }
    };
    document.addEventListener('visibilitychange', catchUpIfVisible);
    window.addEventListener('focus', catchUpIfVisible);
    // Near-live convergence for the OPEN conversation. The live gateway push
    // is the fast path, but it can silently fail to deliver (a half-dead
    // socket, a reverse proxy that isn't upgrading the WebSocket, a missed
    // frame) — and when it does, the ONLY thing that makes an incoming message
    // appear is this reconcile. Poll every 3s while the tab is visible so a
    // message from the other person (or another of your own devices) shows up
    // within a few seconds even when the socket is dead, instead of the user
    // having to reload. Cheap: an append-only `after` fetch that returns zero
    // rows in the common (already-current) case.
    const poll = window.setInterval(reconcileIfVisible, 3_000);
    return () => {
      document.removeEventListener('visibilitychange', catchUpIfVisible);
      window.removeEventListener('focus', catchUpIfVisible);
      window.clearInterval(poll);
    };
  }, [channel.id, reconcileChannel, refreshChannelLatest]);

  // Scroll-into-view + flash highlight for the jump target. We wait
  // for the message to appear in state (load above) then in the DOM
  // (next paint after the messages render). A small RAF chain handles
  // the timing — querySelector right after dispatch wouldn't find the
  // element because React hasn't committed the layout yet.
  //
  // One-shot guard via `scrolledForRef`: once we successfully scroll
  // to a given message id, we stop responding to subsequent messages
  // updates. Without this guard, any new message arriving via gateway
  // would re-trigger the effect (because the deps changed) and yank
  // the viewport back to the original target — annoying behavior if
  // the user has scrolled away to read context. (Declared, and reset on a
  // channel switch, above the load's effect.)
  useEffect(() => {
    if (!jumpToMessageId || !jumpKey) return;
    if (scrolledForRef.current === jumpKey) return;
    // Superseded (jumpLive): never scrolled to or flashed, whenever it turns up.
    if (!jumpLive(jumpKey)) {
      scrolledForRef.current = jumpKey;
      return;
    }
    if (!messages?.some((m) => m.id === jumpToMessageId)) return;
    const id = jumpToMessageId;
    const key = jumpKey;
    let cancelled = false;
    let flashTimer: ReturnType<typeof setTimeout> | null = null;
    const tryScroll = (): boolean => {
      // The list's own row: not a copy of the message in a panel beside it
      // (lib/messageListScroll).
      const el = findMessageListRow(id);
      if (!el) return false;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      // Restart the flash when it's still running from the last jump (a
      // reply quote clicked twice): drop the class, force a style flush,
      // add it again.
      el.classList.remove('message-flash');
      void el.offsetWidth;
      el.classList.add('message-flash');
      flashTimer = setTimeout(() => el.classList.remove('message-flash'), 1800);
      scrolledForRef.current = key;
      return true;
    };
    let tries = 0;
    function attempt() {
      if (cancelled) return;
      if (tryScroll()) return;
      if (++tries > 30) return;
      requestAnimationFrame(attempt);
    }
    requestAnimationFrame(attempt);
    return () => {
      cancelled = true;
      if (flashTimer) clearTimeout(flashTimer);
    };
  }, [jumpToMessageId, jumpKey, messages, jumpLive]);

  // Auto-ack: when the channel has loaded messages and is currently open,
  // mark its most recent message as read. This fires on initial open AND
  // on every new message (since `messages` reference changes on append).
  // The reducer's monotonic guard means redundant acks at the same id are
  // harmless; a stale read marker just stays where it was.
  //
  // Trade-off: if the user is mid-scrollback when a new message arrives,
  // we still ack — Discord does the same. The simplification avoids
  // entangling the ack logic with scroll position. The user can recover
  // unread state by navigating away and back if they really care; no
  // server-side data is lost.

  // Frozen unread boundary — iOS parity (AppStore.swift unreadBoundaryId,
  // frozen in openChannel BEFORE the ack advances the read state). Captured
  // synchronously at render time on channel switch so it always wins the
  // race with the auto-ack effect below (effects run post-render). Only set
  // when the channel actually has unread messages past the stored read
  // marker — same gate as iOS — so a fully-read channel never grows a
  // divider when new messages arrive while it's open. Drives the red
  // "New messages" divider + guild-channel land-on-first-unread in Scroller.
  const unreadBoundaryRef = useRef<{ channelId: string; boundary: string | null } | null>(null);
  if (unreadBoundaryRef.current?.channelId !== channel.id) {
    const prevRead = readStateByChannel[channel.id]?.lastMessageId;
    const last = channel.lastMessageId;
    const hasUnread =
      typeof prevRead === 'string' &&
      typeof last === 'string' &&
      isNumericId(prevRead) &&
      isNumericId(last) &&
      BigInt(last) > BigInt(prevRead);
    unreadBoundaryRef.current = { channelId: channel.id, boundary: hasUnread ? prevRead : null };
  }
  const unreadBoundary = unreadBoundaryRef.current?.boundary ?? null;

  // Disappearing messages start their countdown on the read ack, and the
  // screen promises they disappear "after they have been seen" — so in a DM
  // the ack only goes out while the conversation can actually be seen: the
  // tab visible AND the window focused. visibilityState alone isn't enough:
  // the desktop app (backgroundThrottling off) reports 'visible' while
  // minimized or closed to the tray. `wake` re-runs the ack when focus /
  // visibility comes back.
  const [wake, setWake] = useState(0);
  useEffect(() => {
    const bump = () => setWake((n) => n + 1);
    document.addEventListener('visibilitychange', bump);
    window.addEventListener('focus', bump);
    return () => {
      document.removeEventListener('visibilitychange', bump);
      window.removeEventListener('focus', bump);
    };
  }, []);

  // What the ack below sends beyond "the newest row, while the marker is
  // behind it" (lib/readAck): per channel, the id this view's last ack sent
  // (a DM re-acks a marker that reads current at most once per marker) and
  // the last stale-tail probe. Refs, not state: they only gate the next ack.
  const sentAckRef = useRef(new Map<string, string>());
  const tailProbeRef = useRef(new Map<string, string>());
  const expiryDeadlines = useAppStateSelector((v) => v.state.expiryDeadlines);

  useEffect(() => {
    if (!messages || messages.length === 0) return;
    const dm = channel.type === 'dm' || channel.type === 'group_dm';
    if (dm && !conversationVisible()) return;
    // The newest message with a real (server-issued) id: the numerically
    // highest, not the last row (lib/readAck newestConfirmedId). Optimistic
    // placeholders carry a `local-...` id that's incompatible with bigint
    // snowflake math — acking with one would crash the read-state reducer's
    // BigInt() comparison. We just skip pending rows; the gateway echo or
    // REST 201 will replace them with real ids momentarily, and this effect
    // re-runs on every messages-array identity change so we'll catch it
    // then.
    const last = newestConfirmedId(messages);
    if (!last) return;
    const channelId = channel.id;
    // A marker at or past the newest row is "already acked" — except in the
    // two DM cases lib/readAck describes: a marker our own message's echo
    // moved past someone else's still-waiting timed row (a scheduled message
    // or the streak warning is no read), and a lastMessageId left pointing
    // at a message that is gone.
    const plan = planReadAck({
      isDm: dm,
      newest: last,
      marker: readStateByChannel[channelId]?.lastMessageId,
      lastSent: sentAckRef.current.get(channelId),
      unstartedTimer: dm && showsUnstartedTimer(messages, expiryDeadlines, user?.id, last),
      channelLast: channel.lastMessageId,
      lastProbe: tailProbeRef.current.get(channelId),
    });
    const ack = (id: string) => {
      sentAckRef.current.set(channelId, id);
      void ackChannel(channelId, id);
    };
    if (plan.ack) ack(plan.ack);
    if (plan.probe) {
      const { after, tail, key } = plan.probe;
      tailProbeRef.current.set(channelId, key);
      // Nothing newer than the loaded tail is left to load, so `tail` is a
      // tombstone: acking it covers nothing unseen.
      void rest.listMessages(channelId, { after, limit: 1 }).then(
        (r) => {
          if (r.messages.length === 0) ack(tail);
        },
        () => undefined,
      );
    }
    // We intentionally only depend on the channel id, the messages array
    // identity and `wake`, not on the read-state or deadline maps — the plan
    // above handles the "already acked" case without retriggering on every
    // state update elsewhere in the tree.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel.id, messages, wake]);

  // For DMs the channel has no name; resolve the recipient from the
  // server-supplied `recipients` field on the channel (excludes self),
  // falling back to a message-author scan for legacy channels.
  const isDM = channel.type === 'dm' || channel.type === 'group_dm';
  const isThread = channel.type === 'public_thread';
  // Memoized: the legacy fallback path walks the messages array
  // backward to find a non-self author; we don't want that running
  // on every render (the path is rarely hit in practice, but the
  // common case still allocates an inline closure). Memo gates on
  // the inputs that could change the result.
  const dmRecipient = useMemo(() => {
    if (!isDM) return null;
    if (channel.recipients && channel.recipients.length > 0) {
      return channel.recipients[0]!;
    }
    if (!messages) return null;
    const selfId = user?.id;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (m.author && m.author.id && m.author.id !== selfId) return m.author;
    }
    return null;
  }, [isDM, channel.recipients, messages, user?.id]);
  // Personal DM nickname (viewer-private) overrides the peer's real name.
  const dmNick = useDmNickname(dmRecipient?.id);
  const dmDisplayName = dmNick ?? dmRecipient?.displayName;
  // The DM's disappearing-messages timer drives the header indicator, so
  // fetch it on open (and when the tab comes back — a DM_SETTINGS_UPDATE can
  // be lost with a silently dead socket). DM_SETTINGS_UPDATE keeps it live.
  useEffect(() => {
    if (!isDM || document.visibilityState !== 'visible') return;
    void loadDmSettings(channel.id).catch(() => undefined);
  }, [channel.id, isDM, loadDmSettings, wake]);
  // Thread parent — when viewing a thread, the breadcrumb in the header
  // shows the parent channel's name and lets the user navigate back. We
  // resolve via channelsByGuild so we don't need an extra REST call.
  const threadParent = useMemo(() => {
    if (!isThread || !channel.parentId || !channel.guildId) return null;
    const list = channelsByGuild[channel.guildId];
    return list?.find((c) => c.id === channel.parentId) ?? null;
  }, [isThread, channel.parentId, channel.guildId, channelsByGuild]);

  // ── Thread lifecycle state ─────────────────────────────────────────────
  //
  // threadArchived: true when the thread has a non-null threadArchivedAt.
  // The composer gates rendering on this — archived threads are
  // read-only at the server (POST messages rejects with 403) and the
  // UI mirrors that by hiding the composer + showing an archived
  // banner with an Unarchive CTA.
  //
  // canManageThread: true when the user has MANAGE_THREADS from their
  // guild roles (admin / mod), OR when they appear to be the thread's
  // creator (heuristic via the first message in the thread — for
  // forum posts the first message IS the post body; the author is
  // by definition the creator). For message-rooted threads the
  // first message might be the creator's first reply rather than
  // the anchor's author, but the heuristic is conservative — false
  // positives just show a button that the server 403s, false
  // negatives hide a button the user IS entitled to. The server is
  // the source of truth either way.
  //
  // MANAGE_THREADS is a per-channel permission: the server checks it
  // against the parent channel's (and its category's) overrides. The
  // web client has no per-channel resolver, so a channel-level deny
  // still shows the buttons (the server 403s; the toast explains why)
  // and a channel-only allow hides them.
  const threadArchived = isThread && channel.threadArchivedAt != null;

  const myMember = useMemo(() => {
    if (!channel.guildId || !user) return null;
    return (
      membersByGuild[channel.guildId]?.find((m) => m.userId === user.id) ?? null
    );
  }, [channel.guildId, user, membersByGuild]);

  const canManageThread = useMemo(() => {
    if (!isThread || !channel.guildId || !user || !myMember) return false;
    const guild = guildsById[channel.guildId];
    if (!guild) return false;
    // MANAGE_THREADS from guild roles (channel overrides not applied).
    const roles = rolesByGuild[channel.guildId] ?? [];
    const isOwner = guild.ownerId === user.id;
    const perms = computeMemberGuildPerms(roles, channel.guildId, myMember.roleIds, isOwner);
    if (hasBit(perms, 33 /* MANAGE_THREADS */)) return true;
    // Creator heuristic via the first message in the thread.
    const list = messages;
    if (!list || list.length === 0) return false;
    // First message by snowflake order. The messages list is kept
    // sorted ascending by id (see Scroller), so [0] is the oldest.
    return list[0]?.authorId === user.id;
  }, [
    isThread,
    channel.guildId,
    channel.id,
    user,
    myMember,
    guildsById,
    rolesByGuild,
    messages,
  ]);

  // Deleting a thread is DELETE /channels/:id, which needs MANAGE_CHANNELS on
  // the thread's channel (MANAGE_THREADS or being the creator isn't enough),
  // so the Delete button follows that bit — guild-level, like the others.
  const canDeleteThread = useMemo(() => {
    if (!isThread || !channel.guildId || !user || !myMember) return false;
    const guild = guildsById[channel.guildId];
    if (!guild) return false;
    const roles = rolesByGuild[channel.guildId] ?? [];
    const perms = computeMemberGuildPerms(
      roles,
      channel.guildId,
      myMember.roleIds,
      guild.ownerId === user.id,
    );
    return hasBit(perms, 10 /* MANAGE_CHANNELS */);
  }, [isThread, channel.guildId, user, myMember, guildsById, rolesByGuild]);

  // Whether to offer @everyone / @here in the mention autocomplete. Guild
  // channels only, and only when the caller actually has MENTION_EVERYONE
  // (owner/ADMINISTRATOR short-circuit to all-bits inside the compute), so we
  // never suggest a mention the server would 403. Guild-level perms — a
  // per-channel overwrite granting it in an otherwise-denied channel isn't
  // reflected, but the server stays the final authority either way.
  const canMentionEveryone = useMemo(() => {
    if (!channel.guildId || !user || !myMember) return false;
    const guild = guildsById[channel.guildId];
    if (!guild) return false;
    const roles = rolesByGuild[channel.guildId] ?? [];
    const perms = computeMemberGuildPerms(
      roles,
      channel.guildId,
      myMember.roleIds,
      guild.ownerId === user.id,
    );
    return hasBit(perms, 9 /* MENTION_EVERYONE */);
  }, [channel.guildId, user, myMember, guildsById, rolesByGuild]);

  const headerLabel = isDM
    ? (dmDisplayName ?? channel.name ?? 'Direct message')
    : (channel.name ?? '(unnamed)');
  // Presence dot color for the DM header avatar (same mapping as DMList).
  const dmStatus = dmRecipient?.status ?? 'offline';
  const dmStatusDot =
    dmStatus === 'online'
      ? 'bg-emerald-500'
      : dmStatus === 'idle'
        ? 'bg-amber-500'
        : dmStatus === 'dnd'
          ? 'bg-red-500'
          : 'bg-ink-3';
  const composerPlaceholder = isDM
    ? `Message ${dmDisplayName ?? 'this conversation'}`
    : isThread
      ? `Message thread`
      : `Message #${channel.name ?? ''}`;

  // Reply state: the message currently being replied to. Null when no reply
  // is in progress. Set from the per-message Reply action; cleared on send
  // or via the cancel button on the composer's reply chip.
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  // Stable callback for the per-message Reply action. Every visible
  // MessageItem receives this prop; without useCallback the inline
  // arrow would be a fresh function reference on every render of
  // this component, defeating React.memo on MessageItem. setReplyTo
  // (from useState) is itself stable across renders, so this useCallback
  // never re-creates — its identity is fixed for the lifetime of the
  // component instance. (When MessageView re-mounts on channel switch
  // the new instance gets its own stable identity.)
  const onReply = useCallback((m: Message) => setReplyTo(m), []);
  // Drop the reply chip when its message leaves this channel (disappeared,
  // swept, deleted) — not when it merely fell off the front of the loaded
  // window (the 200-row cap trims oldest-first).
  useEffect(() => {
    if (!replyTo || !messages || replyTo.channelId !== channel.id) return;
    if (messages.some((m) => m.id === replyTo.id)) return;
    const first = messages.find((m) => isNumericId(m.id));
    if (first && isNumericId(replyTo.id) && BigInt(first.id) > BigInt(replyTo.id)) return;
    setReplyTo(null);
  }, [messages, replyTo, channel.id]);

  // One-shot reply prefill for guild-channel message deep-links (iOS
  // parity: a notification tap both scrolls to the target message AND
  // puts the composer into reply mode targeting it — guild channels
  // only; DMs get scroll-only). Keyed per jump id so a new message
  // arriving later doesn't re-trigger, and reset on channel switch so
  // revisiting the same link works again.
  const replyPrefillForRef = useRef<string | null>(null);
  useEffect(() => {
    replyPrefillForRef.current = null;
  }, [channel.id]);
  useEffect(() => {
    if (!jumpToMessageId || isDM || replyJump) return;
    if (replyPrefillForRef.current === jumpToMessageId) return;
    // A link the reader has given up for another window (a send, the down
    // arrow, another jump) prefills nothing, then or later: its message
    // turning up in a page they read back to set the composer replying to a
    // message they never chose. As for the jump and the flash (jumpLive).
    if (!jumpLive(jumpKey ?? jumpToMessageId)) {
      replyPrefillForRef.current = jumpToMessageId;
      return;
    }
    const target = messages?.find((m) => m.id === jumpToMessageId);
    if (!target) return;
    replyPrefillForRef.current = jumpToMessageId;
    setReplyTo(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpToMessageId, jumpKey, jumpLive, isDM, messages]);

  // ── Jump-to-newest chevron ──────────────────────────────────────────────
  // "The user has scrolled away from the newest message." Owned HERE rather
  // than inside Scroller because the chevron hangs 2px above the composer
  // wrapper — Scroller's *sibling*, which holds the timeout / locked-E2EE
  // banners and the composer, so the chevron sits above any banner. Only the
  // fixed h-5 typing strip (18.75px at the 15px rem) separates the list from
  // that point, and Scroller's overflow-y-auto box would clip anything it
  // placed there.
  // Scroller publishes this from the SAME PIN_THRESHOLD_PX measurement that
  // gates auto-follow and the "New messages" pill, so the two affordances
  // can never disagree about where "the bottom" is.
  const [scrolledUp, setScrolledUp] = useState(false);
  // Stable identity so Scroller's prop doesn't change every render.
  const onScrolledUpChange = useCallback((v: boolean) => {
    scrolledUpRef.current = v;
    setScrolledUp(v);
    // Down at a gapped window's bottom: its next page, now — unless the
    // reader asked for the newest, which is on its way instead (toPresentRef).
    // Paged in under their own send, it pushed the message off the screen.
    if (!v && !toPresentRef.current) gapPageNowRef.current?.();
  }, []);
  // The composer's emoji picker is open: it opens over the chevron's corner,
  // and the chevron would sit on top of it (see Composer's
  // onEmojiPickerOpenChange), so the chevron steps aside meanwhile.
  const [composerEmojiOpen, setComposerEmojiOpen] = useState(false);
  // Imperative handle to Scroller's scrollToBottom(). A ref, not a state
  // callback: publishing it must never re-render this (large) view.
  const jumpToNewestRef = useRef<(() => void) | null>(null);

  const isDM1to1 = channel.type === 'dm';
  // ── Pending poke ──────────────────────────────────────────────────────
  // While the DM can actually be seen (tab visible, window focused — as for
  // the read ack), its poke notifications close and a pending poke that
  // hasn't been looked at becomes seen: on open, when one lands while it's
  // open, and when the tab comes back. Seen isn't answered — it stays until
  // a poke back, a message here, or ×.
  const pendingPokeId = pendingPoke?.id;
  const pendingPokeSeen = pendingPoke?.seen;
  useEffect(() => {
    if (!isDM1to1 || !conversationVisible()) return;
    markPokeSeen(channel.id);
  }, [channel.id, isDM1to1, pendingPokeId, pendingPokeSeen, markPokeSeen, wake]);
  // Auxiliary panel — pin list and search take up the same overlay slot
  // (the right-hand overlay above the message stream); they're mutually
  // exclusive. `null` collapses both. Search keeps its query string here
  // too so re-opening doesn't lose state mid-session.
  const [overlay, setOverlay] = useState<'pins' | 'search' | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  // Not over the pins or search panel either: it covers the list and the
  // composer, the chevron (z-20) drew on top of it (z-10), and a click
  // meant for a pin or a result under it scrolled the hidden list instead.
  const chevronShown = scrolledUp && !composerEmojiOpen && overlay === null;

  // ── DM settings panel ───────────────────────────────────────────────────
  // Only relevant for 1:1 DMs in v1. Group DMs (channel.type ===
  // 'group_dm') don't expose this affordance yet — the cog button is
  // hidden in that case via the isDM1to1 gate below. A group DM still SHOWS
  // a disappearing-messages timer set elsewhere (header indicator, message
  // markers); it just can't be changed from here.
  const [dmSettingsOpen, setDmSettingsOpen] = useState(false);
  // The Disappearing Messages screen. Hosted here, not inside the panel
  // (see the lazy import above). This view isn't remounted per channel, so
  // close it on a switch — a staged pick must never save to another DM.
  const [disappearingOpen, setDisappearingOpen] = useState(false);
  useEffect(() => {
    setDisappearingOpen(false);
  }, [channel.id]);
  // ── Zekk Pet ──────────────────────────────────────────────────────────
  // 1:1 DMs only, and only when the server's READY advertised the feature.
  // Fetched on open and when the tab comes back (an event can be lost with
  // a silently dead socket); DM_PET_UPDATE keeps it live. The mood also
  // turns on the clock (18:00 UTC, midnight UTC) with no event, and so does
  // the streak Adopt and Accept need, so the open DM refetches at the next
  // of those.
  const petsHere = isDM1to1 && zekkPetEnabled;
  const pet = petsHere ? (petState?.pet ?? null) : null;
  const [petOpen, setPetOpen] = useState(false);
  const closePet = useCallback(() => setPetOpen(false), []);
  useEffect(() => {
    setPetOpen(false);
  }, [channel.id]);
  const petBannerView = petsHere ? petBanner(petState, user?.id, headerLabel) : null;
  // Read by the retries below, which outlive the render that scheduled them.
  const petMissingRef = useRef(petState === undefined);
  petMissingRef.current = petState === undefined;
  useEffect(() => {
    if (!petsHere || document.visibilityState !== 'visible') return;
    // A failed fetch with no pet loaded yet is retried (backed off): nothing
    // else re-reads a DM that has no entry. A switch away cancels it.
    return fetchPetWithRetry(() => loadDmPet(channel.id), () => petMissingRef.current);
  }, [channel.id, petsHere, loadDmPet, wake]);
  // The boundaries are the server's, so count in server time: a device clock
  // that runs fast would refetch before the day turned there, get the same
  // DTO back and then have no boundary left to wait for.
  const clockOffsetMs = useAppStateSelector((v) =>
    effectiveOffset(v.state.serverClockOffsetMs, v.state.dateClockOffsetMs),
  );
  // With no adopted pet, the bar's Adopt (and Accept on their invite) need a
  // live streak, which breaks at midnight UTC with no event either.
  const petBarNeedsStreak =
    petBannerView?.kind === 'adopt' || (petBannerView?.kind === 'invited' && !petBannerView.locked);
  const petRefreshAt =
    pet && pet.status !== 'invited'
      ? petNextRefreshAt(pet, serverNow(clockOffsetMs))
      : petBarNeedsStreak
        ? nextUtcMidnightRefreshAt(serverNow(clockOffsetMs))
        : null;
  useEffect(() => {
    if (!petsHere || petRefreshAt === null) return;
    const t = window.setTimeout(
      () => void loadDmPet(channel.id).catch(() => undefined),
      timeoutUntil(petRefreshAt, clockOffsetMs),
    );
    return () => window.clearTimeout(t);
  }, [channel.id, petsHere, petRefreshAt, clockOffsetMs, loadDmPet]);
  // Shared-media gallery visibility. Hosted at the MessageView level (a
  // stable parent) so the full-screen, body-portaled modal isn't a child of
  // the click-outside-trapped DmSettingsPanel.
  const [mediaGalleryOpen, setMediaGalleryOpen] = useState(false);
  // Reactive E2EE key availability so the locked-DM banner appears/disappears
  // live the moment the conversation is unlocked (mirrors MessageItem).
  const keyVersion = useSyncExternalStore(subscribeToKeyChanges, getKeyVersion, getKeyVersion);
  // A DM encrypted before purge proofs existed (or by an older client) has
  // none on the server; register ours as soon as this device holds the key.
  useEffect(() => {
    void ensurePurgeProofRegistered(rest, channel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rest, channel.id, channel.e2eeEnabled, channel.e2eeVerifier, channel.e2eePurgeProofSet, keyVersion]);
  // Ref to the cog button so the DmSettingsPanel's click-outside
  // listener can ignore clicks on the toggle itself. Without this,
  // clicking the cog while the panel is open fires the panel's
  // mousedown listener (closes), then the button's onClick toggles
  // (reopens) — net effect: panel never closes.
  const dmSettingsToggleRef = useRef<HTMLButtonElement | null>(null);
  // Where the pet card sends focus when its opener (the header pet) is gone:
  // the gear stays in every 1:1 DM's header.
  const focusDmSettingsToggle = useCallback(() => dmSettingsToggleRef.current?.focus(), []);

  // ── Thread archive/unarchive state ─────────────────────────────────────
  // Single busy flag for both directions (the button is only visible for
  // one direction at a time based on threadArchived). Server broadcasts
  // CHANNEL_UPDATE which updates channel.threadArchivedAt in AppState; we
  // don't apply optimistic local state since the round-trip is fast.
  const [archiveBusy, setArchiveBusy] = useState(false);

  async function handleArchiveToggle() {
    if (archiveBusy || !isThread) return;
    setArchiveBusy(true);
    try {
      if (threadArchived) {
        await rest.unarchiveThread(channel.id);
        toasts.push('Thread unarchived', 'success');
      } else {
        await rest.archiveThread(channel.id);
        toasts.push('Thread archived', 'info');
      }
    } catch (e) {
      toasts.push(threadToggleErrorMessage(e, 'Could not change archive state'), 'error');
    } finally {
      setArchiveBusy(false);
    }
  }

  // ── Thread resolved state ──────────────────────────────────────────────
  // Mirror of the archive flow. Calls rest.resolveThread /
  // unresolveThread; the gateway dispatches CHANNEL_UPDATE which
  // patches channel.threadResolvedAt in AppState so the UI flips.
  const threadResolved = isThread && channel.threadResolvedAt != null;
  const [resolveBusy, setResolveBusy] = useState(false);

  async function handleResolveToggle() {
    if (resolveBusy || !isThread) return;
    setResolveBusy(true);
    try {
      if (threadResolved) {
        await rest.unresolveThread(channel.id);
        toasts.push('Marked as unresolved', 'info');
      } else {
        await rest.resolveThread(channel.id);
        toasts.push('Marked as resolved', 'success');
      }
    } catch (e) {
      toasts.push(threadToggleErrorMessage(e, 'Could not change resolved state'), 'error');
    } finally {
      setResolveBusy(false);
    }
  }

  // ── Thread delete ──────────────────────────────────────────────────────
  // Hard-delete is irreversible (unlike archive) so it's behind a
  // confirm() prompt. After server confirms, we navigate back to the
  // parent forum since the user's current page is about to be a 404.
  // The CHANNEL_DELETE broadcast removes the channel from AppState in
  // the same tick — by the time the navigate runs, the destination
  // already has the post gone from the list.
  const [deleteBusy, setDeleteBusy] = useState(false);

  async function handleDeleteThread() {
    if (deleteBusy || !isThread) return;
    const label = channel.name ?? 'this thread';
    if (
      !confirm(
        `Delete "${label}"?\n\nAll messages will be permanently removed. This cannot be undone.`,
      )
    ) {
      return;
    }
    setDeleteBusy(true);
    try {
      await rest.deleteChannel(channel.id);
      toasts.push('Thread deleted', 'info');
      // Navigate back to the parent forum (or to the guild root if
      // somehow the parent is missing). The CHANNEL_DELETE broadcast
      // updates AppState in parallel.
      if (channel.parentId && channel.guildId) {
        nav(`/channels/${channel.guildId}/${channel.parentId}`);
      } else if (channel.guildId) {
        nav(`/channels/${channel.guildId}`);
      }
    } catch (e) {
      toasts.push(
        e instanceof ApiError ? e.message : 'Could not delete thread',
        'error',
      );
      setDeleteBusy(false);
    }
    // No finally — on success we navigate away, so resetting state on
    // an unmounted component would warn. The catch branch resets.
  }

  return (
    <>
      <header
        className={`px-4 h-12 border-b flex items-center gap-2 relative ${isThread ? '' : 'pl-12 xl:pl-4'}`}
        style={{ borderBottomColor: 'var(--zk-line-soft)' }}
      >
        {/* Header icon / back button. For threads we render an explicit
            back-arrow button that navigates to the parent forum/channel
            — the existing breadcrumb in the title only shows on sm+ so
            mobile users had no way back. For non-thread channels we
            render the type-appropriate static icon in the accent color
            (matches the ForumView header for visual consistency across
            channel types). */}
        {isThread && channel.parentId && channel.guildId ? (
          <button
            type="button"
            onClick={() =>
              nav(`/channels/${channel.guildId}/${channel.parentId}`)
            }
            className="shrink-0 w-10 h-10 -ml-1 flex items-center justify-center rounded text-ink-2 hover:text-ink-1 hover:bg-bg-3 transition-colors"
            aria-label="Back to forum"
            title="Back to forum"
          >
            <ChevronLeft size={20} />
          </button>
        ) : isDM ? (
          // Recipient avatar with presence dot + conditional E2EE lock
          // corner badge (iOS parity: MessageViews.swift DM header shows a
          // 28pt Avatar with status, lock.fill badge pinned top-trailing
          // when the conversation is E2EE). Same markup as the DM-list row.
          <span className="relative w-7 h-7 shrink-0">
            <span
              className={`absolute inset-0 rounded-full text-[11px] flex items-center justify-center font-medium ${avatarColor(dmRecipient?.id ?? channel.id)}`}
            >
              {avatarInitials(headerLabel) || '?'}
            </span>
            <AvatarImage src={dmRecipient?.avatarUrl} />
            <span
              aria-hidden
              className={`absolute bottom-0 right-0 w-[10px] h-[10px] rounded-full border-2 border-bg-1 ${dmStatusDot}`}
            />
            {channel.e2eeEnabled && (
              // End-to-end encrypted indicator — pinned to the avatar's
              // top-right corner, exactly like the DM-list row badge (see
              // DMList.tsx for the pixel-placement rationale).
              <span
                className="absolute -top-0.5 -right-0.5 w-[13px] h-[13px] rounded-full bg-bg-2 border border-accent/45"
                title="End-to-end encrypted"
                aria-label="End-to-end encrypted"
              >
                <Lock size={8} className="absolute left-[2px] top-[1px] -translate-x-[0.5px] text-accent" />
              </span>
            )}
          </span>
        ) : isThread ? (
          <MessageSquare size={18} className="text-accent shrink-0" />
        ) : (
          <Hash size={18} className="text-accent shrink-0" />
        )}
        {/* Thread breadcrumb: shows "in #parent-channel" with a clickable
            link back to the parent. Long thread names truncate before the
            breadcrumb so users always see "this is a thread of X". */}
        {isThread && threadParent ? (
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            <span className="font-semibold truncate">{headerLabel}</span>
            <span className="text-ink-3 text-xs shrink-0 hidden sm:inline">in</span>
            <button
              type="button"
              onClick={() => {
                if (threadParent.guildId) {
                  nav(`/channels/${threadParent.guildId}/${threadParent.id}`);
                }
              }}
              className="text-xs text-ink-3 hover:text-ink-1 hover:underline truncate shrink-0 hidden sm:flex items-center gap-0.5"
              title={`Open #${threadParent.name ?? '(channel)'}`}
            >
              <Hash size={11} />
              {threadParent.name ?? '(channel)'}
            </button>
          </div>
        ) : (
          <>
            {/* In a 1:1 DM the name is a button that opens the SAME ProfileCard
                popover every avatar in the app opens (useProfileCard). Guild
                channels and group DMs keep the plain static span — there's no
                single user behind a #channel / group name to profile. */}
            {isDM1to1 && dmRecipient ? (
              <DmHeaderName user={dmRecipient} label={headerLabel} />
            ) : (
              <span className="font-semibold truncate">{headerLabel}</span>
            )}
            {/* Messaging-streak chip right after the name (iOS parity:
                StreakChip in the DM header when streak > 0). */}
            {isDM && typeof channel.streak === 'number' && channel.streak > 0 && (
              <DmStreakPill streak={channel.streak} />
            )}
            {/* Zekk Pet next to the streak (an egg while the invite is open). */}
            {pet && <DmPetButton pet={pet} onOpen={() => setPetOpen(true)} />}
            {/* Disappearing-messages indicator while the timer is on. Next
                to a pet it's only the stopwatch on a phone: with the streak,
                the pet, the timer text and four actions the row overflows a
                360px screen and the Conversation settings gear is cut off.
                It never hides — it's the DM's only cue that messages
                disappear. */}
            {isDM && typeof dmTimer === 'number' && dmTimer > 0 && (
              <DisappearingPill
                seconds={dmTimer}
                onClick={isDM1to1 ? () => setDisappearingOpen(true) : undefined}
                compact={!!pet}
              />
            )}
            {channel.topic && (
              <>
                <span className="text-ink-3 shrink-0 hidden sm:inline">·</span>
                <span className="text-ink-2 text-sm truncate hidden sm:inline">{channel.topic}</span>
              </>
            )}
          </>
        )}
        {/* Header actions on the right. Search is visible everywhere. The
            Pins button is hidden in DMs — pinning 403s there anyway, and
            saved (bookmarked) messages cover the "keep this" need — but
            stays in guild channels, where pins are a shared feature. */}
        <div className="ml-auto flex items-center gap-1 shrink-0">
          {/* Search leads the action group — ahead of the DM call button and
              the channel Pins button. Hidden in E2EE DMs (iOS parity): the
              server only holds ciphertext there, so search can never match
              message content — showing a button that always returns nothing
              reads as broken. */}
          {channel.e2eeEnabled !== true && (
            <button
              type="button"
              onClick={() => setOverlay(overlay === 'search' ? null : 'search')}
              className={`w-8 h-8 flex items-center justify-center rounded transition-colors ${
                overlay === 'search'
                  ? 'bg-bg-3 text-ink-1'
                  : 'text-ink-3 hover:text-ink-1 hover:bg-bg-3'
              }`}
              aria-label="Search messages"
              title="Search"
            >
              <Search size={16} />
            </button>
          )}
          {/* Call button shows for ALL DMs including group DMs (iOS
              parity: the phone button gates on channel.isDM which covers
              dm + group_dm; only poke is 1:1-only). The join/leave flow
              inside the button is channel-generic. */}
          {isDM && (
            <DmHeaderCallButton channel={channel} />
          )}
          {isDM1to1 && (
            <DmHeaderPokeButton channel={channel} pending={!!pendingPoke} />
          )}
          {isDM1to1 && (
            <button
              ref={dmSettingsToggleRef}
              type="button"
              onClick={() => setDmSettingsOpen((v) => !v)}
              className={`w-8 h-8 flex items-center justify-center rounded transition-colors ${
                dmSettingsOpen
                  ? 'bg-bg-3 text-ink-1'
                  : 'text-ink-3 hover:text-ink-1 hover:bg-bg-3'
              }`}
              aria-label="Conversation settings"
              title="Conversation settings"
              aria-expanded={dmSettingsOpen}
            >
              <SettingsIcon size={16} />
            </button>
          )}
          {isThread && canManageThread && (
            <button
              type="button"
              onClick={() => void handleResolveToggle()}
              disabled={resolveBusy}
              className={`w-8 h-8 flex items-center justify-center rounded transition-colors disabled:opacity-50 disabled:cursor-wait ${
                threadResolved
                  ? 'text-emerald-300 hover:text-ink-1 hover:bg-bg-3 ring-1 ring-emerald-400/40'
                  : 'text-ink-3 hover:text-emerald-300 hover:bg-bg-3'
              }`}
              aria-label={threadResolved ? 'Mark as unresolved' : 'Mark as resolved'}
              title={threadResolved ? 'Resolved — click to clear' : 'Mark as resolved'}
              aria-pressed={threadResolved}
            >
              <CheckCircle size={16} />
            </button>
          )}
          {isThread && canManageThread && (
            <button
              type="button"
              onClick={() => void handleArchiveToggle()}
              disabled={archiveBusy}
              className={`w-8 h-8 flex items-center justify-center rounded transition-colors disabled:opacity-50 disabled:cursor-wait ${
                threadArchived
                  ? 'text-accent hover:text-ink-1 hover:bg-bg-3 ring-1 ring-accent/40'
                  : 'text-ink-3 hover:text-ink-1 hover:bg-bg-3'
              }`}
              aria-label={threadArchived ? 'Unarchive thread' : 'Archive thread'}
              title={threadArchived ? 'Unarchive thread' : 'Archive thread'}
            >
              <Archive size={16} />
            </button>
          )}
          {isThread && canDeleteThread && (
            <button
              type="button"
              onClick={() => void handleDeleteThread()}
              disabled={deleteBusy}
              className="w-8 h-8 flex items-center justify-center rounded transition-colors text-ink-3 hover:text-red-300 hover:bg-red-500/10 disabled:opacity-50 disabled:cursor-wait"
              aria-label="Delete thread"
              title="Delete thread"
            >
              <Trash size={16} />
            </button>
          )}
          {!isDM && (
            <button
              type="button"
              onClick={() => setOverlay(overlay === 'pins' ? null : 'pins')}
              className={`w-8 h-8 flex items-center justify-center rounded transition-colors ${
                overlay === 'pins'
                  ? 'bg-bg-3 text-ink-1'
                  : 'text-ink-3 hover:text-ink-1 hover:bg-bg-3'
              }`}
              aria-label="View pinned messages"
              title="Pinned messages"
            >
              <Pin size={16} />
            </button>
          )}
          {/* Members — guild channels only (DMs have no member list).
              Mobile-only: desktop shows the always-on member column, so this
              opens the drawer on phones. Sits after Pin → search · pin ·
              members. Replaces the old floating top-right button that
              overlapped these header actions. */}
          {!isDM && (
            <button
              type="button"
              onClick={() => onOpenMembers?.()}
              className="wide:hidden w-8 h-8 flex items-center justify-center rounded transition-colors text-ink-3 hover:text-ink-1 hover:bg-bg-3"
              aria-label="Members"
              title="Members"
            >
              <UsersIcon size={16} />
            </button>
          )}
        </div>
        {isDM1to1 && dmSettingsOpen && user && (
          <Suspense fallback={null}>
            <DmSettingsPanel
              channel={channel}
              selfId={user.id}
              onClose={() => setDmSettingsOpen(false)}
              onOpenMedia={() => {
                // Close the popover so it isn't stranded behind the
                // full-screen gallery, then open the gallery (hosted below,
                // outside the panel's DOM subtree).
                setDmSettingsOpen(false);
                setMediaGalleryOpen(true);
              }}
              onOpenDisappearing={() => {
                // Same hand-off as Shared media: close the popover, then open
                // the screen hosted below, outside the panel's DOM subtree.
                setDmSettingsOpen(false);
                setDisappearingOpen(true);
              }}
              toggleButtonRef={dmSettingsToggleRef}
            />
          </Suspense>
        )}
        {isDM1to1 && disappearingOpen && (
          <Suspense fallback={null}>
            <DisappearingMessagesModal
              channel={channel}
              onClose={() => setDisappearingOpen(false)}
            />
          </Suspense>
        )}
        {isDM1to1 && mediaGalleryOpen && (
          <Suspense fallback={null}>
            <MediaGalleryModal
              channel={channel}
              onClose={() => setMediaGalleryOpen(false)}
            />
          </Suspense>
        )}
        {petsHere && petOpen && user && (
          <Suspense fallback={null}>
            <ZekkPetModal
              channelId={channel.id}
              peerName={headerLabel}
              selfId={user.id}
              onClose={closePet}
              returnFocus={focusDmSettingsToggle}
            />
          </Suspense>
        )}
      </header>
      {/* The poke waiting for an answer here (Pokes.tsx): "👉 Alice poked
          you · 2h [Poke back] [×]". Keyed by channel like the pet bar below;
          when it goes while focused, focus moves to the gear. */}
      {isDM1to1 && pendingPoke && (
        <PokePendingBar
          key={channel.id}
          channelId={channel.id}
          name={headerLabel}
          returnFocus={focusDmSettingsToggle}
        />
      )}
      {/* Zekk Pet adopt / invite bar. Keyed by channel so a pending action
          never carries over to another DM. When it goes while focused,
          focus moves to the gear, as it does from the pet card. */}
      {petsHere && petBannerView && (
        <PetAdoptBanner
          key={channel.id}
          channelId={channel.id}
          banner={petBannerView}
          returnFocus={focusDmSettingsToggle}
        />
      )}

      <div className="flex-1 min-h-0 flex relative">
        <div className="flex-1 min-w-0 flex flex-col">
          <Scroller
            messages={messages}
            channel={channel}
            loaded={loaded}
            selfId={user?.id}
            onReply={onReply}
            jumpToMessageId={jumpToMessageId}
            jumpKey={jumpKey}
            jumpLive={jumpLive}
            unreadBoundary={unreadBoundary}
            tailGapped={tailGapped}
            toPresentRef={toPresentRef}
            onLeaveGap={leaveGappedWindow}
            onScrolledUpChange={onScrolledUpChange}
            jumpToNewestRef={jumpToNewestRef}
          />

          <TypingIndicator channelId={channel.id} chevronShown={chevronShown} />

          {threadArchived ? (
            // Archived thread — composer is hidden and replaced with a
            // banner. Server enforces read-only via the POST messages
            // gate; this banner makes the state legible client-side so
            // users don't try to type and hit a 403. Managers see an
            // Unarchive CTA; non-managers see only the status.
            <div
              role="status"
              className="mx-3 mt-2 mb-5 px-4 py-3 rounded-lg border border-line bg-bg-2/60 flex items-start gap-3"
            >
              <Archive size={18} className="text-ink-3 shrink-0 mt-0.5" />
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium text-ink-1">
                  This thread is archived
                </p>
                <p className="text-xs text-ink-3 mt-0.5">
                  No new messages can be posted. Existing messages stay
                  visible and searchable.
                </p>
              </div>
              {canManageThread && (
                <button
                  type="button"
                  onClick={() => void handleArchiveToggle()}
                  disabled={archiveBusy}
                  className="shrink-0 px-3 py-1.5 rounded-md bg-accent hover:bg-accent/90 disabled:opacity-50 disabled:cursor-wait text-white text-xs font-medium transition-colors"
                >
                  {archiveBusy ? 'Unarchiving…' : 'Unarchive'}
                </button>
              )}
            </div>
          ) : (
            <>
            {/* Composer wrapper — exists ONLY to anchor the jump-to-newest
                chevron. `bottom-full` + `mb-[2px]` puts the button exactly
                2px above the top of this wrapper: the composer's top border,
                or the banner above it when there is one (timed out, a locked
                E2EE DM) — so it never sits on a banner's "Enter password",
                just as iOS's sits above whatever its list's bottom inset
                holds. In the message-list area, never inside the text box,
                never over the send button. The newest message's "Sent" /
                "Delivered" / "Read" line in the same column is no worry: the
                chevron shows only 200px up (PIN_THRESHOLD_PX). Nor is the
                emoji picker or the pins / search panel, which it steps
                aside for (chevronShown).
                The right offset lines the tap target up with the send
                button's centre. At the app's 15px rem the composer pads
                `px-4` (15px), the input row has a 1px border and pads `px-2`
                (7.5px), and the send button is `w-8` (30px), so its centre
                sits 15+1+7.5+15 = 38.5px from the right edge; the `w-11`
                box (41.25px) centres at 18+20.625 = 38.6px.
                Rendered conditionally rather than faded out: at the bottom
                it must be gone from the tree, not an invisible square
                sitting on top of the composer eating taps. */}
            <div className="relative">
              {chevronShown && (
                <button
                  type="button"
                  onClick={() => jumpToNewestRef.current?.()}
                  className="group absolute bottom-full right-[18px] mb-[2px] w-11 h-11 flex items-end justify-center z-20"
                  title="Jump to newest messages"
                  aria-label="Jump to newest messages"
                >
                  {/* `w-9` disc (33.75px at the 15px rem; iOS draws 36pt) /
                      15px glyph / opaque bg-2 / 1px line border /
                      black-35% shadow at y+2 blur 6 — the one cross-platform
                      spec, taken from iOS. The fill is opaque (not `/90` with
                      a backdrop-blur) because nothing but message rows sits
                      behind it, and the blur was buying a compositing layer
                      for an effect no one could see.

                      `items-end` (not `items-center`) is load-bearing: the
                      `w-11` box (41.25px) is the tap target, and centring the
                      disc inside it leaves 3.75px of dead padding UNDER the
                      disc. Added to the 2px margin that made the visible gap
                      5.75px — three times the spec — while the code still
                      read as "2".
                      Bottom-aligning makes the DISC flush with the box, so the
                      2px margin is the gap you actually see. iOS grows its tap
                      target up-and-left for the same reason
                      (MessageViews.swift, .bottomTrailing) and Android moved
                      its 2dp outside .size(). Measured, not eyeballed. */}
                  <span className="w-9 h-9 flex items-center justify-center rounded-full border border-line bg-bg-2 shadow-[0_2px_6px_rgba(0,0,0,0.35)] text-ink-2 group-hover:text-ink-1 group-hover:bg-bg-3 transition-colors">
                    <ChevronDown size={15} />
                  </span>
                </button>
              )}
            {/* Timeout banner — proactive: shows above the composer
                while the current user is timed out in this guild. The
                send path also catches TIMED_OUT errors and toasts, but
                this banner spares the user from typing a message just
                to learn they can't send it. Guild-channel only (DMs
                have no timeout concept). The "until" timestamp is read
                from membersByGuild rather than usersById because
                timeouts are guild-scoped — the same user can be timed
                out in one guild and free in another. Not over an archived
                thread: nothing can be posted there by anyone. */}
            {(() => {
              if (!channel.guildId || !user) return null;
              const memberList = membersByGuild[channel.guildId];
              const selfMember = memberList?.find((m) => m.userId === user.id);
              const iso = selfMember?.communicationDisabledUntil;
              if (!iso) return null;
              const until = new Date(iso);
              if (Number.isNaN(until.getTime()) || until.getTime() <= Date.now()) return null;
              const sameDay = until.toDateString() === new Date().toDateString();
              const friendly = sameDay
                ? until.toLocaleTimeString(undefined, {
                    hour: 'numeric',
                    minute: '2-digit',
                  })
                : until.toLocaleString(undefined, {
                    weekday: 'short',
                    month: 'short',
                    day: 'numeric',
                    hour: 'numeric',
                    minute: '2-digit',
                  });
              return (
                <div
                  role="status"
                  aria-live="polite"
                  className="mx-3 mb-2 px-3 py-2 rounded-md bg-amber-950/40 border border-amber-900/60 text-amber-200 text-xs flex items-center gap-2"
                >
                  <span className="font-medium">Timed out</span>
                  <span className="text-amber-300/80">
                    You can send messages again at {friendly}
                  </span>
                </div>
              );
            })()}

            {/* Locked-E2EE banner. When a DM is encrypted but this device
                has no key, every message shows a lock tombstone and sending
                is blocked — without a visible way to unlock, a newcomer reads
                it as "my messages are gone." This gives an explicit
                [Enter password] that opens the existing unlock panel. Gate
                matches the send-gate exactly so banner-visible ⇔ send-blocked.
                keyVersion makes it disappear live on unlock. On a plain-http
                origin (no WebCrypto) a password can't help, so the banner
                says why instead. */}
            {isDM1to1 &&
              channel.e2eeEnabled === true &&
              !dmE2eeSuppressed(supervision, channel) &&
              !e2eeSupported() && (
                <div
                  role="status"
                  className="mx-3 mb-2 px-3 py-2 rounded-md bg-amber-500/10 border border-amber-500/30 flex items-center gap-3"
                >
                  <Lock size={16} className="text-amber-400 shrink-0" />
                  <div className="flex-1 min-w-0 text-sm text-ink-2">{E2EE_INSECURE_MESSAGE}</div>
                </div>
              )}
            {isDM1to1 &&
              channel.e2eeEnabled === true &&
              !dmE2eeSuppressed(supervision, channel) &&
              e2eeSupported() &&
              !hasLocalKey(channel.id) &&
              (void keyVersion, true) && (
                <div
                  role="status"
                  className="mx-3 mb-2 px-3 py-2 rounded-md bg-amber-500/10 border border-amber-500/30 flex items-center gap-3"
                >
                  <Lock size={16} className="text-amber-400 shrink-0" />
                  <div className="flex-1 min-w-0 text-sm">
                    <span className="text-amber-200 font-medium">This conversation is encrypted.</span>
                    <span className="text-ink-2 hidden sm:inline"> Enter the password to read and send messages.</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setDmSettingsOpen(true)}
                    className="shrink-0 px-3 py-1.5 rounded-md bg-amber-600 hover:bg-amber-700 text-white text-xs sm:text-sm font-medium transition-colors"
                  >
                    Enter password
                  </button>
                </div>
              )}
            <Composer
              channel={channel}
              onEmojiPickerOpenChange={setComposerEmojiOpen}
              placeholder={composerPlaceholder}
              canMentionEveryone={canMentionEveryone}
              replyTo={replyTo}
              onCancelReply={() => setReplyTo(null)}
              onSend={async (content, files, poll, stickerId, voiceMessage) => {
                // Apply built-in slash command transforms first
                // (`/me waves` → `*alice waves*` etc). Pure text
                // sugar; the server stores the transformed text.
                // Done BEFORE encryption so E2EE wraps the
                // substituted output and recipients see the same
                // styled message.
                let processedContent = content;
                if (content && content.startsWith('/')) {
                  const { transformSlashCommand } = await import(
                    '../lib/slashCommands'
                  );
                  const slash = transformSlashCommand(content, {
                    displayName: user?.displayName,
                    username: user?.username,
                  });
                  processedContent = slash.content;
                }

                // ── E2EE shared-key model ──────────────────────────────
                //   If E2EE is enabled on this DM, the user must have
                //   the conversation password's derived key cached
                //   locally before they can send. We don't silently
                //   fall back to plaintext when the key is missing:
                //   the user explicitly enabled E2EE and surprise-
                //   leaking a single message would defeat the
                //   purpose. Instead, surface a toast prompting them
                //   to enter the password — that part is handled by
                //   the password-prompt UI in MessageView when the
                //   user opens an E2EE'd DM without a local key.
                let outgoingContent = processedContent;
                if (
                  isDM1to1 &&
                  processedContent &&
                  processedContent.trim().length > 0 &&
                  channel.e2eeEnabled &&
                  !dmE2eeSuppressed(supervision, channel)
                ) {
                  try {
                    if (!e2eeSupported()) {
                      toasts.push(E2EE_INSECURE_MESSAGE, 'error');
                      return false; // abort send
                    }
                    const { encryptForDm, hasLocalKey } = await import('../lib/e2ee');
                    if (!hasLocalKey(channel.id)) {
                      toasts.push(
                        'Enter the conversation password to send encrypted messages.',
                        'error',
                      );
                      return false; // abort send
                    }
                    const encrypted = await encryptForDm(
                      processedContent,
                      channel.id,
                      channel.e2eeVerifier,
                    );
                    if (encrypted) {
                      // Ciphertext is ~34% larger than plaintext; if it would
                      // exceed the server's content cap, fail clearly here
                      // rather than letting the server reject it with a cryptic
                      // length error.
                      if (encrypted.length > 4000) {
                        toasts.push(
                          'This message is too long to send in an encrypted DM. Shorten it and try again.',
                          'error',
                        );
                        return false;
                      }
                      outgoingContent = encrypted;
                    } else {
                      // null here also covers a stale key dropped by the
                      // verifier guard — encryptForDm cleared it, so the next
                      // attempt prompts for the new conversation password.
                      toasts.push(
                        'Encryption failed — message not sent.',
                        'error',
                      );
                      return false;
                    }
                  } catch {
                    toasts.push('Encryption failed — message not sent.', 'error');
                    return false;
                  }
                }

                // E2EE: attachments must be encrypted too — including voice
                // notes (the player decrypts .zke audio for playback). Guard
                // the key for ANY attachment-bearing message: the text guard
                // above only fires when there's text, so an attachment-only
                // send would otherwise slip through and leak plaintext.
                let encryptAttachmentsForDm: string | undefined;
                if (
                  isDM1to1 &&
                  files.length > 0 &&
                  channel.e2eeEnabled &&
                  !dmE2eeSuppressed(supervision, channel)
                ) {
                  const { hasLocalKey } = await import('../lib/e2ee');
                  if (!hasLocalKey(channel.id)) {
                    toasts.push(
                      'Enter the conversation password to send encrypted attachments.',
                      'error',
                    );
                    return false;
                  }
                  encryptAttachmentsForDm = channel.id;
                }

                // Optimistic insertion — bubble appears immediately, with
                // upload progress and a retry affordance on failure. The
                // promise resolves as soon as the placeholder is in the
                // chat, so the composer clears at once (iOS / Android) while
                // an upload carries on behind the bubble; how the send ends
                // (real DTO replaces the placeholder, or the bubble flips to
                // `failed` with Retry) shows there, never here.
                // Their own message goes to the bottom: a jump still on its
                // way (a reply quote clicked a moment ago) lands nowhere.
                supersedeWindowJump(channel.id);
                await sendMessageOptimistic(channel.id, {
                  content: outgoingContent,
                  files,
                  replyToId: replyTo?.id,
                  ...(poll ? { poll } : {}),
                  ...(stickerId ? { stickerId } : {}),
                  ...(voiceMessage ? { voiceMessage } : {}),
                  ...(encryptAttachmentsForDm ? { encryptAttachmentsForDm } : {}),
                });
                // Sent from a window short of the present (a reply jump's):
                // the message goes to the end of the conversation, so the
                // present comes in for it (iOS leaveGappedWindow).
                leaveGappedWindow();
                setReplyTo(null);
                return true;
              }}
              onScheduleSend={async (content, scheduledForIso) => {
                // Run slash commands so a "/me waves" scheduled for
                // tomorrow still renders as the action when it fires.
                let processedContent = content;
                if (content && content.startsWith('/')) {
                  const { transformSlashCommand } = await import(
                    '../lib/slashCommands'
                  );
                  const slash = transformSlashCommand(content, {
                    displayName: user?.displayName,
                    username: user?.username,
                  });
                  processedContent = slash.content;
                }
                // E2EE: pre-encrypt under the conversation key. The server
                // stores and later fires the ciphertext verbatim (it never
                // needs the plaintext); the recipient decrypts on receipt
                // like any encrypted message. The passphrase-derived key is
                // stable, so it's still valid when the message fires —
                // re-keying the DM before then invalidates pending sends.
                let scheduledContent = processedContent;
                if (
                  isDM1to1 &&
                  processedContent &&
                  processedContent.trim().length > 0 &&
                  channel.e2eeEnabled &&
                  !dmE2eeSuppressed(supervision, channel)
                ) {
                  if (!e2eeSupported()) {
                    toasts.push(E2EE_INSECURE_MESSAGE, 'error');
                    return;
                  }
                  const { encryptForDm, hasLocalKey } = await import('../lib/e2ee');
                  if (!hasLocalKey(channel.id)) {
                    toasts.push(
                      'Enter the conversation password to schedule encrypted messages.',
                      'error',
                    );
                    return;
                  }
                  const encrypted = await encryptForDm(
                    processedContent,
                    channel.id,
                    channel.e2eeVerifier,
                  );
                  if (!encrypted) {
                    toasts.push('Encryption failed — message not scheduled.', 'error');
                    return;
                  }
                  // Ciphertext is ~34% larger than plaintext; if it exceeds the
                  // server's content cap, fail clearly here rather than letting
                  // the server reject it with a cryptic length error.
                  if (encrypted.length > 4000) {
                    toasts.push(
                      'This message is too long to schedule in an encrypted DM. Shorten it and try again.',
                      'error',
                    );
                    return;
                  }
                  scheduledContent = encrypted;
                }
                try {
                  await rest.scheduleMessage(channel.id, {
                    content: scheduledContent,
                    scheduledFor: scheduledForIso,
                    replyToMessageId: replyTo?.id ?? null,
                  });
                } catch (err) {
                  // Surface the server's specific error rather than
                  // letting the picker's generic "Schedule failed"
                  // catchall handle it. The server messages explain
                  // the actual reason (cooldown, permission, format).
                  toasts.push(
                    err instanceof ApiError
                      ? err.message
                      : 'Could not schedule the message',
                    'error',
                  );
                  throw err; // Re-throw so the picker keeps itself open for retry
                }
                setReplyTo(null);
                // Format the chosen time for the toast — matches the
                // picker's summary line so users get visual continuity.
                const d = new Date(scheduledForIso);
                const when = d.toLocaleString(undefined, {
                  weekday: 'short',
                  month: 'short',
                  day: 'numeric',
                  hour: 'numeric',
                  minute: '2-digit',
                });
                toasts.push(`Scheduled for ${when}.`, 'success');
              }}
            />
            </div>
            </>
          )}
        </div>

        {/* Right-side overlay: pin list or search results */}
        {overlay === 'pins' && (
          <PinPanel channel={channel} onClose={() => setOverlay(null)} />
        )}
        {overlay === 'search' && (
          <SearchPanel
            channel={channel}
            query={searchQuery}
            onQueryChange={setSearchQuery}
            onClose={() => setOverlay(null)}
          />
        )}
      </div>
    </>
  );
}

// ── Scroller (handles auto-scroll-to-bottom while letting users scroll up) ──

/**
 * Whether a message id looks like a server-issued snowflake (pure
 * digits) vs a client-issued optimistic placeholder (`local-...`).
 * BigInt() accepts only digits, so guarding with this prevents the
 * comparison from throwing when a placeholder id occupies the slot
 * mid-send.
 */
function isNumericId(id: string): boolean {
  if (id.length === 0) return false;
  for (let i = 0; i < id.length; i++) {
    const c = id.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

function Scroller({
  messages,
  channel,
  loaded,
  selfId,
  onReply,
  jumpToMessageId,
  jumpKey,
  jumpLive,
  unreadBoundary,
  tailGapped,
  toPresentRef,
  onLeaveGap,
  onScrolledUpChange,
  jumpToNewestRef,
}: {
  messages: Message[] | undefined;
  channel: Channel;
  loaded: boolean;
  selfId: string | undefined;
  /** Per-message Reply action — picked up by MessageView and used to
      put the chosen message in the Composer's reply context. */
  onReply: (m: Message) => void;
  /** When set, scroll the matching message's group into view (the
      parent handles the flash highlight via the DOM). */
  jumpToMessageId?: string;
  /** This jump's navigation (the id plus the location key): a new one for
      the same message scrolls again. */
  jumpKey?: string;
  /** False once the jump was superseded (MessageView's jumpLive): its target
      turning up later is never jumped to. */
  jumpLive?: (key: string) => boolean;
  /** Frozen last-read message id captured when the channel was opened
      (null when it had no unreads). Drives the red "New messages"
      divider, and guild channels land their initial scroll ON the
      divider instead of the bottom (iOS parity). */
  unreadBoundary: string | null;
  /** The rows are a window that stops short of the newest message (a reply
      jump's, State.tailGapped): rows that go in at its end are its gap
      filling in, or a live row landing past the gap — not the newest
      message for a reader at the bottom to follow down. */
  tailGapped: boolean;
  /** The reader asked for the newest message (MessageView's): set here by
      their own send and the jump to newest; cleared by their own scrolling,
      a jump, or anything else that takes them up the list. While it holds,
      the list follows everything that goes in — a gapped window's gap
      filling in included — on the way to the present. */
  toPresentRef: { current: boolean };
  /** Leave a gapped window for the present (MessageView's
      leaveGappedWindow; nothing when the window isn't gapped): the jump to
      newest's newest isn't the window's end. */
  onLeaveGap?: () => void;
  /** Publishes "the user is scrolled away from the newest message" to the
      parent, which owns the jump-to-newest chevron (it's anchored to the
      composer, our sibling — see MessageView). Fed by the same
      PIN_THRESHOLD_PX measurement that gates auto-follow, so the chevron
      and the "New messages" pill share one definition of "the bottom".
      Called only on transitions, never once per scroll event. */
  onScrolledUpChange?: (scrolledUp: boolean) => void;
  /** Filled with scrollToBottom() so the composer-anchored chevron can
      drive us. A ref rather than a callback prop: handing the parent a
      fresh function identity each render would re-render the whole view. */
  jumpToNewestRef?: { current: (() => void) | null };
}) {
  // Convenience alias — the rest of this function still references
  // `channelId` so we keep that local. Threading the full Channel down
  // gives us guildId for the per-row ProfileCard popover.
  const channelId = channel.id;
  const ref = useRef<HTMLDivElement | null>(null);
  // virtua handle — all programmatic scrolling goes through this.
  const vref = useRef<VirtualizerHandle>(null);
  /** Within PIN_THRESHOLD_PX of the bottom, as of the last measurement.
      Display only (the chevron and the pill); following is stuckRef's. */
  const wasPinnedRef = useRef(true);
  /** The reader is at the bottom and hasn't scrolled away themselves: the
      ONLY thing that lets the list follow the newest message (appends, the
      newest row growing, the viewport shrinking). Set at a landing, by their
      own send, and whenever the list is within STICK_SLOP_PX of the end;
      cleared the moment they scroll away (wheel, touch, keys, scrollbar) or
      a jump takes them up. Nothing pulls a reader who is reading back — a
      notch up included — and a follow is our own scrollTop write, not
      virtua's scrollToIndex, whose re-snap loop ignores the reader (it keeps
      re-pinning on every row measured until 150ms pass without one). */
  const stuckRef = useRef(true);
  /** When the reader last worked the list's scrolling themselves (wheel,
      touch, keys, the scrollbar). A scroll away from the end within a
      moment of it is theirs; any other is ours or virtua's (a landing, a
      measured row) and leaves stuckRef alone. -Infinity until then, never
      0: performance.now() starts at the page load, so on a fresh load the
      open's own landing, a few hundred ms in, counted as theirs and left
      the list unstuck, short of the end. */
  const userScrollAtRef = useRef(-Infinity);
  /** The reader holds the scroll: a finger on the list, or the scrollbar
      grabbed. Their scroll for as long as it lasts, and no follow under it. */
  const holdingRef = useRef(false);
  /** A follow was skipped under the hold: letting go catches it up (if the
      reader is still stuck). Only then — a quick flick up from the bottom
      that hasn't yet left the slop when the finger lifts must not be stopped
      by a scrollTop write. */
  const followOwedRef = useRef(false);
  /** scrollTop at the last scroll event: a scroll that moves the list UP,
      off the end, is a reason to unstick whoever made it (handleScroll).
      -Infinity until the first: nothing before it counts as a move. */
  const lastScrollTopRef = useRef(-Infinity);
  /** The rows were a gapped window at the last commit (tailGapped). */
  const wasGappedRef = useRef(tailGapped);
  /** The next commit is our own trim of the oldest rows (maybeTrim): virtua
      takes it as a shift, dropping their sizes from the start and keeping
      the distance from the end, as it does a prepend. */
  const trimShiftRef = useRef(false);
  /** Last value handed to onScrolledUpChange. Pin state is recomputed on
      every scroll event and every commit; only the transitions matter to
      the parent, so de-dupe here rather than leaning on React's
      same-value bail-out (which still costs a render pass). */
  const reportedScrolledUpRef = useRef(false);
  const prevChannelRef = useRef(channelId);
  /** Force the first post-switch snap to bottom even if we momentarily
      look scrolled-up (cached-empty channel that fills in late). */
  const forceSnapToBottomRef = useRef(true);
  /** Set when the initial scroll landed ON the unread divider instead of
      the bottom (guild channel with unreads). Read by the reveal chase so
      it doesn't yank the view back to the bottom afterwards. */
  const unreadLandedRef = useRef(false);
  /** Newest message id seen last render — detects appends. */
  const prevLastIdRef = useRef<string | null>(null);
  /** The unsent (`local-`) rows at the last commit: a send of the reader's
      own is one that is new (see isOwnSend). */
  const prevUnsentIdsRef = useRef<Set<string>>(new Set());
  /** Row count seen last render — tells a send confirming in place (the
      server's copy swapped for our placeholder) from rows added. */
  const prevCountRef = useRef(0);
  /** Oldest message id seen last render — detects prepends. */
  const oldestIdRef = useRef<string | null>(null);
  /** One-shot guard so a single trip into the scrollback band fires at
      most one load-older. Re-armed when the user leaves the band. */
  const triggerArmedRef = useRef(true);
  /** A window swapped in around an older message (a reply jump's) left the
      trigger unarmed for its landing: the reader's first scroll of their own
      arms it (noteUserScroll). The landing usually sits inside the band, and
      scrolling up from there never leaves it to re-arm. */
  const armOnUserScrollRef = useRef(false);
  /** When a landing at the bottom last went through virtua's scrollToIndex,
      and the index it went to (see retargetLanding). */
  const landingAtRef = useRef(-Infinity);
  const landingIndexRef = useRef(-1);
  /** When the rows last changed size (the ResizeObserver), and when our last
      landing scrollToIndex was made: virtua's re-snap loop lives until 150ms
      pass without either (a row measured at a new size, or a new call). */
  const resizedAtRef = useRef(-Infinity);
  const resnapCalledAtRef = useRef(-Infinity);
  /** When the jump effect last sent the list to a message (scrollToIndex):
      its landing is under way while virtua's re-snap loop may still run
      (jumpLanding). */
  const jumpLandingAtRef = useRef(-Infinity);
  /** Drives the jump-to-bottom pill. */
  const [unreadBelow, setUnreadBelow] = useState(false);
  /** Hide the message list until the first post-switch snap-to-bottom
      lands, so a freshly-opened channel appears ALREADY at the newest
      message instead of rendering at the top and visibly jumping down.
      virtua has no initial-scroll-index, so we mount, snap, then reveal
      within a frame or two (imperceptible). Starts true: the first mount
      isn't a "switch" (the forceSnapToBottom append path snaps pre-paint
      there), so only an actual channel switch hides + re-reveals. */
  const [bottomReady, setBottomReady] = useState(true);
  /** When true, virtua keeps the viewport anchored to the END as items
      are prepended (older-message load) so the view doesn't lurch.
      Turned on just before a load-older fires; reset when loading ends. */
  const [shiftPrepend, setShiftPrepend] = useState(false);

  // Granular subscriptions (was `useAppState()`): the scroller re-renders
  // only when THIS channel's older-loading flags flip — selected as
  // per-channel booleans so other channels' pagination is invisible here.
  const loadOlderMessages = useAppStateSelector((v) => v.loadOlderMessages);
  const loadingOlder = useAppStateSelector((v) => v.state.loadingOlder.has(channelId));
  const exhausted = useAppStateSelector((v) => v.state.olderExhausted.has(channelId));

  // Memoized grouping (see groupMessages). Stable while `messages`
  // identity is stable, so gateway ticks / typing updates don't re-run it.
  const messageGroups = useMemo<Message[][]>(
    () => (messages ? groupMessages(messages) : []),
    [messages],
  );
  const isDM1to1 = channel.type === 'dm';
  // Whether the channel is any kind of DM (1:1 or group). DMs land the
  // initial scroll at the bottom even with unreads — only guild channels
  // land on the "New messages" divider (iOS parity).
  const isDMKind = channel.type === 'dm' || channel.type === 'group_dm';

  // DM read-receipt anchor. Exactly ONE receipt renders in a 1:1 DM —
  // under the newest own CONFIRMED message — showing "Read h:mm" /
  // "Delivered" / "Sent". The moment a newer message is sent, any older
  // "Read" status disappears with it (iOS parity: MessageViews.swift dmReceipt
  // anchors only on `latest`). A previous version also anchored a second
  // "Read" on the last-read own message, which showed two receipts at once.
  // Not a send still in flight (it isn't sent yet; the row's fade says so)
  // and not a failed one: that read "Sent" right above "Failed to send", and
  // took the receipt off the last message that WAS sent. iOS
  // (canAnchorReceipt) and Android anchor on confirmed messages only too.
  const dmReceiptAnchor = useMemo(() => {
    if (!isDM1to1 || !selfId || !messages) return null;
    let latest: string | null = null;
    for (const m of messages) {
      // Skip own non-message rows: system_* types AND the streak-expiry notice
      // (a 'default' row carrying a streak_warning marker) — neither should be
      // the read-receipt anchor.
      if (m.authorId !== selfId || m.type.startsWith('system_')) continue;
      if (m.pending || m.failed) continue;
      // Notice rows (MessageItem draws a legacy poke as a centred notice with
      // no receipt line; iOS isNoticeRow).
      if (m.metadata?.kind === 'streak_warning' || m.metadata?.kind === 'poke') continue;
      if (isDisappearingNotice(m) || isPetNotice(m)) continue;
      latest = m.id;
    }
    return latest;
  }, [messages, selfId, isDM1to1]);

  // The receipt's message ENDS the list, with the receipt as its last line
  // (it is a confirmed message, so no Retry footer or upload line follows).
  // Then the list drops its bottom padding under it, and the row its own
  // (MessageItem receiptEndsList), so "Sent" / "Delivered" / "Read" sits just
  // above the typing strip: 11.25px lower, 9.4px under a continuation row.
  // iOS parity (receiptDrop: the newest own message sits 9pt lower). As a
  // send confirms, its receipt line appears (~14.9px) as the paddings drop
  // (11.25px), so the row settles by ~3.6px. The jump chevron needs nothing
  // for it — it shows only 200px up (PIN_THRESHOLD_PX), long after the
  // receipt has gone.
  const receiptEndsList = useMemo(() => {
    const last = messages && messages.length > 0 ? messages[messages.length - 1]! : null;
    return !!last && last.id === dmReceiptAnchor;
  }, [messages, dmReceiptAnchor]);

  // Index of the first message group past the frozen unread boundary.
  // The red "New messages" divider renders above this group, and guild
  // channels land their initial scroll on it (iOS parity:
  // MessageViews.swift shouldShowUnreadDivider + the land-on-divider
  // open scroll). Group-granular: the divider sits between author
  // groups, not mid-group.
  const unreadGroupIndex = useMemo(() => {
    if (!unreadBoundary || !isNumericId(unreadBoundary)) return null;
    const boundary = BigInt(unreadBoundary);
    for (let gi = 0; gi < messageGroups.length; gi++) {
      const first = messageGroups[gi]![0]!;
      if (isNumericId(first.id) && BigInt(first.id) > boundary) return gi;
    }
    return null;
  }, [messageGroups, unreadBoundary]);

  // Virtual item layout: index 0 is the top-of-stream indicator; message
  // groups occupy 1..N, so the last item index === messageGroups.length.
  const lastIndex = messageGroups.length;
  /** lastIndex as of the latest render, for timers that outlive theirs. */
  const lastIndexRef = useRef(lastIndex);
  lastIndexRef.current = lastIndex;

  /** Publish the "scrolled away from the newest message" signal upward,
      de-duped to transitions. Separate from setPinned() because the
      channel-switch path needs to reset the signal WITHOUT rewriting the
      pin ref that the auto-follow logic depends on. */
  function reportScrolledUp(scrolledUp: boolean) {
    if (reportedScrolledUpRef.current === scrolledUp) return;
    reportedScrolledUpRef.current = scrolledUp;
    onScrolledUpChange?.(scrolledUp);
  }

  /** Single writer for the pin state: every place that measures the scroll
      distance goes through here, so the chevron's "you are scrolled up" and
      the auto-follow / "New messages" gate are by construction the same
      notion of at-the-bottom — one threshold, one measurement, one source. */
  function setPinned(pinned: boolean) {
    wasPinnedRef.current = pinned;
    reportScrolledUp(!pinned);
  }

  /** Put the list at its very end, now (before paint when called from a
      layout effect or a ResizeObserver callback). virtua renders whatever
      the new offset shows and measures it; the observer below re-sticks if
      that changes the height, for as long as stuckRef holds. */
  function stickToBottom() {
    const el = ref.current;
    if (!el) return;
    const end = el.scrollHeight - el.clientHeight;
    if (end - el.scrollTop > 0.5) el.scrollTop = end;
  }

  /** Follow the newest message if the reader is stuck at the bottom; under
      their hold, owe it to the release instead. */
  function followIfStuck() {
    if (!stuckRef.current) return;
    if (holdingRef.current) {
      followOwedRef.current = true;
      return;
    }
    stickToBottom();
  }

  /** The reader is working the scroll themselves: from here on a scroll
      away from the end is theirs (handleScroll unsticks), and the open's
      "land at the bottom on the first message" no longer applies — it would
      pull them back down from wherever they went (a cached chat re-opened
      keeps it armed until something arrives). */
  function noteUserScroll() {
    userScrollAtRef.current = performance.now();
    forceSnapToBottomRef.current = false;
    // Their own scrolling ends a "take me to the newest" of theirs...
    toPresentRef.current = false;
    // ...and arms the load of older history a window swap left unarmed.
    if (armOnUserScrollRef.current) {
      armOnUserScrollRef.current = false;
      triggerArmedRef.current = true;
    }
  }

  /**
   * Land at the conversation's very end through virtua, whose loop holds it
   * there while the rows measure — past the last row's end (PAST_END_PX), so
   * the browser clamps every snap to the real end. virtua's own "end" is the
   * last row's end by its size table: estimates for rows not measured yet,
   * the scroller's bottom padding left out. A landing there stopped short by
   * tens of pixels, and a snap there from the very end took the list UP,
   * which handleScroll reads as the reader leaving it: nothing followed after
   * (seen on the present replacing a gapped window: 35px up, unstuck).
   */
  function landAtEndViaVirtua(index: number) {
    vref.current?.scrollToIndex(index, { align: 'end', offset: PAST_END_PX });
  }

  /** A landing at the bottom went through virtua's scrollToIndex(index). */
  function noteLanding(index: number) {
    landingAtRef.current = performance.now();
    resnapCalledAtRef.current = landingAtRef.current;
    landingIndexRef.current = index;
  }

  /** virtua re-scrolls to a scrollToIndex's index each time a row is
      measured, until 150ms pass without one. After a landing at the bottom
      (the open's, the present's), rows added meanwhile put that index above
      the end, and the loop took a reader stuck at the bottom back up a
      group — which handleScroll takes for a move away (a photo in the new
      group loading was enough). The jump to newest's smooth scroll, still on
      its way, would end there too. A new scrollToIndex cancels the last
      one's, so a follow in that time retargets it at the new last group.
      Only while that loop may still be running (a row resized, or the
      landing made, within its 150ms): one that has ended is left ended, as a new loop would pull a
      reader who starts scrolling up back down for as long as rows go on
      measuring. Never a landing elsewhere (a jump, the unread divider):
      those own the place. */
  function retargetLanding() {
    if (holdingRef.current || landingIndexRef.current === lastIndex) return;
    const now = performance.now();
    if (now - landingAtRef.current >= LANDING_LOOP_MS) return;
    if (now - Math.max(resizedAtRef.current, resnapCalledAtRef.current) > VIRTUA_RESNAP_IDLE_MS) return;
    landingIndexRef.current = lastIndex;
    resnapCalledAtRef.current = now;
    landAtEndViaVirtua(lastIndex);
  }

  /** After a landing that unsticks (a jump, the unread divider): one that
      could not move the list — its row already in view at the bottom, or
      rows too few to scroll — fires no scroll event, so nothing said the
      reader was still at the end, and the next message stayed below the
      fold behind the pill. Once the landing has had time to settle. */
  function restickIfAtEnd() {
    const check = (tries: number) =>
      window.setTimeout(() => {
        const el = ref.current;
        if (!el || stuckRef.current || holdingRef.current) return;
        // A jump's landing still settling: where the list ends up is still
        // to come (see jumpLanding).
        if (jumpLanding() && tries < 8) {
          check(tries + 1);
          return;
        }
        if (performance.now() - userScrollAtRef.current < 700) {
          // Input of the reader's a moment ago — often the very tap on the
          // quote that started the jump: decided once they have been still a
          // moment, when a scroll of theirs away from the end shows.
          if (tries < 8) check(tries + 1);
          return;
        }
        if (el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_SLOP_PX) stuckRef.current = true;
      }, 300);
    check(0);
  }

  /** A jump's landing is under way: virtua re-snaps to its row as rows
      measure, until they stop (VIRTUA_RESNAP_IDLE_MS), for at most
      LANDING_LOOP_MS. Meanwhile the list can pass by, or start at, the end —
      a chat's first window not yet measured is barely taller than the list,
      and a window swapped in under a reader at the bottom of a longer one
      clamps their place to its end. Read as the reader stuck there, the next
      row to measure had the follow carry them to the bottom, off the message
      they jumped to ("I see it for a second, then it vanishes"). The landing
      over, restickIfAtEnd decides. */
  function jumpLanding(): boolean {
    const now = performance.now();
    const at = jumpLandingAtRef.current;
    if (now - at >= LANDING_LOOP_MS) return false;
    // The reader's own scrolling since the jump ends it: where the list is
    // now is theirs (the tap or click that started the jump came before it).
    if (userScrollAtRef.current >= at) return false;
    return now - Math.max(at, resizedAtRef.current) <= VIRTUA_RESNAP_IDLE_MS;
  }

  const trimChannelMessages = useAppStateSelector((v) => v.trimChannelMessages);
  /** Stuck at the bottom with more rows than TRIM_AT_BOTTOM_PAST: back to
      the store's cap, from the oldest end. Not under the reader's hold, nor
      while an older page loads (the store refuses that too). */
  function maybeTrim() {
    if (!stuckRef.current || holdingRef.current || loadingOlder) return;
    if (!messages || messages.length <= TRIM_AT_BOTTOM_PAST) return;
    trimShiftRef.current = true;
    trimChannelMessages(channelId, MESSAGES_CAP);
    // Should the store have nothing to drop after all, the shift must not
    // carry over to the next change, an append (virtua would put the new
    // row's size at the start).
    requestAnimationFrame(() => {
      trimShiftRef.current = false;
    });
  }

  /** The finger lifted / the scrollbar let go: their scroll's momentum is
      still theirs (noteUserScroll), and a follow owed under the hold runs. */
  function releaseHold() {
    if (!holdingRef.current) return;
    holdingRef.current = false;
    noteUserScroll();
    if (followOwedRef.current) {
      followOwedRef.current = false;
      if (stuckRef.current) stickToBottom();
    }
  }

  // Re-measure the chevron's pin state after each commit. Reading scroll
  // metrics off our own container is valid with virtua (it sizes the inner
  // element to the full virtual height).
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    setPinned(distance < PIN_THRESHOLD_PX);
  });

  // Keep a stuck reader at the end as the list changes size under them: a
  // new row measured, the newest row growing (a reaction, its receipt, an
  // embed, a photo decoding), the viewport shrinking (the composer gaining a
  // line, a bar above it, a phone keyboard). Observes the scroll container
  // and virtua's inner element, re-attached whenever the container element
  // itself changes (skeleton → list). The callback runs after layout and
  // before paint, so the reader never sees the list off the end. Not under
  // the reader's hold (followIfStuck: letting go catches up).
  const scrollerKind = !loaded || !messages ? 'skeleton' : messages.length === 0 ? 'empty' : 'list';
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || scrollerKind !== 'list' || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      resizedAtRef.current = performance.now();
      followIfStuck();
    });
    ro.observe(el);
    const inner = el.firstElementChild;
    if (inner) ro.observe(inner);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollerKind]);

  // Something else is taking the list to a row (Pins, Search: see
  // lib/messageListScroll): the reader is leaving the end, as for a jump.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || scrollerKind !== 'list') return;
    const onLeaving = () => {
      forceSnapToBottomRef.current = false;
      stuckRef.current = false;
      toPresentRef.current = false;
      restickIfAtEnd();
    };
    el.addEventListener(LEAVING_END_EVENT, onLeaving);
    return () => el.removeEventListener(LEAVING_END_EVENT, onLeaving);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollerKind]);

  // The keyboard scrolls the list too (PageUp, the arrows, Home, Space) once
  // it has the page's focus — the keydown then lands on the body, not on us —
  // and a grabbed scrollbar can be let go of anywhere. Typing in a field
  // scrolls nothing here.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!SCROLL_KEYS.has(e.key)) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      noteUserScroll();
    };
    // A grabbed scrollbar's mouse only. A finger's hold ends with the touch
    // (onTouchEnd): the browser cancels a touch's pointer as soon as it
    // starts to pan, which ended the hold at the start of every drag.
    const onPointerEnd = (e: PointerEvent) => {
      if (e.pointerType === 'mouse') releaseHold();
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('pointerup', onPointerEnd, true);
    window.addEventListener('pointercancel', onPointerEnd, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerup', onPointerEnd, true);
      window.removeEventListener('pointercancel', onPointerEnd, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep shift on only while a load-older is in flight; reset once the
  // prepend (or a no-op/exhausted load) has settled. Runs after the
  // prepend commit, by which point virtua has already anchored.
  useEffect(() => {
    if (!loadingOlder) setShiftPrepend(false);
  }, [loadingOlder]);

  // Channel switch + prepend/append handling. Landings go through virtua's
  // scrollToIndex; following a reader stuck at the bottom is our own
  // scrollTop write (stickToBottom); prepend stability is handled by the
  // `shiftPrepend` prop above.
  useLayoutEffect(() => {
    // Channel switch: reset bookkeeping and snap to the newest message.
    if (channelId !== prevChannelRef.current) {
      prevChannelRef.current = channelId;
      oldestIdRef.current = messages?.[0]?.id ?? null;
      prevLastIdRef.current = messages?.[messages.length - 1]?.id ?? null;
      prevCountRef.current = messages?.length ?? 0;
      prevUnsentIdsRef.current = unsentIds(messages);
      triggerArmedRef.current = true;
      forceSnapToBottomRef.current = true;
      unreadLandedRef.current = false;
      // Landing at the bottom: stuck there (the divider landing below
      // unsticks). Nothing the reader did in the last chat carries over.
      stuckRef.current = true;
      toPresentRef.current = false;
      armOnUserScrollRef.current = false;
      userScrollAtRef.current = -Infinity;
      lastScrollTopRef.current = -Infinity;
      jumpLandingAtRef.current = -Infinity;
      wasGappedRef.current = tailGapped;
      setShiftPrepend(false);
      setUnreadBelow(false);
      // Hide the chevron across the switch. virtua applies scrollToIndex
      // asynchronously, so the pin measurement taken right after this
      // commit can still read the OUTGOING channel's scroll position and
      // flash the chevron for a frame. The snap itself fires a scroll
      // event, and handleScroll re-raises the signal immediately if we
      // deliberately landed on the unread divider instead of the bottom.
      reportScrolledUp(false);
      // Guild channel with unread history (cached case): land the initial
      // scroll ON the "New messages" divider instead of the bottom (iOS
      // parity — MessageViews.swift lands guild channels on the divider;
      // DMs keep the iMessage-style land-at-bottom). `+1` skips the
      // top-of-stream indicator at item 0. No hide-gate here: we're
      // intentionally NOT at the bottom, so reveal immediately.
      if (!isDMKind && unreadGroupIndex !== null && messageGroups.length > 0) {
        unreadLandedRef.current = true;
        forceSnapToBottomRef.current = false;
        stuckRef.current = false;
        vref.current?.scrollToIndex(unreadGroupIndex + 1, { align: 'start' });
        restickIfAtEnd();
        setBottomReady(true);
        return;
      }
      // Hide the list until the first snap lands, so a cached channel
      // opens ALREADY at the newest message rather than painting at the
      // top and visibly jumping down. (When messages load AFTER the
      // switch, the forceSnapToBottom append path below snaps pre-paint,
      // so that case never shows a jump and doesn't need the gate.)
      if (messageGroups.length > 0) setBottomReady(false);
      // Synchronous pre-paint snap for the cached-messages case: virtua
      // positions at its best estimate for the last index before the
      // browser paints, so the very first (hidden) frame is at bottom.
      landAtEndViaVirtua(messageGroups.length);
      noteLanding(messageGroups.length);
      // Then a short chase: images/embeds grow rows after the first
      // commit and virtua keeps adjusting as it measures. We REVEAL only
      // once the list is confirmed pinned at the bottom (checked on the
      // frame AFTER each snap, since virtua applies scrollToIndex
      // asynchronously) — revealing before then would flash the top and
      // look like a scroll-down. A final unconditional reveal guarantees
      // the list can never get stuck hidden (e.g. a measurement quirk).
      const revealIfPinned = () => {
        requestAnimationFrame(() => {
          if (prevChannelRef.current !== channelId) { setBottomReady(true); return; }
          const el = ref.current;
          if (!el) { setBottomReady(true); return; }
          const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
          if (distance < PIN_THRESHOLD_PX) setBottomReady(true);
        });
      };
      const chase = (delays: number[]) => {
        if (delays.length === 0) { setBottomReady(true); return; }
        const [d, ...rest] = delays;
        setTimeout(() => {
          if (prevChannelRef.current !== channelId) { setBottomReady(true); return; }
          // The first append landed on the unread divider (uncached guild
          // channel with unreads) — don't yank the view back to the bottom.
          if (unreadLandedRef.current) { setBottomReady(true); return; }
          const el = ref.current;
          if (!el) { setBottomReady(true); return; }
          const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
          // Not once the reader has scrolled away (stuckRef): the chase is
          // for rows sizing after the landing, not for pulling them back.
          // The last group as of now (lastIndexRef), not as of the switch:
          // a group that arrived since would be scrolled back above.
          if (stuckRef.current && (forceSnapToBottomRef.current || distance < 400)) {
            landAtEndViaVirtua(lastIndexRef.current);
            noteLanding(lastIndexRef.current);
          }
          revealIfPinned();
          chase(rest);
        }, d);
      };
      chase([0, 50, 150, 400]);
      return;
    }

    // Our own trim (maybeTrim) has gone in: virtua took it as a shift.
    trimShiftRef.current = false;
    // The window was gapped going into this commit (see the follow below).
    const wasGapped = wasGappedRef.current;
    wasGappedRef.current = tailGapped;

    const prevLast = prevLastIdRef.current;
    const prevCount = prevCountRef.current;
    // Prepend detection — oldest id changed to an older snowflake: older
    // rows above the ones held, or a window around an older message in
    // their place (lib/messageListScroll rowsChange). local-* optimistic ids
    // aren't numeric; treat those as "not older".
    const change = rowsChange(oldestIdRef.current, prevLast, messages ?? []);
    const isPrepend = change === 'prepend' || change === 'older-window';
    if (isPrepend) {
      // Nothing loads from the top band right away: under an older page
      // virtua keeps the place via shift, and the trigger re-arms once the
      // reader leaves the band; under a window swapped in, its landing (a
      // jump's) must load nothing.
      triggerArmedRef.current = false;
      // That landing usually sits inside the band, from where scrolling up
      // never leaves it to re-arm: older history never loaded, and the
      // window's top looked like the start of the conversation. The reader's
      // own first scroll — wheel, touch, keys, the scrollbar — arms it. So
      // for a window that comes in around rows already held, which reads as
      // a prepend: a chat's first window around the live rows it gathered
      // before it was opened (a mention's), too short to leave the band
      // from. Only the older-page loader's own prepend (shiftPrepend) re-arms
      // as the reader leaves the band.
      if (change === 'older-window' || (change === 'prepend' && !shiftPrepend)) {
        armOnUserScrollRef.current = true;
      }
    }
    oldestIdRef.current = messages?.[0]?.id ?? null;

    // Append detection — newest id changed (and it isn't a prepend).
    const newLast = messages?.[messages.length - 1]?.id ?? null;
    const isAppend = !!newLast && newLast !== prevLast && !isPrepend;
    // Our own placeholder confirming: the server's copy takes its place, so
    // the newest id changes with no new row. Not a send — the send took the
    // reader down when its placeholder went in, and they may have scrolled
    // up since (a photo's upload takes seconds): as 'own' the confirmation
    // pulled them back down. iOS counts an append only when rows are added.
    // (Rows added in the same commit make it an append as usual.)
    const confirmed =
      isAppend &&
      !!prevLast &&
      !isNumericId(prevLast) &&
      !!messages &&
      messages.length <= prevCount &&
      !messages.some((m) => m.id === prevLast);
    // A pet notice counts as its actor's: the daily check's 'asleep' /
    // 'ran_away' name user A as author but were caused by no one, and alone
    // they never raise the pill (see appendScrollKind).
    const appendKind =
      isAppend && !confirmed && messages ? appendScrollKind(messages, prevLast, selfId) : null;
    // A send to watch land is one from THIS client: its optimistic `local-`
    // row going in (every composer send has one, sendMessageOptimistic). A
    // row of the reader's that arrives already sent — from their phone, a
    // scheduled message going out, a forward — is no send of theirs here.
    // Nor is the page that fills a reply jump's gap (tailGapped), whose
    // newest row is often the very reply whose quote they clicked: as 'own'
    // it snapped the list down off the original, which "vanished".
    // And only one going in now (isOwnSendGoingIn): a bubble already there
    // that became the last row is none.
    const isOwnSend = isOwnSendGoingIn(appendKind, newLast, prevUnsentIdsRef.current);
    prevLastIdRef.current = newLast;
    prevCountRef.current = messages?.length ?? 0;
    prevUnsentIdsRef.current = unsentIds(messages);

    // First append after a switch: land at bottom regardless of stale pin.
    // (Unarmed by the reader's own scrolling, noteUserScroll.)
    if (forceSnapToBottomRef.current && isAppend) {
      // Guild channel whose messages arrived AFTER the switch: land on the
      // unread divider rather than the bottom (see the switch branch above).
      if (!isDMKind && unreadGroupIndex !== null) {
        unreadLandedRef.current = true;
        forceSnapToBottomRef.current = false;
        stuckRef.current = false;
        toPresentRef.current = false;
        vref.current?.scrollToIndex(unreadGroupIndex + 1, { align: 'start' });
        restickIfAtEnd();
        return;
      }
      landAtEndViaVirtua(lastIndex);
      noteLanding(lastIndex);
      forceSnapToBottomRef.current = false;
      stuckRef.current = true;
      setUnreadBelow(false);
      return;
    }
    // Own send: always to the bottom to watch it land, and stuck there —
    // on to the present, should this be a gapped window (MessageView leaves
    // it for the present; toPresentRef has the list follow everything in).
    if (isOwnSend) {
      stuckRef.current = true;
      toPresentRef.current = true;
      stickToBottom();
      retargetLanding();
      setUnreadBelow(false);
      return;
    }
    // Never on a prepend (virtua's shift keeps the reader's place).
    if (isPrepend) return;
    // The present took a gapped window's place (the reader's send or the
    // jump to newest left it — MessageView's leaveGappedWindow — or a load
    // fell back to the newest page): the reader's place went with the rows,
    // so the list lands at the bottom. iOS parity (AppStore
    // presentWindowToken, landAtPresent). A jump's own window is gapped, and
    // brings its own anchor — as does a jump to one of these rows still to
    // be made (the jump effect below runs after this one).
    const jumpTo = jumpToMessageId ? (jumpKey ?? jumpToMessageId) : null;
    const jumpPending =
      !!jumpTo &&
      jumpedForRef.current !== jumpTo &&
      (jumpLive?.(jumpTo) ?? true) &&
      !!messages?.some((m) => m.id === jumpToMessageId);
    if (wasGapped && !tailGapped && change === 'replaced' && !jumpPending) {
      stuckRef.current = true;
      if (holdingRef.current) {
        followOwedRef.current = true;
      } else {
        stickToBottom();
        // Through virtua as well, as the open's landing is: a new
        // scrollToIndex drops the jump to newest's smooth scroll should it
        // still be on its way to the old window's last group (now a row
        // somewhere up this one), and holds the end while the rows measure.
        landAtEndViaVirtua(lastIndex);
        noteLanding(lastIndex);
      }
      setUnreadBelow(false);
      return;
    }
    // The reader asked for the newest (their own send, the jump to newest)
    // and hasn't scrolled since: stuck to it, whatever goes in.
    if (toPresentRef.current) stuckRef.current = true;
    // A gapped window (a reply jump's) that grew: its gap filling in — a
    // page of the rows between it and the present, which the poll asks for
    // once the reader is down at the window's bottom — or a live row landing
    // past the gap. Neither is the newest message, there for a reader at the
    // bottom to be carried down to: followed, every page threw them on past
    // the rows they hadn't read yet, page after page. They go in below the
    // reader, who reads on into them; no pill for history. (Rows added:
    // our own send confirming in place is no growth.) Unless the reader
    // asked for the newest: then the list goes on down with them, and their
    // own message stays in view at the end instead of being pushed below
    // the page.
    if (wasGapped && (messages?.length ?? 0) > prevCount && !toPresentRef.current) {
      stuckRef.current = false;
      return;
    }
    // Stuck at the bottom: follow — a new row, or the newest row changing
    // (the observer re-sticks once it has measured). Anyone else is left
    // exactly where they are, told about new rows by the pill.
    if (stuckRef.current) {
      followIfStuck();
      retargetLanding();
      setUnreadBelow(false);
      maybeTrim();
    } else if (isAppend && appendKind !== null && appendKind !== 'quiet') {
      setUnreadBelow(true);
    }
    // tailGapped: the gap closing with nothing to add (an empty last page)
    // must still reach wasGappedRef, or the next message was taken for gap.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channelId, messages, selfId, lastIndex, tailGapped]);

  // Jump-to-message: bring the target group into the mounted range so the
  // parent's flash-highlight (which queries the live DOM) can find it.
  const jumpedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!jumpToMessageId) {
      jumpedForRef.current = null;
      return;
    }
    const key = jumpKey ?? jumpToMessageId;
    if (jumpedForRef.current === key) return;
    // The reader asked for something else since (jumpLive): used up unfired.
    if (jumpLive && !jumpLive(key)) {
      jumpedForRef.current = key;
      return;
    }
    const gi = messageGroups.findIndex((g) => g.some((m) => m.id === jumpToMessageId));
    // Not before the list is there (the chat's skeleton, rows it gathered
    // live): used up then, the jump never fired once its window landed.
    if (gi < 0 || !vref.current) return;
    jumpedForRef.current = key;
    // The jump owns the position now. An open's "snap to the bottom on the
    // first append" still armed — a cached chat re-opened lands without one
    // — would otherwise take the next row that arrives, of anyone's, and
    // pull the reader off the message they jumped to; and so would a follow
    // from the bottom they jumped from, or one they asked for before it.
    forceSnapToBottomRef.current = false;
    stuckRef.current = false;
    toPresentRef.current = false;
    // A chat opened by a link: the landing loads nothing either, as under a
    // window swapped in (see the prepend detection).
    triggerArmedRef.current = false;
    armOnUserScrollRef.current = true;
    // +1 for the header item at index 0.
    vref.current?.scrollToIndex(gi + 1, { align: 'center' });
    jumpLandingAtRef.current = performance.now();
    // That replaced any landing's re-snap loop with its own, which no
    // follow may retarget (retargetLanding).
    landingAtRef.current = -Infinity;
    restickIfAtEnd();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpToMessageId, jumpKey, messageGroups]);

  /**
   * Scroll handler: pin tracking + scrollback trigger. Fires a single
   * load-older when the user enters the top band; re-arms on leaving it.
   */
  const SCROLLBACK_TRIGGER_PX = 200;
  function handleScroll() {
    const el = ref.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const pinned = distance < PIN_THRESHOLD_PX;
    setPinned(pinned);
    if (pinned && unreadBelow) setUnreadBelow(false);
    // Stuck again at the end, however they got there. Unstuck by their own
    // scroll away from it, or by any scroll that takes the list UP off the
    // end: no follow or landing of ours moves it up, and virtua holding its
    // place as rows above are measured keeps the distance from the end —
    // what does is something taking the reader up the list for them (a
    // find-in-page match, focus moving to a row above), or the momentum of
    // a drag of theirs long after their finger set it going.
    const top = el.scrollTop;
    const movedUp = top < lastScrollTopRef.current - 1;
    lastScrollTopRef.current = top;
    if (distance <= STICK_SLOP_PX) {
      if (!jumpLanding()) stuckRef.current = true;
    } else if (
      movedUp ||
      holdingRef.current ||
      // A scroll within a moment of the reader's own is theirs — unless they
      // have asked for the newest since (toPresentRef, which their scrolling
      // clears): the jump to newest's smooth scroll is ours.
      (!toPresentRef.current && performance.now() - userScrollAtRef.current < 700)
    ) {
      stuckRef.current = false;
      toPresentRef.current = false;
    }

    // Prefetch the next older page ~1.5 viewports BEFORE the top, so the page
    // is usually already in state when the user reaches the top (no visible
    // wait). Falls back to the 200px floor on tiny viewports.
    const triggerPx = Math.max(SCROLLBACK_TRIGGER_PX, el.clientHeight * 1.5);
    if (el.scrollTop > triggerPx) {
      triggerArmedRef.current = true;
      return;
    }
    if (!triggerArmedRef.current) return;
    if (loadingOlder || exhausted) return;
    triggerArmedRef.current = false;
    // Anchor to the end so the incoming prepend doesn't lurch the view.
    setShiftPrepend(true);
    void loadOlderMessages(channelId).then(
      (r) => {
        // Fetched for a window replaced meanwhile, the page went nowhere:
        // the next scroll up asks again, for the rows there now.
        if (r.dropped) triggerArmedRef.current = true;
      },
      () => {
        // Re-arm so a manual scroll-up can retry. shift resets via the
        // loadingOlder effect once the reducer clears the loading flag.
        triggerArmedRef.current = true;
      },
    );
  }

  /** Jump-to-bottom (pill, and the composer-anchored chevron). */
  function scrollToBottom() {
    // Asked for the newest: stuck to it from here, so what arrives during
    // the smooth scroll, or a landing a row short, still ends at the end.
    stuckRef.current = true;
    toPresentRef.current = true;
    // In a gapped window (a reply jump's) the newest isn't its end: the
    // present comes in for it (MessageView), and the list lands on it, as
    // iOS's jump button does. Each tap used to page one gap page in, under
    // a reader it then left behind.
    onLeaveGap?.();
    if (tailGapped) {
      // The landing is the present's own (the layout effect's "present took
      // a gapped window's place"). No smooth scroll toward this window's end
      // meanwhile: its target is a row the present replaces, and virtua
      // keeps the range it froze for that scroll, and holds back its own
      // position fixes, until the scroll ends — after the present had
      // landed. Seen once: the list at the very end, its rows drawn far up
      // the list, nothing in view until the reader scrolled.
      setUnreadBelow(false);
      return;
    }
    vref.current?.scrollToIndex(messageGroups.length, { align: 'end', smooth: true });
    // Its target is this last group: one arriving before the smooth scroll
    // ends would be left below it (retargetLanding).
    noteLanding(messageGroups.length);
    setUnreadBelow(false);
  }

  // Hand the parent an imperative handle to the jump. The chevron that
  // calls it is rendered next to the composer — our sibling — which has no
  // way to reach `vref`. No dep array: re-published on every commit so the
  // closed-over messageGroups.length is never a stale target, and cleared
  // on unmount so a torn-down scroller can't be driven.
  useEffect(() => {
    if (!jumpToNewestRef) return;
    jumpToNewestRef.current = scrollToBottom;
    return () => {
      jumpToNewestRef.current = null;
    };
  });

  if (!loaded || !messages) {
    // Skeleton rows during the initial fetch.
    return (
      <div ref={ref} className="flex-1 overflow-y-auto scrollbar-thin px-4 pb-2 pt-4">
        {SKELETON_ROW_WIDTHS.map((w, i) => (
          <div key={i} className="flex gap-3 py-1.5 animate-pulse">
            <div className="w-9 h-9 rounded-full bg-bg-3 shrink-0 mt-0.5" />
            <div className="flex-1 min-w-0 space-y-1.5">
              <div className="flex items-baseline gap-2">
                <div className="h-3 w-20 rounded bg-bg-3" />
                <div className="h-2.5 w-10 rounded bg-bg-3/70" />
              </div>
              <div className={`h-3 rounded bg-bg-3/80 ${w}`} />
            </div>
          </div>
        ))}
      </div>
    );
  }
  if (messages.length === 0) {
    return (
      <div ref={ref} className="flex-1 overflow-y-auto scrollbar-thin px-4 pt-8 pb-4 text-ink-3 text-sm flex items-end justify-center">
        <span className="text-center">No messages yet. Say something to break the ice.</span>
      </div>
    );
  }

  // Only for the commit that brings the older page, not for as long as it loads:
  // virtua took what went in at the end meanwhile (a message, a page of a jump
  // window's gap) for rows at the start, and carried the reader past as many.
  const olderGoIn = shiftPrepend && rowsChange(oldestIdRef.current, null, messages) === 'prepend';

  return (
    <div className="flex-1 min-h-0 relative">
      <div
        ref={ref}
        // The message list, for lookups of its own rows (Pins, Search, the
        // jump's flash: lib/messageListScroll findMessageListRow).
        data-message-list=""
        onScroll={handleScroll}
        // The reader working the scroll themselves (see stuckRef): a scroll
        // away from the end from here on is theirs, and nothing follows under
        // a finger or a grabbed scrollbar.
        onWheel={noteUserScroll}
        onTouchStart={(e) => {
          holdingRef.current = true;
          followOwedRef.current = false;
          noteUserScroll();
          // A touch ends on the element it began on, even once that row has
          // left the list under the finger (virtua unmounts a row dragged
          // past its range; a send's row remounts as it confirms) — and from
          // a detached element the touchend never reaches onTouchEnd below.
          // The hold then lasted until the next touch: nothing followed, and
          // no pill told of what arrived. So the element itself is listened
          // to as well (a second releaseHold does nothing).
          const target = e.target;
          const end = () => {
            target.removeEventListener('touchend', end);
            target.removeEventListener('touchcancel', end);
            releaseHold();
          };
          target.addEventListener('touchend', end);
          target.addEventListener('touchcancel', end);
        }}
        onTouchEnd={releaseHold}
        onTouchCancel={releaseHold}
        onPointerDown={(e) => {
          // The scroller's own box — its scrollbar — not a row inside it.
          if (e.pointerType === 'mouse' && e.target === e.currentTarget) {
            holdingRef.current = true;
            followOwedRef.current = false;
            noteUserScroll();
          }
        }}
        className={`absolute inset-0 overflow-y-auto scrollbar-thin px-4 ${
          receiptEndsList ? '' : 'pb-2'
        } ${bottomReady ? '' : 'opacity-0'}`}
      >
        <Virtualizer ref={vref} scrollRef={ref} shift={olderGoIn || trimShiftRef.current}>
          {[
            // Item 0: top-of-stream indicator (loading older / beginning).
            <div key="__top">
              {loadingOlder && (
                <div className="flex items-center justify-center gap-2 py-3 text-ink-3 text-xs">
                  <span className="w-3 h-3 rounded-full border-2 border-ink-3 border-t-transparent animate-spin" aria-hidden />
                  <span>Loading older messages…</span>
                </div>
              )}
              {!loadingOlder && exhausted && (
                <div className="px-2 py-3 text-ink-3 text-xs">
                  <span className="font-medium text-ink-2">Beginning of channel.</span>{' '}
                  This is where the conversation started.
                </div>
              )}
            </div>,
            // Items 1..N: one per author-grouped message block, with a
            // date divider when the calendar day rolls over.
            ...messageGroups.map((group, gi, allGroups) => {
              const firstMsg = group[0]!;
              const prevGroup = gi > 0 ? allGroups[gi - 1] : null;
              const prevLast = prevGroup ? prevGroup[prevGroup.length - 1]! : null;
              const showDivider =
                !prevLast || !sameLocalDay(firstMsg.createdAt, prevLast.createdAt);
              return (
                <div key={firstMsg.id} className={gi === 0 ? 'pt-4' : 'pt-3'}>
                  {showDivider && <DateDivider iso={firstMsg.createdAt} />}
                  {gi === unreadGroupIndex && <UnreadDivider />}
                  {group.map((m, i) => (
                    <ErrorBoundary
                      key={m.id}
                      fallback={(err) => (
                        <div className="px-4 py-2 text-xs text-red-300/80 italic">
                          Couldn't render this message: {err.message || 'unknown error'}
                        </div>
                      )}
                    >
                      <MessageItem
                        message={m}
                        continuation={i > 0}
                        selfId={selfId}
                        onReply={onReply}
                        channel={channel}
                        showDmReceipt={
                          isDM1to1 &&
                          m.authorId === selfId &&
                          !m.type.startsWith('system_') &&
                          !isDisappearingNotice(m) &&
                          !isPetNotice(m) &&
                          m.id === dmReceiptAnchor
                        }
                        receiptEndsList={receiptEndsList && m.id === dmReceiptAnchor}
                      />
                    </ErrorBoundary>
                  ))}
                </div>
              );
            }),
          ]}
        </Virtualizer>
      </div>
      {/* Jump-to-bottom pill. Shown when the user is scrolled up
          reading older messages AND new messages have arrived since
          they left the live region. One tap jumps them back to the
          bottom and clears the unread state. Position pinned to the
          bottom-center of the scrollable area; z-10 keeps it above
          the message rows but below modals. */}
      {unreadBelow && (
        <button
          type="button"
          onClick={scrollToBottom}
          // Same themed fill as the mention pills (accent→accent-2, bg-0
          // text): white on the light accents (cyan, orange) failed contrast.
          className="absolute bottom-3 left-1/2 -translate-x-1/2 flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-gradient-to-br from-accent to-accent-2 hover:brightness-110 text-bg-0 text-xs font-semibold shadow-lg z-10 transition-transform hover:scale-105"
          aria-label="Jump to newest messages"
        >
          <ArrowDown size={12} />
          <span>New messages</span>
        </button>
      )}
    </div>
  );
}

/**
 * "New messages" separator marking where the user last left off —
 * iOS parity (MessageViews.swift UnreadDividerView): an accent hairline
 * with a bold 10px accent label at its right end. Accent, not red: it
 * marks where you stopped reading, it isn't an error, so it follows the
 * theme (CSS channels, so a theme switch restyles it at once). Anchored
 * at the boundary frozen when the channel was opened, so it stays put
 * while the auto-ack advances the server-side read marker.
 */
function UnreadDivider() {
  return (
    <div
      className="flex items-center gap-2 py-[3px] select-none"
      role="separator"
      aria-label="New messages"
    >
      <div className="flex-1 h-px bg-accent" />
      <span className="text-[10px] font-bold text-accent shrink-0">New messages</span>
    </div>
  );
}

/**
 * Inline date separator between message groups when the calendar day
 * changes. The label is relative for recent days ("Today"/"Yesterday")
 * and a full date otherwise. Visually it's a centered label inside a
 * horizontal hairline rule — same idiom Discord and most chat apps use.
 */
function DateDivider({ iso }: { iso: string }) {
  return (
    <div className="flex items-center gap-3 my-2 select-none" role="separator" aria-label={formatDateDivider(iso)}>
      <div className="flex-1 h-px bg-line" />
      <span className="text-[0.65rem] uppercase tracking-wider font-semibold text-ink-3">
        {formatDateDivider(iso)}
      </span>
      <div className="flex-1 h-px bg-line" />
    </div>
  );
}

/** Two ISO timestamps fall on the same local-time calendar day. */
function sameLocalDay(a: string, b: string): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  );
}

// Pre-constructed Intl formatters for the date divider — see the
// matching comment in MessageItem.tsx for the rationale. Four shapes
// to cover the same-year/different-year × within-week/older matrix.
const DIVIDER_MD_FMT = new Intl.DateTimeFormat(undefined, {
  month: 'long',
  day: 'numeric',
});
const DIVIDER_WMD_FMT = new Intl.DateTimeFormat(undefined, {
  month: 'long',
  day: 'numeric',
  weekday: 'long',
});
const DIVIDER_MDY_FMT = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'long',
  day: 'numeric',
});
const DIVIDER_WMDY_FMT = new Intl.DateTimeFormat(undefined, {
  year: 'numeric',
  month: 'long',
  day: 'numeric',
  weekday: 'long',
});

function formatDateDivider(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  const dayMs = 24 * 60 * 60 * 1000;
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startThat = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const daysAgo = Math.round((startToday - startThat) / dayMs);
  if (daysAgo === 0) return 'Today';
  if (daysAgo === 1) return 'Yesterday';
  const includeWeekday = daysAgo < 7;
  if (sameYear) {
    return includeWeekday ? DIVIDER_WMD_FMT.format(d) : DIVIDER_MD_FMT.format(d);
  }
  return includeWeekday ? DIVIDER_WMDY_FMT.format(d) : DIVIDER_MDY_FMT.format(d);
}

// 1 minute: a message sent a minute or more after the previous one starts a
// NEW block with the avatar + timestamp, so exchanges don't clump together
// (user request; iOS + Android match).
const GROUP_WINDOW_MS = 60 * 1000;
// Re-show the author header (avatar + name) at least every N messages within an
// uninterrupted same-author run, so a long monologue doesn't lose its label and
// you can tell who's talking without scrolling up. Mirrors the iOS client's
// headerEveryNInRun. Implemented by capping each author block at N messages.
const MESSAGES_PER_HEADER_RUN = 6;

/** Per-row width classes for the loading skeleton — picked to look
    irregular (not all identical), so the placeholder doesn't read as a
    repeating pattern. Six rows is enough to fill a typical viewport. */
const SKELETON_ROW_WIDTHS = ['w-3/4', 'w-1/2', 'w-5/6', 'w-2/3', 'w-1/3', 'w-3/5'];

// ── Composer drafts (in-memory, per channel) ───────────────────────────────
//
// Switching channels mid-typing used to nuke whatever you'd written. This
// keeps a small per-channel cache so navigating away and back restores the
// draft. Module-scope module-state is fine here — drafts are user-local
// and we don't want them to outlive a page reload anyway (which the user
// would expect to clear in-progress work). For larger draft sets we could
// move to localStorage, but module memory is simpler and matches the
// implicit "drafts are ephemeral" contract.

const drafts = new Map<string, string>();

function readDraft(channelId: string): string {
  return drafts.get(channelId) ?? '';
}

function writeDraft(channelId: string, value: string): void {
  if (value.length === 0) drafts.delete(channelId);
  else drafts.set(channelId, value);
}

function clearDraft(channelId: string): void {
  drafts.delete(channelId);
}

// Memoize Date.parse — groupMessages re-runs over the WHOLE message array on
// every scrollback prepend (the memo key changes when a page is prepended), so
// without caching it re-parses every message's timestamp on each older page.
// Timestamps are immutable, so a string→epoch cache makes regroup-on-prepend
// an O(new-rows) parse instead of O(total). Bounded for a long session.
const parsedTimeCache = new Map<string, number>();
function tsMs(iso: string): number {
  let t = parsedTimeCache.get(iso);
  if (t === undefined) {
    t = Date.parse(iso);
    if (parsedTimeCache.size > 10000) parsedTimeCache.clear();
    parsedTimeCache.set(iso, t);
  }
  return t;
}

function groupMessages(msgs: Message[]): Message[][] {
  const out: Message[][] = [];
  for (const m of msgs) {
    const last = out[out.length - 1];
    const lastMsg = last?.[last.length - 1];
    // System messages (system_call, system_join, system_pin, etc.) and the
    // streak-warning notice never chain with anything. They render as
    // standalone notices — not as a "message from author X" — so chaining them
    // with surrounding messages would suppress the avatar/name on the adjacent
    // regular message even though it's effectively starting a new conversation.
    // Force a group break on either side. NOTE the streak warning is a 'default'
    // row carrying metadata.kind === 'streak_warning' (not a system_ type), so
    // it must be detected separately or it would chain (it's posted under a
    // participant's authorId) and swallow the next message's avatar.
    // The disappearing-timer notice is a 'system_disappearing' row, but its
    // metadata kind is checked too in case a row only carries the marker.
    // Same for the Zekk Pet notices ('system_pet').
    const isNotice = (x: Message) =>
      x.type.startsWith('system_') ||
      x.metadata?.kind === 'streak_warning' ||
      isDisappearingNotice(x) ||
      isPetNotice(x);
    const currentIsSystem = isNotice(m);
    const lastIsSystem = lastMsg ? isNotice(lastMsg) : false;
    if (
      lastMsg &&
      !currentIsSystem &&
      !lastIsSystem &&
      lastMsg.authorId === m.authorId &&
      lastMsg.authorId !== null &&
      // Cap the run so the header re-appears every N messages (iOS parity).
      last.length < MESSAGES_PER_HEADER_RUN &&
      tsMs(m.createdAt) - tsMs(lastMsg.createdAt) < GROUP_WINDOW_MS
    ) {
      last.push(m);
    } else {
      out.push([m]);
    }
  }
  return out;
}

// ── Composer ────────────────────────────────────────────────────────────────

/**
 * Maximum file count in one message. Mirrors the api's MAX_FILES_PER_MESSAGE
 * default; the server is the source of truth, but enforcing locally lets us
 * disable the picker before the user assembles a request that's going to
 * fail. If the operator has tuned the server limit, the client just enforces
 * a stricter cap — no harm.
 */
const MAX_FILES = 10;

function Composer({
  channel,
  placeholder,
  canMentionEveryone,
  replyTo,
  onCancelReply,
  onSend,
  onScheduleSend,
  onEmojiPickerOpenChange,
}: {
  channel: Channel;
  placeholder?: string;
  /** Offer @everyone / @here in the mention autocomplete (computed by the
      parent from the caller's channel permissions). */
  canMentionEveryone?: boolean;
  replyTo?: Message | null;
  onCancelReply?: () => void;
  /**
   * Submit handler. Called when the user hits Send OR picks a sticker.
   *   - 4th arg: optional poll attachment — when present, the message
   *     can have empty content (the poll is the body).
   *   - 5th arg: optional sticker id — when present, the message has
   *     just the sticker (no text/files/poll).
   *   - 6th arg: optional voice metadata — when present, the FIRST
   *     file is treated as a voice message. Server requires exactly
   *     one audio file in `files`, no text, and no other body shape.
   * Resolves false when the send never went out — refused before its
   * bubble appeared (no conversation key, encryption failed, too long for
   * an encrypted DM; a toast says why): the composer keeps the draft, the
   * files and the recording for another go. True once the bubble is in the
   * chat: the composer clears, and the upload carries on behind it.
   */
  onSend: (
    content: string,
    files: File[],
    poll?: PollDraft,
    stickerId?: string,
    voiceMessage?: { durationSeconds: number; waveform: string },
  ) => Promise<boolean>;
  /**
   * Schedule-send handler. Called from the schedule picker after
   * the user chooses a future timestamp. Receives (content, ISO).
   * Parent wires this to rest.scheduleMessage. Attachments are not
   * supported in v1 of scheduling, so this signature is text-only.
   */
  onScheduleSend?: (content: string, scheduledForIso: string) => Promise<void>;
  /** Told when the emoji picker opens and closes (false on unmount). The
      view hides the jump chevron meanwhile: the picker opens over the
      chevron's corner, and its z-30 is trapped in the input row's stacking
      context (backdrop-blur), under the chevron's z-20 — the chevron sat on
      its bottom-right emoji and took the click. */
  onEmojiPickerOpenChange?: (open: boolean) => void;
}) {
  // Initialise from any saved draft for this channel. We pass the
  // channel id as the lazy-init seed so React only reads the draft
  // store on first mount per channel — switching channels remounts
  // the Composer (the parent renders a different `channel`) so the
  // initial state is correctly seeded again.
  const [text, setText] = useState(() => readDraft(channel.id));
  const [files, setFiles] = useState<File[]>([]);
  const [pending, setPending] = useState(false);
  const [dragging, setDragging] = useState(false);
  // Emoji picker open state. The picker is anchored above its toggle
  // button (above-right of the composer) so it doesn't push composer
  // contents around. Closing happens via outside-click / Escape (the
  // EmojiPicker component handles those itself) or after a selection.
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);
  // The smiley that toggles it, so a click on it can close it (EmojiPicker's
  // anchorRef).
  const emojiButtonRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    onEmojiPickerOpenChange?.(emojiPickerOpen);
  }, [emojiPickerOpen, onEmojiPickerOpenChange]);
  useEffect(() => () => onEmojiPickerOpenChange?.(false), [onEmojiPickerOpenChange]);
  // Poll attachment state — null until the user opens the poll
  // composer modal and creates one. Once attached, the composer
  // shows a chip with the question + "Remove" button. Sending the
  // message clears it. Polls don't survive channel switches (we
  // don't persist them in the draft store like text), and since
  // text drafts already feel ephemeral by design, that matches
  // expectations.
  const [pollDraft, setPollDraft] = useState<PollDraft | null>(null);
  const [pollModalOpen, setPollModalOpen] = useState(false);
  /** Schedule-send picker open state. The button beside the poll
      icon opens this; the picker fires onScheduleSend on confirm. */
  const [schedulePickerOpen, setSchedulePickerOpen] = useState(false);
  /** Mobile composer-tools toggle. On small screens the icon cluster
      (poll / schedule / sticker / emoji / voice) collapses behind a
      single chevron to keep the composer uncluttered; tapping the
      chevron reveals them. On sm+ the cluster is always inline and
      this flag is ignored (CSS `sm:flex` overrides). */
  const [toolsOpen, setToolsOpen] = useState(false);
  const [stickerPickerOpen, setStickerPickerOpen] = useState(false);
  // Voice recorder. Owns its own state machine (idle/recording/ready)
  // and exposes a finalised File + waveform. The Composer's overlay
  // renders only when the recorder is active or has a result.
  const recorder = useVoiceRecorder();
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  // Touch devices get a small attach menu so "Take photo" can sit beside
  // "Upload a file" (mirrors the iOS attach menu); desktop has no camera, so
  // the paperclip uploads directly there. Pointer type is static per device.
  const isCoarsePointer = useMemo(
    () => typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches,
    [],
  );

  /**
   * Insert an emoji code at the textarea's current cursor position.
   * `code` is either a unicode glyph (👍) or a `:name:` token. We
   * append a trailing space so the next character the user types
   * doesn't accidentally extend a `:name:` token. Cursor lands after
   * the inserted text.
   */
  function insertAtCursor(code: string) {
    const ta = taRef.current;
    if (!ta) {
      // No textarea ref — fall back to appending. Shouldn't happen in
      // practice but covers the edge case where the picker fires
      // before mount completes.
      setText((prev) => `${prev}${code} `);
      return;
    }
    const start = ta.selectionStart ?? text.length;
    const end = ta.selectionEnd ?? text.length;
    const before = text.slice(0, start);
    const after = text.slice(end);
    const insertion = `${code} `;
    const next = `${before}${insertion}${after}`;
    setText(next);
    // Restore focus + place cursor after the inserted text on next
    // microtask so the new value has been applied.
    queueMicrotask(() => {
      const t = taRef.current;
      if (!t) return;
      t.focus();
      const pos = before.length + insertion.length;
      t.setSelectionRange(pos, pos);
    });
  }
  const ping = useTypingPing(channel.id);
  const toasts = useToasts();
  // @mention autocomplete — popover that fires when the user types
  // `@` after whitespace. Returns a popover element to render and
  // intercepts ArrowUp/ArrowDown/Enter/Tab/Esc when active. We feed
  // it the textarea ref + a setValue callback so it can apply
  // selections directly to our state without round-tripping through
  // a synthetic event.
  const mentionAC = useMentionAutocomplete({
    channel,
    textareaRef: taRef,
    setValue: setText,
    canMentionEveryone,
  });
  // `:name:` autocomplete — same shape as mentionAC. Both hooks expose
  // (onChange, onKeyDown, popover, active) so we forward textarea
  // events to both. Their detection regions don't overlap (`@…` vs
  // `:…`) so they can both be active at most one-at-a-time per
  // cursor position.
  const emojiAC = useEmojiAutocomplete({
    channel,
    textareaRef: taRef,
    setValue: setText,
  });

  // Persist the in-progress text to the per-channel draft store on
  // every change. Cleared on send (see `submit`). Files are NOT
  // persisted — they're File objects backed by the OS picker, and
  // re-reading them across navigations isn't reliable. The UX
  // tradeoff: text drafts survive channel switches; attachments
  // need to be re-attached. That matches Discord's behaviour.
  useEffect(() => {
    writeDraft(channel.id, text);
  }, [channel.id, text]);

  // When the channel id changes (parent re-rendered with a different
  // channel), pull the draft for the new channel into local state.
  // Without this the Composer's local `text` state would lag behind
  // the channel switch by one render. Comparing channelIdRef to the
  // current id avoids redundant setText calls on unrelated re-renders.
  const channelIdRef = useRef(channel.id);
  useEffect(() => {
    if (channelIdRef.current !== channel.id) {
      channelIdRef.current = channel.id;
      setText(readDraft(channel.id));
      setFiles([]);
    }
  }, [channel.id]);

  // Auto-focus the textarea when entering reply mode so the user can
  // start typing immediately. Only fires on TRANSITION from null → set,
  // not on every replyTo change (refocusing every keystroke would be
  // disruptive — the textarea is already focused while typing anyway).
  const lastReplyId = useRef<string | null>(null);
  useEffect(() => {
    if (replyTo && replyTo.id !== lastReplyId.current) {
      taRef.current?.focus();
    }
    lastReplyId.current = replyTo?.id ?? null;
  }, [replyTo]);

  // The picks as of the last add, kept in step synchronously: two adds can
  // land before a re-render (a drop, then a paste), and each one checks the
  // count and size caps against everything already taken.
  const filesRef = useRef<File[]>(files);
  filesRef.current = files;

  function addFiles(incoming: FileList | File[]) {
    // Count and size checks up front, as iOS does when files are picked
    // (PickedFileReader: 100 MB a file and a message on the default host,
    // whose Cloudflare Tunnel turns a bigger body away with a 413 only after
    // the whole upload ran). A self-hosted server answers for its own limits.
    const { accepted, notes } = screenNewAttachments(
      filesRef.current,
      Array.from(incoming),
      uploadLimitsForHost(window.location.hostname),
      MAX_FILES,
    );
    for (const note of notes) toasts.push(note, 'error');
    if (accepted.length > 0) {
      filesRef.current = [...filesRef.current, ...accepted];
      setFiles((prev) => [...prev, ...accepted]);
    }
    // Compress accepted images client-side, then swap each original in
    // state for its (smaller) compressed version by identity. Done off
    // the critical path so the previews appear instantly; the upload on
    // send uses whatever's in state at that point. Failures keep the
    // original file, so this can never block or break an attachment.
    if (accepted.length > 0) {
      void Promise.all(
        accepted.map(async (f) => ({ from: f, to: await compressImage(f) })),
      ).then((pairs) => {
        const changed = pairs.filter((p) => p.to !== p.from);
        if (changed.length === 0) return;
        setFiles((prev) =>
          prev.map((f) => changed.find((p) => p.from === f)?.to ?? f),
        );
      });
    }
    // After the OS file picker closes, focus is on the body (or the
    // hidden input). Restoring it to the textarea means Enter will
    // submit the attachment-only message — without this the user
    // had to click the textarea first to send a file with no text.
    // requestAnimationFrame defers past the React state flush so the
    // textarea is in the DOM by the time we focus it.
    requestAnimationFrame(() => taRef.current?.focus());
  }

  function removeFile(idx: number) {
    setFiles((prev) => prev.filter((_, i) => i !== idx));
    // Same rationale as addFiles — keep the textarea focused so a
    // user clearing files without sending can keep typing or hit
    // Enter on the remaining attachments.
    requestAnimationFrame(() => taRef.current?.focus());
  }

  async function submit() {
    const trimmed = text.trim();
    // A send is valid if the message has text, attachments, OR a poll.
    // Poll-only messages are a Discord pattern — the poll is the body.
    if ((!trimmed && files.length === 0 && !pollDraft) || pending) return;
    setPending(true);
    try {
      // Resolves once the bubble is in the chat (not when an upload lands),
      // so the composer is free again at once — or false when the send was
      // refused before it went out, which keeps the draft (a toast says why;
      // clearing used to lose the typed message too).
      const sent = await onSend(trimmed, files, pollDraft ?? undefined);
      if (!sent) return;
      setText('');
      setFiles([]);
      setPollDraft(null);
      clearDraft(channel.id);
    } catch (e) {
      toasts.push(e instanceof ApiError ? e.message : 'Send failed', 'error');
    } finally {
      setPending(false);
      taRef.current?.focus();
    }
  }

  // Auto-resize textarea as the user types (cap at ~6 lines).
  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 160) + 'px';
  }, [text]);

  // Drag-drop handlers. We track an active counter on the wrapper element
  // because dragenter/dragleave fire for child elements too; using
  // `dragging` as a boolean directly causes flicker as the user moves the
  // pointer over inner nodes. Counter approach: enter ++, leave --.
  const dragCounter = useRef(0);

  return (
    <div
      // Mobile composer sits ABOVE the iOS home-indicator zone
      // PLUS Siri's edge-swipe region. The arbitrary-value padding
      // resolves to `max(env(safe-area-inset-bottom) + 12px, 40px)`
      // — whichever is larger between (system safe area + 12px) and
      // a flat 40px floor. PWAs expose a non-zero env value
      // (~12-34px depending on device); a regular Safari tab
      // exposes 0 so the 40px floor still keeps the composer clear
      // of the home gesture area. `sm:pb-4` reverts on desktop
      // where there's no system bar to dodge.
      className="zk-composer px-4 pt-2 pb-[max(calc(env(safe-area-inset-bottom)+0.75rem),2.5rem)] sm:pb-4 border-t relative"
      style={{ borderTopColor: 'var(--zk-line-soft)' }}
      onDragEnter={(e) => {
        if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
        e.preventDefault();
        dragCounter.current++;
        setDragging(true);
      }}
      onDragOver={(e) => {
        if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
        e.preventDefault();
      }}
      onDragLeave={(e) => {
        if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
        e.preventDefault();
        dragCounter.current--;
        if (dragCounter.current <= 0) {
          dragCounter.current = 0;
          setDragging(false);
        }
      }}
      onDrop={(e) => {
        if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
        e.preventDefault();
        dragCounter.current = 0;
        setDragging(false);
        if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
          addFiles(e.dataTransfer.files);
        }
      }}
    >
      {dragging && (
        <div
          className="absolute inset-1 rounded-lg border-2 border-dashed border-accent bg-accent/10 z-10 flex items-center justify-center text-accent font-medium pointer-events-none"
          aria-hidden
        >
          Drop to attach files
        </div>
      )}

      {files.length > 0 && (
        <FilePreviewRow files={files} onRemove={removeFile} />
      )}

      {/* Reply chip — shown above the input when a reply is in progress.
          Truncated quote of the message content; X to cancel. The whole
          chip is also clickable on the icon side as a courtesy. Hitting
          Escape while focused on the textarea also clears the reply
          (handled in the textarea keydown). */}
      {replyTo && (
        <div className="flex items-center gap-2 px-3 py-1.5 mb-1 rounded-md bg-bg-3 border border-line text-xs">
          <CornerUpLeft size={12} className="text-accent shrink-0" />
          <span className="text-ink-3 shrink-0">Replying to</span>
          <span className="font-medium text-ink-1 shrink-0">
            {replyTo.author?.displayName ?? replyTo.author?.username ?? 'unknown'}
          </span>
          <span className="text-ink-2 truncate flex-1 min-w-0">
            {/* Same preview rules as the in-stream quote bar: never the raw
                E2EE wire string (cached plaintext or a lock label instead),
                plus typed sticker/voice/attachment/poll fallbacks. */}
            {replyPreviewText(replyTo)}
          </span>
          <button
            type="button"
            onClick={onCancelReply}
            className="w-5 h-5 flex items-center justify-center rounded text-ink-3 hover:text-ink-1 hover:bg-bg-2 shrink-0"
            aria-label="Cancel reply"
            title="Cancel reply (Esc)"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {/* Poll chip — shown above the input when a poll is staged. Click
          the body to re-open the modal and edit; X removes the poll
          attachment without sending. */}
      {pollDraft && (
        <div className="flex items-center gap-2 px-3 py-1.5 mb-1 rounded-md bg-accent/10 border border-accent/30 text-xs">
          <BarChart size={12} className="text-accent shrink-0" />
          <button
            type="button"
            onClick={() => setPollModalOpen(true)}
            className="flex-1 min-w-0 text-left"
          >
            <span className="text-ink-3 shrink-0">Poll: </span>
            <span className="font-medium text-ink-1 truncate">{pollDraft.question}</span>
            <span className="text-ink-3 ml-2">({pollDraft.options.length} options)</span>
          </button>
          <button
            type="button"
            onClick={() => setPollDraft(null)}
            className="w-5 h-5 flex items-center justify-center rounded text-ink-3 hover:text-ink-1 hover:bg-bg-2 shrink-0"
            aria-label="Remove poll"
            title="Remove poll"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {pollModalOpen && (
        <PollComposerModal
          onCancel={() => setPollModalOpen(false)}
          onSubmit={(draft) => {
            setPollDraft(draft);
            setPollModalOpen(false);
          }}
        />
      )}

      {schedulePickerOpen && (
        <SchedulePickerModal
          onClose={() => setSchedulePickerOpen(false)}
          onPick={async (iso) => {
            const trimmed = text.trim();
            if (!trimmed || !onScheduleSend) {
              setSchedulePickerOpen(false);
              return;
            }
            setPending(true);
            try {
              await onScheduleSend(trimmed, iso);
              setText('');
              clearDraft(channel.id);
              setSchedulePickerOpen(false);
            } catch (e) {
              // Re-show by leaving the picker open; toast is the parent's
              // responsibility (matches the onSend error path).
              toasts.push(
                e instanceof ApiError ? e.message : 'Schedule failed',
                'error',
              );
            } finally {
              setPending(false);
              taRef.current?.focus();
            }
          }}
        />
      )}

      {/* Recording / preview overlay. Replaces the input row visually
          while recording so the user can't accidentally type into the
          textarea (which would queue text for an already-doomed
          send), and gets a clear focal point for stop / cancel. The
          row underneath is still in the DOM so the Composer's height
          stays roughly consistent. */}
      {recorder.status === 'recording' && (
        <div className="flex items-center gap-3 bg-bg-2 rounded-lg px-3 py-3 border border-red-500/50 mb-2">
          {/* Pulsing red dot — universal "we're recording" signal. */}
          <span
            className="w-2.5 h-2.5 rounded-full bg-red-500 shrink-0 animate-pulse"
            aria-hidden
          />
          <span className="text-xs tabular-nums text-ink-1 shrink-0 font-medium">
            {formatRecordingTime(recorder.elapsedMs)}
          </span>
          {/* Live waveform — rolling window of the most recent samples.
              Bars grow and shrink as the user speaks; quiet stretches
              show short bars rather than empty space. */}
          <div className="flex items-center gap-[2px] flex-1 h-6 min-w-0">
            {recorder.liveWaveform.length === 0 ? (
              <span className="text-xs text-ink-3 italic">Listening…</span>
            ) : (
              recorder.liveWaveform.map((v, i) => {
                const height = 4 + Math.round((v / 255) * 20);
                return (
                  <div
                    key={i}
                    className="w-[3px] rounded-sm bg-red-500/70"
                    style={{ height: `${height}px` }}
                  />
                );
              })
            )}
          </div>
          <button
            type="button"
            onClick={() => recorder.cancel()}
            className="w-8 h-8 flex items-center justify-center rounded text-ink-3 hover:text-ink-1 hover:bg-bg-3 shrink-0"
            title="Cancel recording"
            aria-label="Cancel recording"
          >
            <Trash size={14} />
          </button>
          <button
            type="button"
            onClick={() => recorder.stop()}
            className="px-3 py-1.5 rounded-md bg-accent text-white text-xs font-medium hover:bg-accent/90 shrink-0"
          >
            Stop
          </button>
        </div>
      )}

      {/* Preview state — recording finished, waiting for the user to
          send or discard. We render a one-shot voice player that
          previews the result blob via an object URL. */}
      {recorder.status === 'ready' && recorder.result && (
        <div className="flex items-center gap-3 bg-bg-2 rounded-lg px-3 py-2 border border-line mb-2">
          <span className="text-xs text-ink-3 shrink-0">
            Voice ({formatRecordingTime(recorder.result.durationSeconds * 1000)})
          </span>
          <div className="flex items-center gap-[2px] flex-1 h-6 min-w-0">
            {/* Final waveform preview — same renderer would work, but
                we want to keep this overlay light so we draw a static
                glance rather than the full interactive player. */}
            {decodeFinalWaveform(recorder.result.waveformBase64).map((v, i) => {
              const height = 3 + Math.round((v / 255) * 18);
              return (
                <div
                  key={i}
                  className="w-[3px] rounded-sm bg-accent/70"
                  style={{ height: `${height}px` }}
                />
              );
            })}
          </div>
          <button
            type="button"
            onClick={() => recorder.cancel()}
            className="w-8 h-8 flex items-center justify-center rounded text-ink-3 hover:text-ink-1 hover:bg-bg-3 shrink-0"
            title="Discard"
            aria-label="Discard voice message"
          >
            <Trash size={14} />
          </button>
          <button
            type="button"
            onClick={async () => {
              if (!recorder.result) return;
              const { file, durationSeconds, waveformBase64 } = recorder.result;
              try {
                const sent = await onSend('', [file], undefined, undefined, {
                  durationSeconds,
                  waveform: waveformBase64,
                });
                // Refused before it went out (no conversation key yet): keep
                // the recording so it can still be sent once unlocked — it
                // used to be thrown away here.
                if (sent) recorder.reset();
              } catch (e) {
                toasts.push(
                  e instanceof ApiError ? e.message : 'Send failed',
                  'error',
                );
              }
            }}
            className="px-3 py-1.5 rounded-md bg-accent text-white text-xs font-medium hover:bg-accent/90 shrink-0"
          >
            Send
          </button>
        </div>
      )}

      {/* Recorder error — surfaces permission denials etc. The user
          can dismiss to clear, then optionally retry. */}
      {recorder.status === 'error' && recorder.errorMessage && (
        <div className="flex items-center gap-2 bg-red-500/10 border border-red-500/30 rounded-md px-3 py-2 mb-2 text-sm">
          <span className="flex-1 text-red-300 truncate">{recorder.errorMessage}</span>
          <button
            type="button"
            onClick={() => recorder.reset()}
            className="text-xs text-ink-3 hover:text-ink-1 px-2 py-1 rounded hover:bg-bg-3 shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      <div
        className="flex items-center gap-1.5 bg-bg-2/60 backdrop-blur-sm rounded-lg px-2 py-1.5 border transition-all relative focus-within:shadow-[0_0_0_1px_var(--accent-glow),0_0_18px_var(--accent-glow)]"
        style={{ borderColor: 'var(--zk-line)' }}
      >
        {/* Attach — file upload, plus a camera option on touch devices.
            Desktop has no useful capture surface, so the paperclip opens the
            file picker directly there; on mobile it opens a small menu so
            "Take photo" can sit beside "Upload a file" (mirrors the iOS
            attach menu). Camera is mobile-only. */}
        <div className="relative shrink-0">
          <button
            type="button"
            onClick={() => {
              if (files.length >= MAX_FILES) return;
              if (isCoarsePointer) setAttachMenuOpen((o) => !o);
              else fileInputRef.current?.click();
            }}
            disabled={files.length >= MAX_FILES}
            className="w-7 h-7 flex items-center justify-center rounded text-ink-2 hover:text-ink-1 hover:bg-bg-3 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
            title={files.length >= MAX_FILES ? `Max ${MAX_FILES} files` : 'Attach'}
            aria-label="Attach"
            aria-haspopup={isCoarsePointer ? 'menu' : undefined}
            aria-expanded={isCoarsePointer ? attachMenuOpen : undefined}
          >
            <Paperclip size={16} />
          </button>
          {attachMenuOpen && (
            <>
              {/* Invisible backdrop closes the menu on any outside tap.
                  No body portal — avoids the click-outside trap. */}
              <div
                className="fixed inset-0 z-40"
                onClick={() => setAttachMenuOpen(false)}
              />
              <div
                className="absolute bottom-full left-0 mb-1 z-50 min-w-[180px] rounded-lg border bg-bg-2 shadow-lg py-1"
                style={{ borderColor: 'var(--zk-line)' }}
                role="menu"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setAttachMenuOpen(false);
                    fileInputRef.current?.click();
                  }}
                  className="w-full flex items-center gap-2 px-3 py-2 text-sm text-ink-1 hover:bg-bg-3 text-left"
                >
                  <Paperclip size={15} className="text-ink-2 shrink-0" />
                  Upload a file
                </button>
                {/* Camera — mobile only (this menu only opens on touch). */}
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setAttachMenuOpen(false);
                    cameraInputRef.current?.click();
                  }}
                  className="w-full flex items-center gap-2 px-3 py-2 text-sm text-ink-1 hover:bg-bg-3 text-left"
                >
                  <Camera size={15} className="text-ink-2 shrink-0" />
                  Take photo
                </button>
              </div>
            </>
          )}
        </div>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files) addFiles(e.target.files);
            // Reset so picking the same file twice still fires onChange.
            e.target.value = '';
          }}
        />
        <input
          ref={cameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          className="hidden"
          onChange={(e) => {
            if (e.target.files) addFiles(e.target.files);
            e.target.value = '';
          }}
        />

        <textarea
          ref={taRef}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            // Fire a typing ping (throttled to once per 4s by the hook).
            // We only ping when the user is actively adding content, not
            // when erasing — small thing, but it keeps Backspace silent.
            if (e.target.value.length > text.length) ping();
            // Feed autocompletes the new value + cursor position so
            // they can decide whether to open/close/refilter. Both
            // hooks check independently; their trigger zones don't
            // overlap (`@` vs `:`), so at most one is active at a
            // time.
            const caret = e.target.selectionStart ?? e.target.value.length;
            mentionAC.onChange(e.target.value, caret);
            emojiAC.onChange(e.target.value, caret);
          }}
          onKeyUp={(e) => {
            // Cursor moves via arrow keys / Home / End / mouse without
            // changing the value — re-detect to handle "cursor moved
            // out of (or into) an @-zone or :-zone".
            const ta = e.target as HTMLTextAreaElement;
            const caret = ta.selectionStart ?? 0;
            mentionAC.onChange(ta.value, caret);
            emojiAC.onChange(ta.value, caret);
          }}
          onClick={(e) => {
            const ta = e.target as HTMLTextAreaElement;
            const caret = ta.selectionStart ?? 0;
            mentionAC.onChange(ta.value, caret);
            emojiAC.onChange(ta.value, caret);
          }}
          onKeyDown={(e) => {
            // Autocompletes consume ArrowUp/ArrowDown/Enter/Tab/Esc
            // first when active. If either returns true, we stop here
            // so the same key doesn't ALSO submit the message.
            if (mentionAC.onKeyDown(e)) return;
            if (emojiAC.onKeyDown(e)) return;

            // Enter sends; Shift+Enter inserts a newline.
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void submit();
              return;
            }
            // Escape cancels a reply-in-progress (Discord pattern). Doesn't
            // touch text/files — those are still draftable. Only fires
            // when there's actually a reply, so it doesn't compete with
            // any other Esc handler the textarea might want.
            if (e.key === 'Escape' && replyTo) {
              e.preventDefault();
              onCancelReply?.();
            }
          }}
          onPaste={(e) => {
            // Paste an image straight from the clipboard (Cmd/Ctrl+V) as an
            // attachment — works in channels and DMs; goes through the same
            // path as a picked/captured image (compression + E2EE on send).
            const items = e.clipboardData?.items;
            if (!items || files.length >= MAX_FILES) return;
            const imgs: File[] = [];
            for (const it of items) {
              if (it.kind === 'file' && it.type.startsWith('image/')) {
                const f = it.getAsFile();
                if (f) imgs.push(f);
              }
            }
            if (imgs.length > 0) {
              e.preventDefault(); // don't also paste the image's name as text
              addFiles(imgs);
            }
          }}
          rows={1}
          enterKeyHint="send"
          placeholder={placeholder ?? `Message #${channel.name ?? ''}`}
          className="flex-1 min-w-0 bg-transparent outline-none resize-none placeholder:text-ink-3 leading-6 text-[16px] sm:text-sm py-1 self-center"
        />
        {mentionAC.popover}
        {emojiAC.popover}

        {/* Right-side icon cluster — poll, sticker, emoji, voice.
            All on the right of the textarea (Fluxer-style). The Send
            button is intentionally absent: Enter submits, Shift+Enter
            inserts a newline. The same handlers wire to the textarea's
            onKeyDown above. */}
        {/* Mobile tools toggle. Only shown on small screens — taps
            to reveal/hide the composer icon cluster, which would
            otherwise crowd the narrow composer. On sm+ the cluster
            is always inline so this toggle is hidden. */}
        <button
          type="button"
          onClick={() => setToolsOpen((v) => !v)}
          className="sm:hidden w-7 h-7 flex items-center justify-center rounded text-ink-2 hover:text-ink-1 hover:bg-bg-3 shrink-0"
          aria-label={toolsOpen ? 'Hide options' : 'Show options'}
          aria-expanded={toolsOpen}
        >
          {toolsOpen ? <ChevronRight size={16} /> : <ChevronLeft size={16} />}
        </button>

        {/* Tool cluster — poll, schedule, sticker, emoji, voice.
            Collapsed behind the chevron on mobile (hidden unless
            toolsOpen); always inline on sm+ via `sm:!flex`. */}
        <div
          className={`${toolsOpen ? 'flex' : 'hidden'} sm:!flex items-center gap-0.5 shrink-0`}
        >
        {channel.type === 'guild_text' && (
          <button
            type="button"
            onClick={() => setPollModalOpen(true)}
            disabled={!!pollDraft}
            className="w-7 h-7 flex items-center justify-center rounded text-ink-2 hover:text-ink-1 hover:bg-bg-3 disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
            title={pollDraft ? 'Poll already attached' : 'Create poll'}
            aria-label="Create poll"
          >
            <BarChart size={16} />
          </button>
        )}

        {/* Schedule send. Always visible/clickable so users discover
            the affordance. Empty-text guard lives in the click handler
            with a toast so they get explicit feedback instead of a
            mysteriously-dead button. Hidden only when files are
            attached (v1 scheduling doesn't support attachments). */}
        {files.length === 0 && (
          <button
            type="button"
            onClick={() => {
              if (!text.trim()) {
                toasts.push('Type a message first, then schedule it.', 'info');
                return;
              }
              if (pending) return;
              setSchedulePickerOpen(true);
            }}
            className="w-7 h-7 flex items-center justify-center rounded text-ink-2 hover:text-ink-1 hover:bg-bg-3 disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
            title="Schedule send"
            aria-label="Schedule send"
          >
            <Calendar size={16} />
          </button>
        )}

        {channel.type === 'guild_text' && channel.guildId && (
          <StickerComposerSlot
            guildId={channel.guildId}
            open={stickerPickerOpen}
            onToggle={() => setStickerPickerOpen((v) => !v)}
            onClose={() => setStickerPickerOpen(false)}
            onPick={async (stickerId) => {
              setStickerPickerOpen(false);
              try {
                await onSend('', [], undefined, stickerId);
              } catch (e) {
                toasts.push(
                  e instanceof ApiError ? e.message : 'Sticker send failed',
                  'error',
                );
              }
            }}
          />
        )}

        <button
          ref={emojiButtonRef}
          type="button"
          onClick={() => setEmojiPickerOpen((v) => !v)}
          className="w-7 h-7 flex items-center justify-center rounded text-ink-2 hover:text-ink-1 hover:bg-bg-3 shrink-0"
          title="Emoji"
          aria-label="Insert emoji"
          aria-expanded={emojiPickerOpen}
        >
          <Smile size={16} />
        </button>

        <button
          type="button"
          onClick={() => {
            if (recorder.status === 'idle') void recorder.start();
          }}
          disabled={recorder.status !== 'idle'}
          className="w-7 h-7 flex items-center justify-center rounded text-ink-2 hover:text-ink-1 hover:bg-bg-3 disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
          title="Record voice message"
          aria-label="Record voice message"
        >
          <Mic size={16} />
        </button>
        </div>

        {/* Send button — always visible, to the right of the tool
            cluster (stays put when the mobile cluster collapses).
            Enter still submits; this is the explicit/touch affordance.
            Enabled whenever there's something to send: text, an
            attachment, or a poll — so an attachment-only message sends
            with no text. submit() enforces the same rule. */}
        <button
          type="button"
          onClick={() => void submit()}
          disabled={pending || (!text.trim() && files.length === 0 && !pollDraft)}
          className="w-8 h-8 flex items-center justify-center rounded-full shrink-0 self-center bg-accent text-bg-0 hover:brightness-110 disabled:opacity-40 disabled:cursor-not-allowed transition-all"
          title="Send message"
          aria-label="Send message"
        >
          <ArrowUp size={16} />
        </button>

        {emojiPickerOpen && (
          <div className="absolute bottom-full right-0 mb-2 z-30">
            <EmojiPicker
              guildId={channel.guildId ?? null}
              anchorRef={emojiButtonRef}
              onSelect={(code) => {
                insertAtCursor(code);
                setEmojiPickerOpen(false);
              }}
              onClose={() => setEmojiPickerOpen(false)}
            />
          </div>
        )}
      </div>
    </div>
  );
}

// ── File preview row ───────────────────────────────────────────────────────

function FilePreviewRow({
  files,
  onRemove,
}: {
  files: File[];
  onRemove: (idx: number) => void;
}) {
  return (
    <div className="flex flex-wrap gap-2 mb-2">
      {files.map((f, i) => (
        <FilePreviewItem key={`${f.name}-${i}`} file={f} onRemove={() => onRemove(i)} />
      ))}
    </div>
  );
}

function FilePreviewItem({ file, onRemove }: { file: File; onRemove: () => void }) {
  // For images, generate a blob URL so we can render an actual thumbnail.
  // The URL is revoked on unmount to prevent leaking memory across many
  // pick/remove cycles.
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!file.type.startsWith('image/')) return;
    const url = URL.createObjectURL(file);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  return (
    <div className="relative group">
      {previewUrl ? (
        <img
          src={previewUrl}
          alt={file.name}
          className="w-16 h-16 rounded-md object-cover border border-line"
        />
      ) : (
        <div className="w-16 h-16 rounded-md bg-bg-2 border border-line flex flex-col items-center justify-center text-[0.65rem] text-ink-2 px-1 text-center">
          <span className="text-lg" aria-hidden>📄</span>
          <span className="truncate w-full">{file.name}</span>
        </div>
      )}
      <button
        type="button"
        onClick={onRemove}
        className="absolute -top-1 -right-1 w-5 h-5 rounded-full bg-bg-3 border border-line text-ink-1 text-xs flex items-center justify-center hover:bg-red-900 hover:border-red-800 hover:text-red-100 opacity-0 group-hover:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity"
        title="Remove"
      >
        ×
      </button>
    </div>
  );
}

// ── TypingIndicator ────────────────────────────────────────────────────────

function TypingIndicator({ channelId, chevronShown }: { channelId: string; chevronShown?: boolean }) {
  // Granular subscription (was `useAppState()`): only the user cache drives
  // the typing names; presence/message/voice dispatches no longer re-render.
  const usersById = useAppStateSelector((v) => v.state.usersById);
  const userIds = useTypingUsers(channelId);
  if (userIds.length === 0) return <div className="h-5" aria-hidden />;

  // Resolve names from the user cache; fall back to a neutral label for ids
  // we don't recognize yet (shouldn't happen in practice, but keeps the UI
  // resilient if a typing event arrives for someone we haven't seen).
  const names = userIds
    .map((id) => usersById[id])
    .map((u) => u?.displayName ?? 'someone');

  let text: string;
  if (names.length === 1) text = `${names[0]} is typing…`;
  else if (names.length === 2) text = `${names[0]} and ${names[1]} are typing…`;
  else text = 'Several people are typing…';

  // One line, cut short with "…": the strip is a fixed h-5, so a long name
  // that wrapped to two lines spilled out of it, across the composer's top
  // border (the clipping iOS had too, see MessageViews typingPill).
  // While the jump chevron shows, it hangs over the strip's right end (its
  // 44px-class box reaches 59.25px in from the right), so the line stops
  // short of it — iOS typingPillTrailingRoom.
  return (
    <div className={`h-5 pl-4 ${chevronShown ? 'pr-[60px]' : 'pr-4'} text-xs text-ink-2 italic flex items-center gap-1.5`}>
      <Dots />
      <span className="min-w-0 truncate">{text}</span>
    </div>
  );
}

function Dots() {
  return (
    <span className="inline-flex gap-0.5">
      <span className="w-1 h-1 rounded-full bg-ink-3 animate-pulse" style={{ animationDelay: '0ms' }} />
      <span className="w-1 h-1 rounded-full bg-ink-3 animate-pulse" style={{ animationDelay: '150ms' }} />
      <span className="w-1 h-1 rounded-full bg-ink-3 animate-pulse" style={{ animationDelay: '300ms' }} />
    </span>
  );
}

/**
 * Format milliseconds as M:SS — used by the recording overlay's live
 * timer and the preview-state duration label. We round seconds rather
 * than truncating so the displayed time matches what the server
 * stores (which is also rounded).
 */
function formatRecordingTime(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r.toString().padStart(2, '0')}`;
}

/**
 * Decode the recorder's base64 waveform into a sample array for the
 * preview-state visual. Returns a 32-bar fallback shape on decode
 * failure so the preview never collapses to nothing.
 */
function decodeFinalWaveform(b64: string): number[] {
  try {
    const bin = atob(b64);
    const out: number[] = new Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return Array.from({ length: 32 }, () => 80);
  }
}

/**
 * StickerComposerSlot — composer button + portal-anchored picker.
 *
 * The picker is rendered into a Portal (see StickerPicker) so it can
 * float above the composer without being clipped by the chat header,
 * channel sidebar, or any ancestor with overflow:hidden. The trigger
 * button lives in the composer row; we hand its ref to the picker so
 * it can position itself just above and right-aligned to the button.
 */
function StickerComposerSlot({
  guildId,
  open,
  onToggle,
  onClose,
  onPick,
}: {
  guildId: string;
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  onPick: (stickerId: string) => void | Promise<void>;
}) {
  const btnRef = useRef<HTMLButtonElement | null>(null);
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={onToggle}
        className="w-8 h-8 flex items-center justify-center rounded text-ink-2 hover:text-ink-1 hover:bg-bg-3 shrink-0"
        title="Sticker"
        aria-label="Send sticker"
        aria-expanded={open}
      >
        <StickerSquare size={18} />
      </button>
      {open && (
        <StickerPicker
          guildId={guildId}
          anchorRef={btnRef}
          onClose={onClose}
          onPick={onPick}
        />
      )}
    </>
  );
}

/**
 * The recipient's name in the DM header, as a click target that opens the
 * shared ProfileCard popover.
 *
 * Its own component (rather than a `useProfileCard()` call up in MessageView)
 * for one reason: the hook owns open/close state, and MessageView is a very
 * large tree — parking that state here keeps opening the card from
 * re-rendering the whole message view.
 *
 * `label` is passed separately from `user` because the header shows the
 * viewer-private DM nickname when one is set, while the card itself should
 * still receive the real user object.
 */
function DmHeaderName({ user, label }: { user: PublicUser; label: string }) {
  const { onAvatarClick, cardElement } = useProfileCard();
  return (
    <>
      <button
        type="button"
        onClick={(e) => onAvatarClick(user, e)}
        className="font-semibold truncate min-w-0 text-left hover:underline decoration-ink-3/60 underline-offset-2 transition-colors"
        title={`View profile for ${label}`}
        aria-label={`View profile for ${label}`}
      >
        {label}
      </button>
      {cardElement}
    </>
  );
}

/** Whether the user can see the open conversation right now: the tab is
    visible and the window has focus. Gates DM read acks, which start
    disappearing-message countdowns. */
function conversationVisible(): boolean {
  if (typeof document === 'undefined') return false;
  if (document.visibilityState !== 'visible') return false;
  return document.hasFocus();
}

/**
 * Disappearing-messages indicator after the DM name: a stopwatch + the short
 * timer ("1d", "8h", "1m 30s"). Same box metrics as DmStreakPill so the two
 * sit as a matched pair, but neutral — it's a setting, not an achievement.
 * Opens the Disappearing Messages screen when `onClick` is given (1:1 DMs).
 */
function DisappearingPill({
  seconds,
  onClick,
  compact = false,
}: {
  seconds: number;
  onClick?: () => void;
  /** Only the stopwatch below `sm` (the label and tooltip keep the timer). */
  compact?: boolean;
}) {
  const label = `Disappearing messages: ${formatLong(seconds)}`;
  const className =
    'inline-flex items-center self-center gap-0.5 whitespace-nowrap rounded-md px-1.5 pt-[2.5px] pb-[1.5px] text-[10px] font-semibold leading-none border border-line bg-bg-2 text-ink-2 shrink-0';
  const body = (
    <>
      <Timer size={10} className="shrink-0 relative -top-[0.5px]" />
      {compact ? <span className="hidden sm:inline">{formatShort(seconds)}</span> : formatShort(seconds)}
    </>
  );
  return onClick ? (
    <button
      type="button"
      onClick={onClick}
      className={`${className} hover:text-ink-1 hover:bg-bg-3 transition-colors`}
      title={label}
      aria-label={label}
    >
      {body}
    </button>
  ) : (
    <span className={className} title={label} aria-label={label}>
      {body}
    </span>
  );
}

/**
 * Compact Call button in the DM header. Three visual states:
 *   - idle           — green phone, click to start a call
 *   - in-call        — red hangup, click to leave
 *   - incoming       — pulsing green phone, click to accept (same path as start)
 *
 * State derives entirely from voice state — no local optimistic
 * flags of its own; a hang-up's optimistic leave (hangUpCall drops our
 * row from that state) is what flips it back to idle at the click. When
 * the call is active the split-screen layout in Shell
 * mounts VoiceView above MessageView with full controls (mute /
 * deafen / camera / screenshare / leave); this header button is the
 * quick-toggle affordance.
 */
function DmHeaderCallButton({ channel }: { channel: Channel }) {
  // Granular subscriptions (was `useAppState()`).
  const mergeChannelVoiceStates = useAppStateSelector((v) => v.mergeChannelVoiceStates);
  const hangUpCall = useAppStateSelector((v) => v.hangUpCall);
  const rest = useAppStateSelector((v) => v.rest);
  const voiceStatesByUser = useAppStateSelector((v) => v.state.voiceStatesByUser);
  const supervision = useAppStateSelector((v) => v.state.supervision);
  const { user } = useAuth();
  const toasts = useToasts();

  const selfId = user?.id;
  const callStates = voiceStatesForChannel(voiceStatesByUser, channel.id);
  const myInThis = voiceStatesByUser[selfId ?? '']?.channelId === channel.id;
  const otherInThis = callStates.some((v) => v.userId !== selfId);
  const incoming = !myInThis && otherInThis;

  // Two flags, not one: Hang up has to work WHILE a start() is still
  // connecting (that is when a stuck join most needs cancelling), so only a
  // hang-up already under way disables it. Start waits for both.
  const [starting, setStarting] = useState(false);
  const [leaving, setLeaving] = useState(false);
  // Auto-join guard. The SW routes "Answer" taps on incoming-call
  // notifications to `?autojoin=1`; this effect picks up that hint
  // and fires start() exactly once per landing. We track the
  // channel id that was autojoined (not just a boolean) so a user
  // who lands on DM A via Accept, then later lands on DM B with
  // its own autojoin=1, doesn't get the second autojoin silently
  // skipped because a stale "we already autojoined" flag is still
  // true from the first one. Storing the id makes the check
  // channel-scoped.
  const autojoinedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (autojoinedForRef.current === channel.id) return;
    if (typeof window === 'undefined') return;
    const search = new URLSearchParams(window.location.search);
    if (search.get('autojoin') !== '1') return;
    autojoinedForRef.current = channel.id;
    // Strip the param immediately so it isn't picked up by a
    // re-render or a navigation refresh. Not through navigate: nothing
    // has to be rendered for it, the screen is already right.
    search.delete('autojoin');
    const clean =
      window.location.pathname +
      (search.toString() ? `?${search.toString()}` : '') +
      window.location.hash;
    window.history.replaceState(window.history.state, '', clean);
    void start();
    // start is stable enough for our purposes — even if its
    // closure values drift between mount and effect run, start()
    // itself bails on the starting/leaving/myInThis checks. The channel.id
    // gate is the only meaningful change-detection here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel.id]);

  async function start() {
    if (starting || leaving || myInThis) return;
    // Parental controls: a supervised child barred from voice can't call.
    if (supervision?.restrictions && !supervision.restrictions.allowVoice) {
      toasts.push('Voice calls are restricted by your parent', 'error');
      return;
    }
    setStarting(true);
    // Prime shared audio context inside the click gesture's call stack
    // — see lib/voice.prepareVoiceAudio for the rationale.
    prepareVoiceAudio();
    // Claim the target BEFORE the REST call — the server fans our
    // VOICE_STATE_UPDATE out over the gateway before it writes the join
    // response, so the echo can arrive before connectToVoice runs and read
    // as "a moderator dragged me somewhere else."
    claimVoiceChannel(channel.id);
    try {
      const r = await rest.joinVoice(channel.id);
      // Hung up while this join was still out (our echo can show Hang up
      // first). Its snapshot would undo that hang-up's optimistic leave,
      // and the join may have reached the server after the hang-up's
      // leave: take it back instead.
      if (isVoiceJoinCancelled(channel.id)) {
        void rest.leaveVoice(channel.id).catch(() => {});
        return;
      }
      mergeChannelVoiceStates(channel.id, r.channelVoiceStates);
      if (r.token && r.wsUrl) {
        try {
          await connectToVoice({
            token: r.token,
            wsUrl: r.wsUrl,
            sessionId: r.voiceState.sessionId,
            channelId: channel.id,
            // Encrypt the call media when this 1:1 DM has E2EE on, using
            // the same shared key the DM uses for messages.
            ...(channel.type === 'dm' && channel.e2eeEnabled
              ? { e2ee: { channelId: channel.id, verifier: channel.e2eeVerifier } }
              : {}),
          });
        } catch (e) {
          // Roll back the server-side join so a failed media connect doesn't
          // strand us as a silent ghost — for a 1:1 DM call that means the
          // other party sits in dead air with someone who "answered." The
          // gateway echoes the leave. Best-effort.
          void rest.leaveVoice(channel.id).catch(() => {});
          // Cancelled by the user's own Hang up: nothing went wrong.
          if (!isVoiceCancelled(e)) {
            toasts.push(
              e instanceof VoiceError
                ? e.message
                : e instanceof Error
                  ? `Voice connect failed: ${e.message}`
                  : 'Voice connect failed',
              'error',
            );
          }
        }
      } else {
        toasts.push('Voice isn’t set up on this server yet, so there’s no audio. Ask the server admin to enable voice.', 'info');
      }
    } catch (e) {
      toasts.push(e instanceof ApiError ? e.message : 'Failed to start call', 'error');
    } finally {
      // Release the claim on every exit — connectToVoice clears it when it
      // settles, but the REST-failed / no-token paths never call it, and a
      // stranded claim would make getConnectedChannelId() lie.
      releaseVoiceChannel(channel.id);
      setStarting(false);
    }
  }

  // Works mid-start(): hangUpCall cancels the join still connecting (its
  // start() then winds down quietly) as well as ending a settled call.
  async function leave() {
    if (leaving || !myInThis) return;
    setLeaving(true);
    try {
      await hangUpCall(channel.id);
    } finally {
      setLeaving(false);
    }
  }

  // In an active 1:1 DM call (both parties connected), Shell renders
  // the split-screen layout with VoiceView at the top — VoiceView's
  // Leave button is the canonical hangup affordance there. Rendering
  // the same hangup in this header creates a second redundant
  // trigger, so suppress it.
  if (myInThis && otherInThis && channel.type === 'dm') {
    return null;
  }

  if (myInThis) {
    return (
      <button
        type="button"
        onClick={() => void leave()}
        disabled={leaving}
        className="w-8 h-8 flex items-center justify-center rounded text-red-300 hover:text-red-200 hover:bg-red-900/40 disabled:opacity-50"
        aria-label="Hang up"
        title="Hang up"
      >
        <PhoneOff size={16} />
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={() => void start()}
      disabled={starting || leaving}
      className={`w-8 h-8 flex items-center justify-center rounded transition-colors ${
        incoming
          ? 'bg-emerald-900/40 text-emerald-300 hover:bg-emerald-900/60 animate-pulse'
          : 'text-ink-3 hover:text-emerald-300 hover:bg-bg-3'
      } disabled:opacity-50`}
      aria-label={incoming ? 'Accept incoming call' : 'Start call'}
      title={incoming ? 'Accept incoming call' : 'Start a call'}
    >
      <Phone size={16} />
    </button>
  );
}

/**
 * DM header poke/nudge button. Tapping opens a small palette (the swipeable
 * variant set on iOS / the watch; a click-to-send row here); each emoji fires
 * POST /channels/:id/poke. The poke is a nudge — it leaves no message; the
 * recipient gets a toast (or a push when away), and it waits for them as the
 * DM's pending poke until they answer. Any poke sent here answers ours.
 * `pending`: a poke waits for us here — an accent dot on the button, like an
 * unread dot, until it is answered or dismissed.
 */
function DmHeaderPokeButton({ channel, pending }: { channel: Channel; pending: boolean }) {
  const sendPoke = useAppStateSelector((v) => v.sendPoke);
  const loadPokeHistory = useAppStateSelector((v) => v.loadPokeHistory);
  const toasts = useToasts();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<PokeHistoryEntry[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);

  // Fetch the recent-pokes history each time the popover opens (refetch-on-open
  // keeps it simple; the list is capped at 6 server-side). Listing them marks
  // them seen; each row's `seen` is as it was BEFORE this listing, so the
  // ones that were new still show their dot this time.
  const toggle = () => {
    setOpen((wasOpen) => {
      const next = !wasOpen;
      if (next) {
        setLoadingHistory(true);
        void loadPokeHistory(channel.id)
          .then((pokes) => setHistory(pokes))
          .catch(() => setHistory([]))
          .finally(() => setLoadingHistory(false));
      }
      return next;
    });
  };

  const send = async (pokeType: PokeType) => {
    if (busy) return;
    setBusy(true);
    setOpen(false);
    try {
      await sendPoke(channel.id, pokeType);
    } catch (e) {
      toasts.push(e instanceof ApiError ? e.message : 'Could not send that poke', 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative">
      <button
        type="button"
        onClick={toggle}
        disabled={busy}
        className="group relative w-8 h-8 flex items-center justify-center rounded hover:bg-bg-3 transition-colors disabled:opacity-50"
        aria-label={pending ? 'Poke — a poke is waiting for you' : 'Poke'}
        title={pending ? 'Poke / nudge — a poke is waiting for you' : 'Poke / nudge'}
        aria-expanded={open}
      >
        {/* The 👉 pointing-hand emoji, greyed out (grayscale + dimmed) so it
            sits quietly next to the grayscale Search/Call/Settings icons;
            it regains its color on hover. */}
        <span
          aria-hidden
          className="text-[16px] leading-none grayscale opacity-60 group-hover:grayscale-0 group-hover:opacity-100 transition"
        >
          👉
        </span>
        {/* A poke waits for us: the accent dot the unread rows use. */}
        {pending && (
          <span
            aria-hidden
            className="absolute top-1 right-1 w-2 h-2 rounded-full bg-accent shadow-[0_0_6px_var(--accent-glow)]"
          />
        )}
      </button>
      {open && (
        <>
          {/* Click-away backdrop (local, not a portal) */}
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} aria-hidden />
          <div className="absolute right-0 top-9 z-20 w-60 rounded-lg border border-line bg-bg-2 p-2 shadow-lg">
            {/* Recent pokes from this person (max 6). */}
            <div className="px-1 pb-1.5 text-[0.65rem] font-semibold uppercase tracking-wider text-ink-3">
              Recent pokes
            </div>
            {loadingHistory ? (
              <div className="px-1 pb-2 text-xs text-ink-3">Loading…</div>
            ) : history.length === 0 ? (
              <div className="px-1 pb-2 text-xs text-ink-3">No pokes yet — say hi below.</div>
            ) : (
              <ul className="pb-1.5 max-h-40 overflow-y-auto">
                {history.map((p) => {
                  const v = POKE_VARIANTS[p.pokeType as PokeType] ?? POKE_VARIANTS.poke;
                  return (
                    <li
                      key={p.id}
                      className="flex items-center gap-1.5 px-1 py-0.5 text-xs text-ink-1"
                    >
                      <span aria-hidden className="text-[15px] leading-none shrink-0">
                        {v.emoji}
                      </span>
                      <span className="truncate">
                        <span className="font-medium">{p.initiatorName}</span>{' '}
                        <span className="text-ink-2">{v.verb}</span>
                      </span>
                      <span className="ml-auto shrink-0 text-[0.65rem] text-ink-3">
                        {pokeAge(p.createdAt, Date.now())}
                      </span>
                      {/* New since the last look (`seen` is from before this
                          listing; absent from older servers: no dot). */}
                      {p.seen === false && (
                        <span
                          aria-label="new"
                          className="w-1.5 h-1.5 rounded-full bg-accent shrink-0"
                        />
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {/* Poke palette — click an emoji to send. */}
            <div className="flex items-center gap-0.5 border-t border-line pt-1.5">
              {POKE_TYPES.map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => void send(t)}
                  className="w-8 h-8 flex items-center justify-center rounded hover:bg-bg-3 text-[17px] leading-none"
                  aria-label={POKE_VARIANTS[t].label}
                  title={POKE_VARIANTS[t].label}
                >
                  <span aria-hidden>{POKE_VARIANTS[t].emoji}</span>
                </button>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
