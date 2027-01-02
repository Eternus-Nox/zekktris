/**
 * AppState
 * --------
 * Normalized client-side store for everything the user sees: guilds,
 * channels (per guild), messages (per channel). One reducer; the same
 * actions are dispatched by both REST callbacks and gateway event handlers.
 *
 * Shape choices:
 *   - guildsById, channelsByGuild, messagesByChannel are all maps so
 *     lookups are O(1) and inserts/patches don't require array scans
 *   - lists are kept as id arrays alongside the maps; the UI iterates the
 *     id list and reads the map. Keeps render-key stability easy.
 *
 * Action types are deliberately small and verb-named. The reducer is
 * pure; the side-effect-heavy code (calling REST, subscribing to gateway)
 * lives in the AppStateProvider's effects.
 *
 * The state itself lives outside React (lib/store.ts): a component is
 * rendered when what it reads has changed, not on every action.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  GatewayEvent,
  ApiError,
  type Channel,
  type RestClient,
  type GatewayClient,
  type Guild,
  type GuildMember,
  type Message,
  type Poll,
  type PublicUser,
  type FamilySummary,
  type ReactionAggregate,
  type ReadState,
  type Role,
  type ScheduledEvent,
  type VoiceState,
  type GuildEmoji,
  type Sticker,
  type StageParticipant,
  type MessageExpiryPayload,
  type DmSettingsUpdatePayload,
  type DmPetState,
  type DmPetUpdatePayload,
  type PetDTO,
  type PendingPoke,
  type PokeEventPayload,
  type PokeHistoryEntry,
  type PokeStatePayload,
  PET_MIN_STREAK,
} from '@zekktris/client';
import { useAuth } from '../auth/AuthContext';
import { useToasts } from './Toasts';
import { navigate } from '../lib/router';
import { ourselvesFromUpdate, userFromUpdate, type UserUpdateWire } from '../lib/userUpdate';
import { serverBarChange, type ServerBar } from '../lib/serverBar';
import { askedInPeace, withChannel, withOrder } from '../lib/channelLists';
import { changesManaging, managesAnything } from '../lib/channelRights';
import { parsePerms } from '../lib/permissions';
import { Store, useSelected, type Source } from '../lib/store';
import { followsMove } from '../lib/voiceMoves';
import { hydrateVoicePrefs, setVoicePrefsSyncer, getVoicePrefs } from '../lib/voicePrefs';
// Static, unlike the lazy voice imports further down: hangUpCall must reach
// voice.ts inside the click, before React re-renders. voice.ts imports
// nothing from state/, so this is no cycle.
import {
  hangUpVoice,
  isSelfVoiceTarget,
  isVoiceJoinCancelled,
  setSystemHangupHandler,
} from '../lib/voice';
import { playMessagePing } from '../lib/sounds';
import { createWindowAsks } from '../lib/windowAsks';
import { showDesktopNotification } from '../lib/desktopNotify';
import { getNotifyPrefs } from '../lib/notifyPrefs';
import {
  effectiveStatusOf,
  selfStatusFromFrame,
  type PresenceUpdateFrame,
} from '../lib/presenceActivity';
import { selfStatusStore } from '../lib/selfStatus';
import {
  dateHeaderOffset,
  dropExpired,
  effectiveOffset,
  harvestDeadlines,
  isDisappearingNotice,
  mergeDeadlines,
  nextDateOffset,
  parseServerTime,
  pruneDeadlines,
  scheduleExpiry,
  serverNow,
  serverOffsetFrom,
} from '../lib/disappearing';
import { oldestSentId } from '../lib/messageListScroll';
import { newestConfirmedId } from '../lib/readAck';
import {
  isLegacyPoke,
  mergeDmListPokes,
  ownMessageAnswers,
  pokeVerb,
  withPokeEvent,
  withPokeSeen,
  withPokeState,
  withoutPoke,
} from '../lib/pendingPokes';
import { isPetNotice } from '../lib/zekkPet';
import { clearPetBannerDismissals } from '../lib/petBannerDismissals';
import { badgeIcon } from '../lib/achievementGlyphs';
import {
  afterOrTimeout,
  buildSendRequest,
  isDeletedSince,
  isEncryptionNews,
  mayHaveStored,
  newAttemptId,
  SEND_CHAIN_MAX_WAIT_MS,
  sendFailureToast,
  uploadParts,
  type AttachmentMeta,
  type PreparedUpload,
  type SendInput,
} from '../lib/sendPayload';
import { withoutHidden } from '@zekktris/client';
import { sealFor, sealOf } from '../lib/sealedSend';
import { encryptedVoicePartType } from '../lib/voiceFormat';
import {
  beginUpload,
  cancelAllUploads,
  endUpload,
  setUploadBytes,
  setUploadParts,
  setUploadPhase,
} from './uploadProgress';

// ── Shape ──────────────────────────────────────────────────────────────────

interface State {
  guildIds: string[];
  guildsById: Record<string, Guild>;
  /** channels per guild, ordered by category/position. Loaded lazily. */
  channelsByGuild: Record<string, Channel[]>;
  /** What the user may do in each server as a whole, as its channel list said. */
  guildPermissions: Record<string, string>;
  /** messages per channel, oldest→newest. Loaded lazily; capped at 200,
      except while on screen (onScreenChannels). */
  messagesByChannel: Record<string, Message[]>;
  /** Per-channel "we've fetched this at least once" flag. */
  loadedChannels: Set<string>;
  /**
   * Chats on screen now (a MessageView holds each while mounted on it). Their
   * rows are never trimmed to MESSAGES_CAP as messages arrive: the trim drops
   * the oldest rows, and those are the ones a reader scrolled up is reading
   * — the history they paged in went at the next message to arrive, and
   * every row after slid the list on by one under them ("it pushes me back
   * down to where I can't see previous messages"). The list trims an open
   * chat itself, while its reader is at the bottom (MESSAGES_TRIM); a closed
   * one is trimmed again by its first append.
   */
  onScreenChannels: Set<string>;
  /**
   * Channels for which we've fetched older messages and got fewer
   * results than requested — the channel head has been reached, so
   * the Scroller stops trying to load more on scroll-up. Set semantics
   * because the value is just "yes/no per channel".
   */
  olderExhausted: Set<string>;
  /**
   * Channels whose loaded rows may stop short of the server's newest message:
   * a jump to an older window (loadMessagesAround). Removing the newest loaded
   * row there must not roll the DM's lastMessageId back to it — unread
   * messages may lie between the window and the real tail. A latest-window
   * load (loadMessages), or a fetch that joins the loaded rows to the tail
   * (TAIL_REACHED), clears the mark. Mirrors the native apps' tailGapped.
   */
  tailGapped: Set<string>;
  /**
   * For a tailGapped channel: the newest row known to be contiguous with its
   * jump window. Fetched pages that continue from it move it on
   * (TAIL_ADVANCE); a live MESSAGE_APPEND does not, because a row that lands
   * above the gap says nothing about the rows below it. Only a fetch that
   * joins THIS row to the tail clears the mark.
   */
  tailFrontier: Record<string, string>;
  /**
   * Per channel, how many times its oldest rows were replaced or trimmed
   * away (MESSAGES_SET, MESSAGES_TRIM, the cap, a closed chat's cache
   * dropped) — not deleted or expired: rows gone for good leave an older
   * page fetched before them bordering the next. With windowEpoch (RESET's
   * count) it stamps the window an older page was asked for
   * (windowFrontStamp); MESSAGES_PREPEND drops a page whose window is gone.
   */
  windowFront: Record<string, number>;
  windowEpoch: number;
  /**
   * Per channel, how many times its window was replaced outright
   * (MESSAGES_SET, a closed chat's cache dropped) — not trimmed. With
   * windowEpoch it stamps the window a reconnect's heal was fetched for
   * (windowSetStamp): a heal keeps whatever is older than its page, so a trim
   * meanwhile is no reason to drop it (the trimmed rows are just not there to
   * keep), while a replaced window is no longer the one it was anchored in.
   */
  windowSet: Record<string, number>;
  /**
   * Channels currently fetching older messages. Used by the Scroller
   * to suppress re-entrancy (avoid firing two fetches at once when the
   * scrollTop sensor triggers twice in rapid succession).
   */
  loadingOlder: Set<string>;
  /**
   * Cache of users we've seen — populated incrementally from message authors
   * and from member-list loads. Used to resolve mention chips. When we don't
   * have a user we want to render, the renderer falls back to the raw id.
   */
  usersById: Record<string, PublicUser>;
  /**
   * Presence status keyed by user id, kept in a SEPARATE slice from
   * `usersById` on purpose. PRESENCE_PATCH fires on every online/idle/dnd
   * transition of any cached user; if it spread `usersById` (name/avatar/
   * tag) to write status, that reference flip would re-render every visible
   * MessageItem (which subscribes to the whole `usersById` map to resolve
   * mention names — MessageItem.tsx:111/298) even though it never renders a
   * status. Rendered status dots come from membersByGuild / dmChannels /
   * relationships, which PRESENCE_PATCH patches directly; this map holds the
   * status for any surface that wants to resolve a status by id without
   * disturbing the identity slice.
   */
  userStatusById: Record<string, PublicUser['status']>;
  /** Member list per guild, loaded lazily by the right column. */
  membersByGuild: Record<string, GuildMember[]>;
  /** Per-guild "members fetched at least once" flag. */
  loadedMembers: Set<string>;
  /**
   * Custom emoji per guild — keyed by guild id, value is the full
   * current list. The list is small (≤50 per guild by current cap)
   * and updates rarely; we replace the whole list on every gateway
   * GUILD_EMOJIS_UPDATE rather than diffing add/remove events.
   * Loaded lazily on first interaction with the guild (initial guild
   * fetch fills it). Empty array means "loaded, none configured";
   * absence means "not loaded yet".
   */
  emojisByGuild: Record<string, GuildEmoji[]>;
  /**
   * Custom stickers per guild — same lifecycle as emoji. Bulk-replace
   * on every GUILD_STICKERS_UPDATE; absence means "not loaded yet".
   * The picker reads this to populate its tab; the message renderer
   * doesn't need it because each message carries its own sticker
   * snapshot.
   */
  stickersByGuild: Record<string, Sticker[]>;
  /**
   * Stage participants per channel — keyed by channel id, value is the
   * full current participant list (speakers + audience). Bulk-replaced
   * on every STAGE_PARTICIPANTS_UPDATE; absence means "not loaded yet"
   * (the StageChannelView fetches on mount).
   */
  stageParticipantsByChannel: Record<string, StageParticipant[]>;
  /**
   * Roles per guild — loaded lazily on first member-list render or
   * when any view needs to resolve role data (member display color,
   * permission checks, role chips). The list is small (typically
   * ≤20 per guild) and changes rarely. Absence means "not loaded
   * yet"; empty array means "loaded, no roles besides @everyone".
   */
  rolesByGuild: Record<string, Role[]>;
  /**
   * Per-guild scheduled events (excluding canceled/completed unless
   * explicitly loaded with includeArchived=true). Loaded lazily when
   * the EventsModal mounts; broadcast deltas keep entries fresh while
   * any client view is observing.
   *
   * Per-recipient fields (rsvpCounts, myRsvp) come from the initial
   * fetch and survive broadcast deltas — broadcasts intentionally
   * omit those fields since they're recipient-specific. Status flips
   * from the sweep DO arrive via broadcast and are applied.
   */
  eventsByGuild: Record<string, ScheduledEvent[]>;
  /**
   * Monotonic counter that bumps on every SCHEDULED_EVENT_* gateway
   * broadcast (create, update, delete). Components that aggregate
   * events across guilds (the cross-guild MyEventsModal) observe
   * this counter to debounced-refetch their list whenever ANY event
   * changes in ANY guild the user is in.
   *
   * Cheaper and simpler than per-event diffing: the modal's data
   * shape (events + guildName/guildIconUrl per item) doesn't map
   * 1:1 with eventsByGuild, so reusing that as the trigger would
   * miss the guild-context resolution. A counter + refetch is the
   * straightforward approach.
   */
  eventChangeCounter: number;
  /**
   * DM channels the current user is in. Distinct from `channelsByGuild`
   * because DMs have no guild — they sort by recency at the top level
   * and live in their own column when the user is in DMs view.
   */
  dmChannels: Channel[];
  loadedDMs: boolean;
  /**
   * Per-channel read marker. Hydrated from REST on bootstrap and from the
   * gateway's READY frame; updated by `CHANNEL_ACK` events and local acks.
   * A channel with no entry here means "never acked" — every message in
   * that channel counts as unread.
   */
  readStateByChannel: Record<string, ReadState>;
  loadedReadStates: boolean;
  /**
   * Voice presence: which voice channel each user is currently in,
   * keyed by user id. Hydrated from READY (`voice_states`) and updated
   * by `VOICE_STATE_UPDATE` gateway events. Lookup-by-channel is done
   * via `voiceStatesForChannel(state, channelId)` selector below — we
   * don't denormalize because joins/leaves fan out through this single
   * map and a per-channel map would need two writes per event.
   */
  voiceStatesByUser: Record<string, VoiceState>;

  /**
   * Timestamp (ms) of the most recent CHANNEL_PINS_UPDATE event per
   * channel. PinPanel watches this as a useEffect dep so it re-fetches
   * the pin list immediately after a pin/unpin elsewhere. Stored as a
   * timestamp rather than a counter so the value is also useful for
   * "you have new pins" badging if we ever want it.
   */
  channelPinUpdateAt: Record<string, number>;

  /**
   * Per-target mute / level overrides keyed by `${type}:${id}` (e.g.
   * `guild:42` or `channel:1234`). Hydrated from REST on first need.
   * Resolution rule (channel-wins-over-guild-wins-over-default 'all')
   * lives in the `effectiveNotificationLevel` selector at the bottom
   * of this file. Callers should use the selector — the raw map is an
   * implementation detail.
   */
  notificationOverrides: Record<string, 'all' | 'mentions' | 'nothing'>;
  loadedNotificationOverrides: boolean;

  /**
   * Each 1:1 DM's PENDING poke: the newest poke you got there that you haven't
   * answered (lib/pendingPokes). It drives the emoji on the DM row, the bar
   * under the DM's header, the dot on its poke button, the Home tile's badge
   * and the Pokes section of Mentions.
   *
   * On servers with features.poke_state (`pokeStateEnabled`) it mirrors the
   * server: hydrated from the DM list (on every READY), kept in step by POKE
   * and POKE_STATE, cleared by answering — poking back, sending a message in
   * the DM — or dismissing; opening the DM only marks it seen. On older
   * servers it is what it always was: set by a live POKE, cleared when you
   * open the DM, and gone on a reload (a nudge, not a ledger).
   */
  pendingPokes: Record<string, PendingPoke>;
  /** READY features.poke_state: the server keeps pending pokes (above), so
      its DM list is the truth about them even when it lists none. False
      before the first READY and on older servers. How one poke is treated
      (cleared on open, dismissed locally) goes by the poke itself
      (lib/pendingPokes isLegacyPoke), which READY can't race. */
  pokeStateEnabled: boolean;

  /**
   * Relationships (friends, requests, blocks). Hydrated on connect so
   * MessageItem / ProfileCard / etc can read state.relationships
   * synchronously instead of fetching per-render. ProfileCard still
   * does a bespoke fetch when opening (cheap; matches Discord's "fresh
   * mutual friends count" behaviour) — the AppState copy is the
   * authoritative source for derived UI like blocked-message hiding.
   */
  relationships: Array<{
    type: 'friend' | 'incoming_request' | 'outgoing_request' | 'blocked';
    createdAt: string;
    user: PublicUser;
  }>;
  loadedRelationships: boolean;
  /**
   * Personal DM nicknames: { targetUserId: nickname }. Viewer-private labels
   * shown in place of a user's name in direct messages only. Hydrated once at
   * login (like relationships) and applied wherever a DM peer renders.
   */
  dmNicknames: Record<string, string>;
  /**
   * Parental-controls summary for the current user (who they supervise,
   * who supervises them, pending requests). Null until loaded. Drives
   * the supervision banner and the DM E2EE policy for supervised users.
   */
  supervision: FamilySummary | null;
  /** Bumped whenever a live parental-controls event (new flag or
      approval request) arrives, so open Family views refetch. */
  familyNudge: number;
  /**
   * Set of message ids that the user has saved (bookmarked). Used
   * by MessageItem to render the bookmark icon as filled or
   * outlined. Hydrated on initial channel load via
   * GET /users/@me/saved/members?ids=... and updated optimistically
   * when the user toggles the bookmark.
   */
  savedMessageIds: Set<string>;
  /**
   * Disappearing messages: each DM's current timer for NEW messages, in
   * seconds (null = off), keyed by channel id. Absent = not fetched yet.
   * Not on the Channel DTO, so it lives here: fetched with getDmSettings when
   * a DM is opened, kept live by DM_SETTINGS_UPDATE and by our own saves.
   * Drives the header indicator and the settings row / screen.
   */
  dmTimers: Record<string, number | null>;
  /**
   * Zekk Pets: each 1:1 DM's pet (null = none) with whether the DM may adopt
   * one and its streak, keyed by channel id. Absent = not fetched yet.
   * Fetched with getDmPet when a 1:1 DM is opened (only on a server whose
   * READY has features.zekk_pet), kept live by DM_PET_UPDATE — which carries
   * the pet alone, so the eligibility from the last fetch stays — and by our
   * own invite / accept / decline / rename answers.
   */
  dmPets: Record<string, DmPetState>;
  /** The server has Zekk Pets (READY features.zekk_pet). False before the
      first READY and on servers without them: no pet UI at all then. */
  zekkPetEnabled: boolean;
  /**
   * Disappearing messages whose countdown has started: message id →
   * `expires_at` in SERVER epoch ms (compare with serverNow(offset), never
   * the raw device clock). Fed by REST `expiresAt` and MESSAGE_EXPIRY.
   * Deliberately NOT on the message objects: MESSAGE_UPDATE and REST
   * refetches replace whole rows with DTOs that don't carry the deadline,
   * and a passed deadline is remembered for a while after the row is gone
   * so a refetch racing the server's sweep can't bring it back.
   */
  expiryDeadlines: Record<string, number>;
  /** serverTime − deviceTime (ms), from the latest MESSAGE_EXPIRY's
      `server_now`; null until one arrives. Once known it is the offset
      deadlines are compared with (see clockOffsetOf). */
  serverClockOffsetMs: number | null;
  /** The same offset from REST responses' HTTP `Date` header (SERVER_DATE),
      used until a MESSAGE_EXPIRY gives the precise one. After a reload none
      may ever come, and without this the REST `expiresAt` deadlines would be
      compared with a device clock that runs fast, which hides messages
      early. It is a lower bound, so a deadline can only fire a little late.
      null until a response with a readable `Date` arrives (until then the
      device clock is used as-is). */
  dateClockOffsetMs: number | null;
}

const initialState: State = {
  guildIds: [],
  guildsById: {},
  channelsByGuild: {},
  guildPermissions: {},
  messagesByChannel: {},
  loadedChannels: new Set(),
  onScreenChannels: new Set(),
  olderExhausted: new Set(),
  tailGapped: new Set(),
  tailFrontier: {},
  windowFront: {},
  windowEpoch: 0,
  windowSet: {},
  loadingOlder: new Set(),
  usersById: {},
  userStatusById: {},
  membersByGuild: {},
  loadedMembers: new Set(),
  emojisByGuild: {},
  stickersByGuild: {},
  stageParticipantsByChannel: {},
  rolesByGuild: {},
  eventsByGuild: {},
  eventChangeCounter: 0,
  dmChannels: [],
  loadedDMs: false,
  readStateByChannel: {},
  loadedReadStates: false,
  voiceStatesByUser: {},
  channelPinUpdateAt: {},
  notificationOverrides: {},
  loadedNotificationOverrides: false,
  pendingPokes: {},
  pokeStateEnabled: false,
  relationships: [],
  loadedRelationships: false,
  dmNicknames: {},
  supervision: null,
  familyNudge: 0,
  savedMessageIds: new Set(),
  dmTimers: {},
  dmPets: {},
  zekkPetEnabled: false,
  expiryDeadlines: {},
  serverClockOffsetMs: null,
  dateClockOffsetMs: null,
};

// ── Actions ────────────────────────────────────────────────────────────────

type Action =
  | { type: 'GUILDS_SET'; guilds: Guild[] }
  | { type: 'SUPERVISION_SET'; supervision: FamilySummary }
  | { type: 'FAMILY_NUDGE' }
  | { type: 'GUILD_UPSERT'; guild: Guild }
  | { type: 'GUILD_REMOVE'; guildId: string }
  | { type: 'CHANNELS_SET'; guildId: string; channels: Channel[]; permissions?: string }
  | { type: 'CHANNEL_UPSERT'; channel: Channel }
  | {
      type: 'CHANNEL_REORDER';
      guildId: string;
      changes: Array<{ id: string; position: number; parentId?: string | null }>;
    }
  | { type: 'CHANNEL_REMOVE'; channelId: string; guildId: string | null }
  | {
      type: 'MESSAGES_SET';
      channelId: string;
      messages: Message[];
      // loadMessages (newest window) unions any newer optimistic/live row back
      // on so a mid-flight send isn't dropped. loadMessagesAround (a jump to an
      // arbitrary OLDER window) must NOT — unioning the newest tail onto a
      // middle window creates a disjoint list with a gap. Defaults true.
      preserveNewerSurvivors?: boolean;
      /** The page is the channel's newest window (loadMessages), so the loaded
       *  rows reach the server's tail: clears the channel's tailGapped mark. */
      reachesTail?: boolean;
      /** The page refreshes the newest rows of the window held (the reconnect
       *  heal, resyncChannelWindow): rows older than the page stay before it,
       *  and so does the older history's exhausted mark. Replaced outright, a
       *  heal around the newest row kept 50 rows and threw away the history
       *  loaded above them, the rows a reader scrolled back to included. */
      keepOlder?: boolean;
      /** windowSetStamp when the page was asked for (the heal). Changed since
       *  (a jump or the present replaced the window meanwhile), the page is
       *  dropped. Checked here, where it can't change in between. */
      front?: string;
      /** The row the page was asked around (the heal): gone from the list
       *  since, the page is dropped. Rows at or below it that the page doesn't
       *  echo were deleted, the anchor itself included: none of them stays on
       *  as a newer row the page didn't reach. */
      anchorId?: string;
      /** A first load in the background (the poll's, a refocus's, a
       *  superseded jump's): dropped when the chat loaded meanwhile. */
      ifNotLoaded?: boolean;
    }
  /** The newest page fetched on a refocus (refreshChannelLatest), oldest
      first, and whether it came back full (the reducer decides whether it
      joins the rows held, and puts it in by snowflake order). */
  | { type: 'MESSAGES_TAIL_PAGE'; channelId: string; messages: Message[]; full: boolean }
  /** A fetch showed the rows from `throughId` on reach the server's newest
      message: an after-cursor page from `throughId` came back short
      (reconcileChannel), or a latest page reached back to `throughId`
      (refreshChannelLatest). Clears the channel's tailGapped mark only when
      `throughId` is its frontier — not when it is a live row above the gap,
      and not after a jump replaced the window (and the frontier) meanwhile. */
  | { type: 'TAIL_REACHED'; channelId: string; throughId: string }
  /** A full after-cursor page fetched from the frontier `from` joined the rows
      up to `to`: the frontier moves to `to`. No-op unless `from` is still the
      frontier. */
  | { type: 'TAIL_ADVANCE'; channelId: string; from: string; to: string }
  /** Catch-up rows fetched from a jump window's frontier `from`. They can be
      OLDER than a live row already appended above the gap, so they are
      inserted in snowflake order (deduped; unsent rows stay last) instead of
      appended. Dropped unless `from` is still the frontier: a resync, a jump
      or a full load that landed while the page was in flight replaced the
      window, and merging the stale page would leave an unmarked hole. */
  | { type: 'MESSAGES_MERGE'; channelId: string; messages: Message[]; from: string }
  | {
      type: 'MESSAGES_PREPEND';
      channelId: string;
      messages: Message[];
      /** windowFrontStamp when the page was asked for. Changed since, the
          window was replaced or trimmed while the page was on its way (a
          jump, the present, a resync) and the page belongs to rows that are
          gone: it is dropped. */
      front?: string;
      /** True if the server returned fewer messages than the page size,
          meaning we've reached the head of the channel. Subsequent
          scroll-up fetches are short-circuited via olderExhausted. */
      reachedHead: boolean;
    }
  | { type: 'LOADING_OLDER_BEGIN'; channelId: string }
  | { type: 'LOADING_OLDER_END'; channelId: string }
  | { type: 'MESSAGE_APPEND'; channelId: string; message: Message }
  | { type: 'MESSAGE_PATCH'; channelId: string; message: Message }
  /** Focused poll-only delta — currently fired by the server's poll
   *  expiry sweep when closed_at flips. Reducer locates the
   *  matching message and patches the poll's closedAt without
   *  touching any other message state. */
  | {
      type: 'POLL_PATCH';
      channelId: string;
      messageId: string;
      pollId: string;
      closedAt: string;
    }
  /** Replace a message's poll with a locally-computed snapshot (the
   *  voter's optimistic tallies + their own myVotes). Gateway poll
   *  broadcasts carry no per-recipient vote state, so the user's own
   *  selection must be persisted here to survive MESSAGE_PATCH
   *  resyncs. */
  | { type: 'POLL_LOCAL_REPLACE'; channelId: string; messageId: string; poll: Poll }
  | { type: 'MESSAGE_REMOVE'; channelId: string; messageId: string }
  | { type: 'MESSAGES_REMOVE_BULK'; channelId: string; messageIds: string[] }
  /**
   * Apply a delivered_at or viewed_at stamp to a batch of messages.
   * Driven by the MESSAGE_DELIVERED / MESSAGE_VIEWED gateway events
   * (which only reach the message author). The reducer walks the
   * channel's message list once and patches each matched id;
   * unknown ids are silently ignored (the message may have scrolled
   * out of the cached window — when the user scrolls back it'll
   * be refetched with the stamps already populated).
   */
  | {
      type: 'MESSAGE_RECEIPT_STAMP';
      channelId: string;
      messageIds: string[];
      field: 'deliveredAt' | 'viewedAt';
      timestamp: string;
    }
  /**
   * Replace a locally-issued optimistic message (identified by its
   * temp `localId`) with the real server-returned message. If the
   * temp id isn't found we fall back to a plain append, which keeps
   * us from dropping messages on race conditions.
   */
  | { type: 'MESSAGE_REPLACE_LOCAL'; channelId: string; localId: string; message: Message }
  /**
   * Mark a locally-issued optimistic message as failed so the bubble
   * shows the retry affordance instead of remaining "pending forever".
   */
  | { type: 'MESSAGE_MARK_FAILED'; channelId: string; localId: string }
  | { type: 'USERS_UPSERT'; users: PublicUser[] }
  /** Replace a single user in the cache. Distinct from USERS_UPSERT
      because the latter skips already-known ids (the assumption being
      that mass user upserts come from message-author backfills, where
      the cache is more authoritative than the new copy). USER_REPLACE
      is for cases — like the USER_UPDATE gateway event — where the
      incoming row is the new truth. */
  | { type: 'USER_REPLACE'; user: PublicUser }
  | { type: 'MEMBERS_SET'; guildId: string; members: GuildMember[] }
  | { type: 'MEMBER_UPSERT'; guildId: string; member: GuildMember }
  | { type: 'MEMBER_REMOVE'; guildId: string; userId: string }
  | {
      type: 'PRESENCE_PATCH';
      guildId: string;
      userId: string;
      status: 'online' | 'idle' | 'dnd' | 'offline';
    }
  | { type: 'REACTION_ADD'; channelId: string; messageId: string; userId: string; emoji: string; selfId: string | null }
  | { type: 'REACTION_REMOVE'; channelId: string; messageId: string; userId: string; emoji: string; selfId: string | null }
  | { type: 'REACTION_REMOVE_ALL'; channelId: string; messageId: string; emoji?: string }
  /** The DM list from REST. It also carries each DM's pending poke (servers
      with features.poke_state); `keepPokes` names the DMs whose pending poke
      moved while it was in flight — those keep ours (mergeDmListPokes). */
  | { type: 'DMS_SET'; channels: Channel[]; keepPokes?: readonly string[] }
  | { type: 'DM_UPSERT'; channel: Channel }
  | { type: 'DM_STREAK_SET'; channelId: string; streak: number }
  /** A DM's disappearing-messages timer (null = off), from getDmSettings,
      DM_SETTINGS_UPDATE or our own save. */
  | { type: 'DM_TIMER_SET'; channelId: string; seconds: number | null }
  /** getDmPet's answer. `keepPet`: a DM_PET_UPDATE or our own change landed
      while it was in flight, so its `pet` is older than ours — keep ours and
      take only the eligibility and streak (eligibility recomputed when ours
      is gone but the answer's wasn't). */
  | { type: 'DM_PET_STATE_SET'; channelId: string; petState: DmPetState; keepPet?: boolean }
  /** A DM's pet from DM_PET_UPDATE or our own invite / accept / decline /
      rename (null = no pet any more). */
  | { type: 'DM_PET_SET'; channelId: string; pet: PetDTO | null }
  /** READY's features.zekk_pet. (features.zekk_pet_color, from servers of
      Nov 13 – Dec 8 2026, is ignored: pets wear each viewer's own theme.) */
  | { type: 'ZEKK_PET_FEATURE_SET'; enabled: boolean }
  /** MESSAGE_EXPIRY: a read started these messages' countdowns. `receivedAt`
      is the device time the event arrived, for the server-clock offset. */
  | {
      type: 'EXPIRY_STAMP';
      expiries: Array<{ id: string; expires_at: string }>;
      serverNow: string;
      receivedAt: number;
    }
  /** A REST response's HTTP `Date` header (RestClient.onServerDate): a
      lower bound on the server-clock offset, used until a MESSAGE_EXPIRY
      gives the precise one. Dispatched just before the caller handles the
      same response, so that page's `expiresAt` is ingested with it. */
  | { type: 'SERVER_DATE'; serverMs: number; receivedAt: number }
  /** Drop every loaded message whose deadline has passed (one update across
      all channels), and forget deadlines long past. Fired by the expiry
      scheduler; a no-op (same state) when nothing is due. */
  | { type: 'MESSAGES_EXPIRE' }
  /** Reconnect READY (a fresh IDENTIFY replays nothing): forget every
      channel's loaded messages except `keep` (the open one, which the
      reconnect resyncs), so a closed chat's next open is a full
      latest-window load and its stale tail can't feed rollbackDmRecency.
      A closed chat keeps only its unsent (`local-`) rows, which that load
      carries forward. */
  | { type: 'CLOSED_CACHES_DROP'; keep: string | null }
  /** A MessageView mounted on (or left) a chat: see onScreenChannels. */
  | { type: 'CHANNEL_ON_SCREEN'; channelId: string; onScreen: boolean }
  /** The open chat's list, its reader at the bottom: keep the newest `keep`
      rows (see onScreenChannels). */
  | { type: 'MESSAGES_TRIM'; channelId: string; keep: number }
  | { type: 'VOICE_STATES_MERGE_GUILD'; guildId: string; voiceStates: VoiceState[] }
  // ── Pending pokes (lib/pendingPokes) ──
  /** READY's features.poke_state. */
  | { type: 'POKE_FEATURE_SET'; enabled: boolean }
  /** POKE from the other person: the DM's pending poke, unseen. */
  | { type: 'POKE_RECEIVED'; payload: PokeEventPayload; receivedAt: number }
  /** POKE_STATE: what the server says is pending on the DM now. */
  | { type: 'POKE_STATE_SET'; payload: PokeStatePayload }
  /** Looked at (the bar on screen, the poke history opened). */
  | { type: 'POKE_PENDING_SEEN'; channelId: string }
  /** Answered (our own poke there), or dismissed. */
  | { type: 'POKE_PENDING_REMOVE'; channelId: string }
  /** A dismiss the server refused: put it back, unless something newer came. */
  | { type: 'POKE_PENDING_RESTORE'; channelId: string; pending: PendingPoke }
  /** Our own message landed in a DM: it may answer the pending poke there
      (ownMessageAnswers). */
  | { type: 'POKE_OWN_MESSAGE'; message: Message }
  /** The DM was opened, or acked. That clears a poke from a server without
      features.poke_state, as it always did (lib/pendingPokes isLegacyPoke);
      a poke the server keeps stays until answered — opening only marks it
      seen. */
  | { type: 'POKE_LEGACY_CLEAR'; channelId: string }
  | { type: 'READ_STATES_SET'; readStates: ReadState[] }
  | { type: 'READ_STATE_UPSERT'; readState: ReadState }
  | { type: 'MENTION_INCREMENT'; channelId: string; messageId: string }
  | { type: 'VOICE_STATES_SET'; voiceStates: VoiceState[] }
  | { type: 'VOICE_STATE_UPSERT'; voiceState: VoiceState }
  | {
      /** Merge an authoritative snapshot of a single channel's voice
          states into the map. Removes any current entries whose
          channelId equals the snapshot's channelId but whose userId
          isn't in the snapshot (they left and we missed the event),
          and upserts every entry in the snapshot. Other channels'
          entries are untouched. Used after rest.joinVoice returns
          to ensure the joiner's local map matches reality. */
      type: 'VOICE_STATES_MERGE_CHANNEL';
      channelId: string;
      voiceStates: VoiceState[];
    }
  | {
      /** This device hung up `channelId` (hangUpCall): drop our own row
          now rather than when the server's echo lands. Not if that row has
          moved on to ANOTHER channel (another of our devices joined
          elsewhere, a moderator move): the hang-up isn't about it. With
          `purgeChannel` (a 1:1 DM) the partner's row goes too, as on iOS:
          left behind until their client leaves as well, it reads as an
          incoming call. With `evenIfGone` (the user's own hang-up) that
          purge runs even when our row is already gone — a cancelled join's
          rollback leave can echo back before a deferred hang-up lands, and
          the partner's row is then exactly that phantom. Eviction leaves it
          off: the server removed us, and the partner's row is theirs. */
      type: 'VOICE_SELF_LEFT';
      userId: string;
      channelId: string;
      purgeChannel: boolean;
      evenIfGone: boolean;
    }
  | { type: 'CHANNEL_PINS_BUMP'; channelId: string }
  | {
      type: 'NOTIF_OVERRIDES_SET';
      overrides: Array<{
        targetType: 'guild' | 'channel';
        targetId: string;
        level: 'all' | 'mentions' | 'nothing';
      }>;
    }
  | {
      type: 'NOTIF_OVERRIDE_SET';
      targetType: 'guild' | 'channel';
      targetId: string;
      /** null clears the override (returns to default 'all'). */
      level: 'all' | 'mentions' | 'nothing' | null;
    }
  | {
      type: 'RELATIONSHIPS_SET';
      relationships: Array<{
        type: 'friend' | 'incoming_request' | 'outgoing_request' | 'blocked';
        createdAt: string;
        user: PublicUser;
      }>;
    }
  | { type: 'DM_NICKNAMES_SET'; nicknames: Record<string, string> }
  | { type: 'DM_NICKNAME_SET'; userId: string; nickname: string | null }
  | {
      type: 'RELATIONSHIP_UPSERT';
      relationship: {
        type: 'friend' | 'incoming_request' | 'outgoing_request' | 'blocked';
        createdAt: string;
        user: PublicUser;
      };
    }
  | { type: 'RELATIONSHIP_REMOVE'; userId: string }
  | { type: 'EMOJIS_SET'; guildId: string; emojis: GuildEmoji[] }
  | { type: 'STICKERS_SET'; guildId: string; stickers: Sticker[] }
  | { type: 'STAGE_PARTICIPANTS_SET'; channelId: string; participants: StageParticipant[] }
  | { type: 'ROLES_SET'; guildId: string; roles: Role[] }
  | { type: 'ROLE_UPSERT'; guildId: string; role: Role }
  | { type: 'ROLE_REMOVE'; guildId: string; roleId: string }
  // ── Scheduled events ──────────────────────────────────────────────────
  // Full replace from a list fetch. Caller-supplied DTOs include
  // rsvpCounts + myRsvp.
  | { type: 'EVENTS_SET'; guildId: string; events: ScheduledEvent[] }
  // Create-or-update single event. Used for both REST mutation
  // responses (DTO has rsvpCounts/myRsvp) and broadcast deltas
  // (DTO omits them). Reducer merges: when fields are absent in the
  // payload, preserve the prior values rather than overwrite with
  // undefined — this is the "broadcast preserves per-recipient
  // state" rule.
  | { type: 'EVENT_UPSERT'; guildId: string; event: ScheduledEvent }
  // Remove a single event (DELETE or broadcast).
  | { type: 'EVENT_REMOVE'; guildId: string; eventId: string }
  // Local-only optimistic patch of the caller's RSVP. The next REST
  // refresh is canonical; this is just for instant UI feedback.
  | {
      type: 'EVENT_RSVP_PATCH';
      guildId: string;
      eventId: string;
      myRsvp: 'going' | 'maybe' | 'declined' | null;
      rsvpCounts: { going: number; maybe: number; declined: number };
    }
  // Saved-messages (bookmarks) — local mirror of the (user, message)
  // saves table. Populated incrementally via the savedMembership REST
  // call when a channel loads, and toggled via the per-message
  // bookmark button.
  | { type: 'SAVED_HYDRATE'; messageIds: string[] }
  | { type: 'SAVED_TOGGLE'; messageId: string; saved: boolean }
  // Wipe everything back to initialState. Dispatched when the signed-in
  // identity changes (sign-out, or switching accounts). Without it this
  // provider stays mounted across a logout and the NEXT account inherits the
  // previous one's guilds, channels, messages, member lists and read states
  // until each is individually refetched — a cross-account data leak on any
  // shared machine, and visibly wrong in the seconds before hydration lands.
  | { type: 'RESET' };

// Cap messages-per-channel to keep memory bounded: a closed chat keeps its
// newest 200 (older ones are re-fetched on scroll-up when it is opened).
export const MESSAGES_CAP = 200;

// A reconnect's heal (resyncChannelWindow): the rows the server sends after an
// `around` anchor it has (limit 50: 25 older, the anchor, 24 newer), and how
// far it pages on to the present before taking the newest page instead.
const HEAL_NEWER_HALF = 24;
const HEAL_CATCHUP_PAGE = 100;
const HEAL_CATCHUP_PAGES = 4;

/** `list` trimmed from the front to MESSAGES_CAP — unless the chat is on
    screen (onScreenChannels), where the front is what a reader scrolled up
    is reading. */
function capMessages(state: State, channelId: string, list: Message[]): Message[] {
  if (list.length <= MESSAGES_CAP || state.onScreenChannels.has(channelId)) return list;
  return list.slice(list.length - MESSAGES_CAP);
}

/** Which window a channel's oldest rows belong to (State.windowFront): an
    older page asked for under one stamp borders the list only while the
    stamp holds. */
export function windowFrontStamp(state: State, channelId: string): string {
  return `${state.windowEpoch}:${state.windowFront[channelId] ?? 0}`;
}

/** Which window a channel holds, replaced outright (State.windowSet). */
export function windowSetStamp(state: State, channelId: string): string {
  return `${state.windowEpoch}:${state.windowSet[channelId] ?? 0}`;
}

function bumpWindowFront(front: Record<string, number>, channelId: string): Record<string, number> {
  return { ...front, [channelId]: (front[channelId] ?? 0) + 1 };
}

/** olderExhausted once `channelId`'s list has had its oldest rows dropped
    (`trimmed`): its head is no longer the conversation's, and scrolling up
    must page them back in. Left set, the reader could never get back past
    the trim to the start of the conversation. */
function exhaustedAfterTrim(state: State, channelId: string, trimmed: boolean): Set<string> {
  if (!trimmed || !state.olderExhausted.has(channelId)) return state.olderExhausted;
  const next = new Set(state.olderExhausted);
  next.delete(channelId);
  return next;
}

/**
 * Pull user objects out of an iterable of messages and insert them into
 * usersById. The same author is referenced from many messages — Object
 * spread short-circuits when nothing changes, but we explicitly check for
 * absence to avoid creating new state objects on no-op upserts.
 */
function upsertUsersFromMessages(state: State, messages: Iterable<Message>): State {
  let usersById: Record<string, PublicUser> | null = null;
  for (const m of messages) {
    if (!m.author) continue;
    if (state.usersById[m.author.id]) continue;
    if (!usersById) usersById = { ...state.usersById };
    usersById[m.author.id] = m.author;
  }
  return usersById ? { ...state, usersById } : state;
}

/**
 * Keep a DM channel's `lastMessageId` current when a message lands. The
 * server-loaded value is a point-in-time snapshot and was never bumped
 * on subsequent messages, so the DM list couldn't sort by recency and
 * unread could miss post-load messages. We only touch DM channels (guild
 * channels manage their own order), skip non-numeric ids (optimistic
 * `local-…` placeholders), and only ever move the id FORWARD. Returns
 * the same array reference when nothing changes so React bails cheaply.
 */
function bumpDmRecency(
  channels: Channel[],
  channelId: string,
  messageId: string,
): Channel[] {
  if (!/^\d+$/.test(messageId)) return channels;
  const idx = channels.findIndex((c) => c.id === channelId);
  if (idx === -1) return channels;
  const ch = channels[idx]!;
  if (
    ch.lastMessageId &&
    /^\d+$/.test(ch.lastMessageId) &&
    BigInt(ch.lastMessageId) >= BigInt(messageId)
  ) {
    return channels;
  }
  const next = channels.slice();
  next[idx] = { ...ch, lastMessageId: messageId };
  return next;
}

/**
 * The one move back bumpDmRecency never makes: when the row a DM's
 * `lastMessageId` points at leaves the loaded list (deleted, or past its
 * disappearing deadline), fall back to the newest row still loaded — what
 * the server's own rollback (rollbackChannelWatermark) stores, which nothing
 * tells clients about. Otherwise the DM reads unread against a message no
 * one can load, and opening it acks nothing (the newest row is already
 * read). In a group DM with a timer that's every member who wasn't the
 * first reader. Only when that row WAS loaded: then the list holds the tail
 * (a reconnect READY drops closed chats' server rows, CLOSED_CACHES_DROP, so
 * none that missed the gap is left), so its newest remaining row is the new one;
 * otherwise (or with no server row left) the id stays, and MessageView's
 * stale-tail ack clears it on open (lib/readAck). Pet notices are skipped:
 * they never set the watermark, here or on the server, so a notice newer than
 * the removed row must not become it (the DM would read unread for both
 * people). With only notices left the id stays. Same array reference when
 * nothing changes.
 */
export function rollbackDmRecency(
  channels: Channel[],
  channelId: string,
  before: Message[],
  after: Message[],
  tailGapped: Set<string>,
): Channel[] {
  // The loaded rows may not reach the tail (a jump window): the newest loaded
  // row isn't the server's watermark, so leave lastMessageId on the removed id
  // (the dot stays; the open's stale-tail probe clears it).
  if (tailGapped.has(channelId)) return channels;
  const idx = channels.findIndex((c) => c.id === channelId);
  if (idx === -1) return channels;
  const ch = channels[idx]!;
  const gone = ch.lastMessageId;
  if (!gone || !/^\d+$/.test(gone)) return channels;
  if (!before.some((m) => m.id === gone) || after.some((m) => m.id === gone)) return channels;
  let newest: bigint | null = null;
  let newestId: string | null = null;
  for (const m of after) {
    if (!/^\d+$/.test(m.id) || isPetNotice(m)) continue;
    const n = BigInt(m.id);
    if (newest === null || n > newest) {
      newest = n;
      newestId = m.id;
    }
  }
  if (newest === null || newestId === null || newest >= BigInt(gone)) return channels;
  const next = channels.slice();
  next[idx] = { ...ch, lastMessageId: newestId };
  return next;
}

/**
 * Same forward-only lastMessageId bump for GUILD channels. Without this, a
 * guild channel's lastMessageId was a point-in-time snapshot from the last
 * channels fetch: the unread dot neither appeared live when a message arrived
 * in a background channel, nor reliably cleared after reading (the auto-ack
 * acks the newest LOADED id; a stale-but-higher snapshot elsewhere could
 * out-compare it). Returns the same map reference when nothing changes.
 */
function bumpGuildRecency(
  channelsByGuild: Record<string, Channel[]>,
  channelId: string,
  messageId: string,
): Record<string, Channel[]> {
  if (!/^\d+$/.test(messageId)) return channelsByGuild;
  for (const [gid, list] of Object.entries(channelsByGuild)) {
    const idx = list.findIndex((c) => c.id === channelId);
    if (idx === -1) continue;
    const ch = list[idx]!;
    if (
      ch.lastMessageId &&
      /^\d+$/.test(ch.lastMessageId) &&
      BigInt(ch.lastMessageId) >= BigInt(messageId)
    ) {
      return channelsByGuild;
    }
    const nextList = list.slice();
    nextList[idx] = { ...ch, lastMessageId: messageId };
    return { ...channelsByGuild, [gid]: nextList };
  }
  return channelsByGuild;
}

/**
 * A page of server rows in snowflake order, oldest first (a new array). For
 * pages fed to MESSAGE_APPEND, which adds each row at the end: in this order
 * they land where they belong whichever way the server returned them.
 */
export function oldestFirst<T extends { id: string }>(messages: readonly T[]): T[] {
  const key = (m: T): bigint | null => (/^\d+$/.test(m.id) ? BigInt(m.id) : null);
  return messages
    .map((m) => ({ m, k: key(m) }))
    .sort((a, b) => {
      // Server rows always carry a snowflake; anything else keeps its place
      // after them.
      if (a.k === null || b.k === null) return a.k === null ? (b.k === null ? 0 : 1) : -1;
      return a.k < b.k ? -1 : a.k > b.k ? 1 : 0;
    })
    .map((x) => x.m);
}

/**
 * Where a fetched page of `limit` joins the loaded rows to the server's tail
 * (TAIL_REACHED's `throughId`), or null when it doesn't. `anchor` is the
 * newest row held before the fetch. An `after: anchor` page that comes back
 * short leaves nothing newer; the latest page is the tail, and joins the held
 * rows when it is the whole channel (short) or reaches back to the anchor. A
 * full page that doesn't leaves a gap.
 */
export function tailJoinedAt(
  anchor: string | null,
  page: ReadonlyArray<{ id: string }>,
  limit: number,
): string | null {
  if (!anchor) return null;
  if (page.length < limit) return anchor;
  const n = BigInt(anchor);
  return page.some((m) => /^\d+$/.test(m.id) && BigInt(m.id) <= n) ? anchor : null;
}

/**
 * The cursor a reconcile of `channelId` should page `after`. Normally the
 * newest held row; while the channel is tail-gapped and its frontier isn't
 * that row (a live row landed above the gap, the frontier row was removed, or
 * a resync moved the newest row on), the frontier — so the pages fill the gap
 * and the mark clears once they reach the tail. The frontier is a plain
 * cursor id: the server pages after a removed snowflake just the same.
 */
export function reconcileCursor(
  state: Pick<State, 'tailGapped' | 'tailFrontier'>,
  channelId: string,
  newest: string,
): { after: string; fromFrontier: boolean } {
  const frontier = state.tailGapped.has(channelId) ? state.tailFrontier[channelId] : undefined;
  return frontier && frontier !== newest
    ? { after: frontier, fromFrontier: true }
    : { after: newest, fromFrontier: false };
}

function applyReactionDelta(
  reactions: ReactionAggregate[],
  emoji: string,
  delta: 1 | -1,
  meChange: boolean | null,
): ReactionAggregate[] {
  const idx = reactions.findIndex((r) => r.emoji === emoji);
  if (idx === -1) {
    if (delta < 0) return reactions; // removing nothing — ignore
    return [...reactions, { emoji, count: 1, me: meChange === true }];
  }
  const existing = reactions[idx]!;
  // Idempotency guard for self-reactions:
  //   ADD with meChange=true and existing.me already true → no-op
  //   REMOVE with meChange=false and existing.me already false → no-op
  // Without this, the optimistic update from clicking a reaction +
  // the matching gateway MESSAGE_REACTION_ADD event both fired
  // their own +1, briefly rendering as TWO of the same emoji
  // before a reconciliation corrected it. Same idea for the
  // remove path.
  if (delta === 1 && meChange === true && existing.me) {
    return reactions;
  }
  if (delta === -1 && meChange === false && !existing.me) {
    return reactions;
  }
  const nextCount = existing.count + delta;
  if (nextCount <= 0) {
    return reactions.filter((_, i) => i !== idx);
  }
  const next: ReactionAggregate = {
    emoji,
    count: nextCount,
    me: meChange === null ? existing.me : meChange,
  };
  return reactions.map((r, i) => (i === idx ? next : r));
}

/** The server-clock offset deadlines are compared with (lib/disappearing
    effectiveOffset): MESSAGE_EXPIRY's once known, else the HTTP Date
    header's lower bound, else null. */
const selectExpiryDeadlines = (state: State): State['expiryDeadlines'] => state.expiryDeadlines;

function clockOffsetOf(state: State): number | null {
  return effectiveOffset(state.serverClockOffsetMs, state.dateClockOffsetMs);
}

/**
 * Disappearing messages on ingest (REST pages, reconciles, live appends):
 * record any `expiresAt` the rows carry, then return them minus the ones
 * already past their deadline — a reload, an around-window jump or a
 * reconcile racing the server's sweep must not resurrect a disappeared
 * message. `kept` is the same array when nothing was dropped.
 */
function ingestExpiry(state: State, incoming: Message[]): { state: State; kept: Message[] } {
  const deadlines = harvestDeadlines(state.expiryDeadlines, incoming);
  const kept = dropExpired(incoming, deadlines, serverNow(clockOffsetOf(state)));
  return {
    state: deadlines === state.expiryDeadlines ? state : { ...state, expiryDeadlines: deadlines },
    kept,
  };
}

function reducer(state: State, action: Action): State {
  switch (action.type) {
    case 'RESET':
      // An older page on its way from before lands nowhere (windowFrontStamp).
      return { ...initialState, windowEpoch: state.windowEpoch + 1 };
    case 'GUILDS_SET': {
      const guildsById: Record<string, Guild> = {};
      for (const g of action.guilds) guildsById[g.id] = g;
      return { ...state, guildIds: action.guilds.map((g) => g.id), guildsById };
    }
    case 'GUILD_UPSERT': {
      const isNew = !state.guildsById[action.guild.id];
      return {
        ...state,
        guildIds: isNew ? [...state.guildIds, action.guild.id] : state.guildIds,
        guildsById: { ...state.guildsById, [action.guild.id]: action.guild },
      };
    }
    case 'GUILD_REMOVE': {
      if (!state.guildsById[action.guildId]) return state;
      const { [action.guildId]: _drop, ...remaining } = state.guildsById;
      void _drop;

      // Capture the channel ids that belonged to the removed guild
      // BEFORE deleting the channelsByGuild entry — we need them to
      // scrub every channel-keyed slice of state (messages, read
      // state, paginator flags).
      const removedChannels = state.channelsByGuild[action.guildId] ?? [];
      const removedChannelIds = new Set(removedChannels.map((c) => c.id));

      const channelsByGuild = { ...state.channelsByGuild };
      delete channelsByGuild[action.guildId];
      const guildPermissions = { ...state.guildPermissions };
      delete guildPermissions[action.guildId];
      const membersByGuild = { ...state.membersByGuild };
      delete membersByGuild[action.guildId];
      const emojisByGuild = { ...state.emojisByGuild };
      delete emojisByGuild[action.guildId];

      // Drop the guild's role list. Roles are guild-scoped, so when
      // the user loses access to the guild the roles are useless.
      let rolesByGuild = state.rolesByGuild;
      if (rolesByGuild[action.guildId]) {
        const { [action.guildId]: _r, ...rest } = rolesByGuild;
        void _r;
        rolesByGuild = rest;
      }

      // Sticker + scheduled-event lists and the member-loaded flag are
      // guild-scoped too — drop them so they don't leak after the guild goes.
      let stickersByGuild = state.stickersByGuild;
      if (stickersByGuild[action.guildId]) {
        const { [action.guildId]: _s, ...rest } = stickersByGuild;
        void _s;
        stickersByGuild = rest;
      }
      let eventsByGuild = state.eventsByGuild;
      if (eventsByGuild[action.guildId]) {
        const { [action.guildId]: _e, ...rest } = eventsByGuild;
        void _e;
        eventsByGuild = rest;
      }
      let loadedMembers = state.loadedMembers;
      if (loadedMembers.has(action.guildId)) {
        const next = new Set(loadedMembers);
        next.delete(action.guildId);
        loadedMembers = next;
      }

      // Scrub channel-keyed slices. Only allocate new refs when there's
      // something to drop — most channel-keyed entries belong to other
      // guilds or DMs and shouldn't be touched.
      let messagesByChannel = state.messagesByChannel;
      let readStateByChannel = state.readStateByChannel;
      let loadingOlder = state.loadingOlder;
      let olderExhausted = state.olderExhausted;
      let loadedChannels = state.loadedChannels;
      let stageParticipantsByChannel = state.stageParticipantsByChannel;
      let channelPinUpdateAt = state.channelPinUpdateAt;
      if (removedChannelIds.size > 0) {
        // messagesByChannel + readStateByChannel: filter out removed
        // channels from the dict.
        let msgChanged = false;
        const nextMsg: Record<string, typeof messagesByChannel[string]> = {};
        for (const [cid, msgs] of Object.entries(messagesByChannel)) {
          if (removedChannelIds.has(cid)) {
            msgChanged = true;
          } else {
            nextMsg[cid] = msgs;
          }
        }
        if (msgChanged) messagesByChannel = nextMsg;

        let readChanged = false;
        const nextRead: Record<string, typeof readStateByChannel[string]> = {};
        for (const [cid, rs] of Object.entries(readStateByChannel)) {
          if (removedChannelIds.has(cid)) {
            readChanged = true;
          } else {
            nextRead[cid] = rs;
          }
        }
        if (readChanged) readStateByChannel = nextRead;

        // loadingOlder + olderExhausted are Sets. Only rebuild when at
        // least one removed channel is present (avoids spurious Set
        // identity changes that would invalidate downstream memoization).
        let loadingChanged = false;
        for (const cid of removedChannelIds) {
          if (loadingOlder.has(cid)) {
            loadingChanged = true;
            break;
          }
        }
        if (loadingChanged) {
          const next = new Set(loadingOlder);
          for (const cid of removedChannelIds) next.delete(cid);
          loadingOlder = next;
        }

        let exhaustedChanged = false;
        for (const cid of removedChannelIds) {
          if (olderExhausted.has(cid)) {
            exhaustedChanged = true;
            break;
          }
        }
        if (exhaustedChanged) {
          const next = new Set(olderExhausted);
          for (const cid of removedChannelIds) next.delete(cid);
          olderExhausted = next;
        }

        // loadedChannels (Set of channel ids).
        let loadedChChanged = false;
        for (const cid of removedChannelIds) {
          if (loadedChannels.has(cid)) {
            loadedChChanged = true;
            break;
          }
        }
        if (loadedChChanged) {
          const next = new Set(loadedChannels);
          for (const cid of removedChannelIds) next.delete(cid);
          loadedChannels = next;
        }

        // stageParticipantsByChannel + channelPinUpdateAt (channel-keyed dicts).
        let stageChanged = false;
        const nextStage: Record<string, (typeof stageParticipantsByChannel)[string]> = {};
        for (const [cid, v] of Object.entries(stageParticipantsByChannel)) {
          if (removedChannelIds.has(cid)) stageChanged = true;
          else nextStage[cid] = v;
        }
        if (stageChanged) stageParticipantsByChannel = nextStage;

        let pinChanged = false;
        const nextPin: Record<string, number> = {};
        for (const [cid, v] of Object.entries(channelPinUpdateAt)) {
          if (removedChannelIds.has(cid)) pinChanged = true;
          else nextPin[cid] = v;
        }
        if (pinChanged) channelPinUpdateAt = nextPin;
      }

      return {
        ...state,
        guildIds: state.guildIds.filter((id) => id !== action.guildId),
        guildsById: remaining,
        channelsByGuild,
        guildPermissions,
        membersByGuild,
        emojisByGuild,
        rolesByGuild,
        stickersByGuild,
        eventsByGuild,
        loadedMembers,
        messagesByChannel,
        readStateByChannel,
        loadingOlder,
        olderExhausted,
        loadedChannels,
        stageParticipantsByChannel,
        channelPinUpdateAt,
      };
    }

    case 'CHANNELS_SET':
      return {
        ...state,
        channelsByGuild: { ...state.channelsByGuild, [action.guildId]: action.channels },
        guildPermissions: { ...state.guildPermissions, [action.guildId]: action.permissions ?? '0' },
      };
    case 'CHANNEL_UPSERT': {
      const guildId = action.channel.guildId;
      if (!guildId) return state; // DM channels handled separately later
      const existing = state.channelsByGuild[guildId];
      // A server that wasn't opened yet: its list is loaded whole then, which a
      // list of this one channel would prevent.
      if (!existing) return state;
      return {
        ...state,
        channelsByGuild: { ...state.channelsByGuild, [guildId]: withChannel(existing, action.channel) },
      };
    }
    case 'CHANNEL_REORDER': {
      // Optimistic patch from a drag-and-drop. Each change adjusts
      // a single channel's position (and optionally parentId); we
      // merge in place. Render layer sorts by position so the rail
      // re-orders on the next render. Channels not mentioned in
      // changes stay untouched. The matching gateway CHANNEL_UPDATE
      // events that arrive moments later are idempotent — they
      // overwrite each row with the same values, no flicker.
      const existing = state.channelsByGuild[action.guildId];
      if (!existing) return state;
      return {
        ...state,
        channelsByGuild: { ...state.channelsByGuild, [action.guildId]: withOrder(existing, action.changes) },
      };
    }
    case 'CHANNEL_REMOVE': {
      // Guild channels live in channelsByGuild; DMs live in dmChannels.
      // Decide which list to filter based on which one currently has
      // the channel — falling back on the explicit guildId if present.
      // We also drop any local read-state for the removed channel so
      // the unread cache doesn't grow indefinitely as channels come
      // and go.
      if (action.guildId) {
        const existing = state.channelsByGuild[action.guildId];
        if (!existing) return state;
        // Scrub every per-channel cache for the removed channel — the guild
        // path previously only updated channelsByGuild and leaked the rest
        // (messages, read state, paginator flags, stage participants, pin
        // timestamps, loaded flag), same as the DM path below already does.
        const cid = action.channelId;
        const nextMessages = { ...state.messagesByChannel };
        delete nextMessages[cid];
        const nextRead = { ...state.readStateByChannel };
        delete nextRead[cid];
        const nextStage = { ...state.stageParticipantsByChannel };
        delete nextStage[cid];
        const nextPin = { ...state.channelPinUpdateAt };
        delete nextPin[cid];
        const loadedChannels = new Set(state.loadedChannels);
        loadedChannels.delete(cid);
        const loadingOlder = new Set(state.loadingOlder);
        loadingOlder.delete(cid);
        const olderExhausted = new Set(state.olderExhausted);
        olderExhausted.delete(cid);
        return {
          ...state,
          channelsByGuild: {
            ...state.channelsByGuild,
            [action.guildId]: existing.filter((c) => c.id !== cid),
          },
          messagesByChannel: nextMessages,
          readStateByChannel: nextRead,
          stageParticipantsByChannel: nextStage,
          channelPinUpdateAt: nextPin,
          loadedChannels,
          loadingOlder,
          olderExhausted,
        };
      }
      // DM channel — purge from dmChannels and from any per-channel
      // caches so navigating away leaves no dangling state behind.
      const nextDm = state.dmChannels.filter((c) => c.id !== action.channelId);
      if (nextDm.length === state.dmChannels.length) return state;
      const nextMessages = { ...state.messagesByChannel };
      delete nextMessages[action.channelId];
      const nextRead = { ...state.readStateByChannel };
      delete nextRead[action.channelId];
      const loadedChannels = new Set(state.loadedChannels);
      loadedChannels.delete(action.channelId);
      let dmTimers = state.dmTimers;
      if (action.channelId in dmTimers) {
        dmTimers = { ...dmTimers };
        delete dmTimers[action.channelId];
      }
      let dmPets = state.dmPets;
      if (action.channelId in dmPets) {
        dmPets = { ...dmPets };
        delete dmPets[action.channelId];
      }
      return {
        ...state,
        dmChannels: nextDm,
        messagesByChannel: nextMessages,
        readStateByChannel: nextRead,
        loadedChannels,
        dmTimers,
        dmPets,
        // A closed DM's poke can't be answered there any more (the server
        // drops it from pending too).
        pendingPokes: withoutPoke(state.pendingPokes, action.channelId),
      };
    }

    case 'MESSAGES_SET': {
      // A heal's page for a window replaced since it was asked for, or whose
      // anchor row is gone, and a background first load for a chat loaded
      // meanwhile: dropped (see the action's fields).
      if (action.front !== undefined && windowSetStamp(state, action.channelId) !== action.front) return state;
      if (
        action.anchorId !== undefined &&
        !(state.messagesByChannel[action.channelId] ?? []).some((m) => m.id === action.anchorId)
      ) {
        return state;
      }
      if (action.ifNotLoaded && state.loadedChannels.has(action.channelId)) return state;
      // Disappearing messages: record the page's deadlines (REST
      // `expiresAt`); rows already past theirs are dropped from the merged
      // list below.
      const deadlines = harvestDeadlines(state.expiryDeadlines, action.messages);
      const loaded = new Set(state.loadedChannels);
      loaded.add(action.channelId);
      // Reset older-exhausted on full re-fetch — if the user re-enters
      // a channel, the head may have moved (this is rare but cheap). Not on a
      // heal (keepOlder): the history above the page stays as it was.
      const exhausted = new Set(state.olderExhausted);
      if (!action.keepOlder) exhausted.delete(action.channelId);
      // Preserve live rows that arrived via MESSAGE_APPEND while this REST
      // fetch was in flight: a message posted AFTER the fetch's snapshot but
      // BEFORE its response lands isn't in `action.messages`, and a blind
      // replace would drop it (invisible until the next reconcile poll). Union
      // any existing row STRICTLY NEWER than the newest fetched row (by numeric
      // snowflake, deduped) back onto the tail. Optimistic `local-` rows are
      // carried separately below.
      const fetched = action.messages;
      let maxFetched = 0n;
      let minFetched: bigint | null = null;
      for (const m of fetched) {
        if (/^\d+$/.test(m.id)) {
          const n = BigInt(m.id);
          if (n > maxFetched) maxFetched = n;
          if (minFetched === null || n < minFetched) minFetched = n;
        }
      }
      const fetchedIds = new Set(fetched.map((m) => m.id));
      const prior = state.messagesByChannel[action.channelId] ?? [];
      // A heal's page covers the newest rows held; the rows above it are the
      // reader's loaded history, kept as they are (contiguous with the page:
      // its older half is the rows just before its anchor). Rows inside the
      // page's span it doesn't echo were deleted meanwhile, and go.
      const older =
        action.keepOlder && minFetched !== null
          ? prior.filter((m) => /^\d+$/.test(m.id) && !fetchedIds.has(m.id) && BigInt(m.id) < minFetched!)
          : [];
      const keepSurvivors = action.preserveNewerSurvivors ?? true;
      // A heal's page reaches its anchor: a row at or below it that the page
      // doesn't echo was deleted, the anchor included (the server leaves a
      // deleted anchor out, and with nothing newer the page stops short of
      // it — kept as a 'newer' row, a message unsent during the outage stayed).
      let survivorFloor = maxFetched;
      if (action.anchorId !== undefined && /^\d+$/.test(action.anchorId) && BigInt(action.anchorId) > survivorFloor) {
        survivorFloor = BigInt(action.anchorId);
      }
      const survivors = keepSurvivors
        ? prior.filter(
            (m) => /^\d+$/.test(m.id) && !fetchedIds.has(m.id) && BigInt(m.id) > survivorFloor,
          )
        : [];
      // Unsent rows (`local-`) the page doesn't echo ride along after it too,
      // so a mid-flight send or a failed bubble and its Retry survive a full
      // load — a jump window (a reply quote, a search hit) included. Unlike a
      // survivor, an unsent row is in no page the server could hand back:
      // dropped here, an upload's bubble (its progress and ×) and a failed
      // send's Retry were gone for good, even once the newest page was back,
      // while the upload ran on. At the end of a jump window it sits where
      // MESSAGE_APPEND puts live rows on one, and MESSAGE_REPLACE_LOCAL swaps
      // it in place when the send lands.
      const unsent = prior.filter(
        (m) => m.id.startsWith('local-') && !fetched.some((f) => f.id === m.id || f.nonce === m.id),
      );
      const tail = unsent.length > 0 ? [...survivors, ...unsent] : survivors;
      const page = older.length > 0 ? [...older, ...fetched] : fetched;
      const merged = dropExpired(
        tail.length > 0 ? [...page, ...tail] : page,
        deadlines,
        serverNow(clockOffsetOf(state)),
      );
      // A jump window may stop short of the tail; the newest window reaches it.
      // The jump window's newest row is the frontier later pages join from.
      let tailGapped = state.tailGapped;
      let tailFrontier = state.tailFrontier;
      if (!keepSurvivors) {
        if (!tailGapped.has(action.channelId)) {
          tailGapped = new Set(tailGapped);
          tailGapped.add(action.channelId);
        }
        const front = maxFetched > 0n ? maxFetched.toString() : null;
        if (front !== (tailFrontier[action.channelId] ?? null)) {
          tailFrontier = { ...tailFrontier };
          if (front) tailFrontier[action.channelId] = front;
          else delete tailFrontier[action.channelId];
        }
      } else if (action.reachesTail && tailGapped.has(action.channelId)) {
        tailGapped = new Set(tailGapped);
        tailGapped.delete(action.channelId);
      } else if (tailGapped.has(action.channelId) && maxFetched > 0n) {
        // A page on the newest row (a resync) in a jump window: its newest row
        // is the frontier now when the page reaches the old frontier, the rows
        // from there up being one contiguous slice. A heal keeps the rows below
        // its page (keepOlder), the jump window's among them: a page wholly
        // above the gap leaves the gap where it was, still marked, for the
        // frontier's pages to fill. Moved up anyway, the rows in between went
        // missing with nothing to mark them (the next poll found the frontier
        // at the tail and cleared the mark).
        // A gap with no frontier (a jump whose window came back empty) has no
        // place to keep: the page is the one contiguous slice there is.
        const cur = tailFrontier[action.channelId];
        const reaches =
          !action.keepOlder || cur === undefined || (minFetched !== null && minFetched <= BigInt(cur));
        if (reaches && (!cur || BigInt(cur) < maxFetched)) {
          tailFrontier = { ...tailFrontier, [action.channelId]: maxFetched.toString() };
        }
      }
      const next: State = {
        ...state,
        messagesByChannel: { ...state.messagesByChannel, [action.channelId]: merged },
        loadedChannels: loaded,
        olderExhausted: exhausted,
        tailGapped,
        tailFrontier,
        windowFront: bumpWindowFront(state.windowFront, action.channelId),
        windowSet: bumpWindowFront(state.windowSet, action.channelId),
        expiryDeadlines: deadlines,
      };
      return upsertUsersFromMessages(next, merged);
    }
    case 'MESSAGES_TAIL_PAGE': {
      // The newest page, on a refocus. It joins the rows held when its oldest
      // row is one of them (the page runs on unbroken from there), reaches
      // below all of them, or came back short (the channel has no more). A
      // live row that landed past rows never fetched is no join: counted as
      // one, the page went in above a hole nothing marked, and the poll pages
      // on from the newest row, so the messages between were missing for good
      // (a reconnect's heal keeps the rows above its page rather than wiping
      // them). A full page that doesn't join, in a chat that isn't a jump
      // window, replaces the window, as a first load's newest page would. A
      // jump window's gap is marked (its frontier): the page goes in above
      // it, and fills it where it reaches back that far.
      const existing = state.messagesByChannel[action.channelId] ?? [];
      const held = new Set<string>();
      let oldestHeld: bigint | null = null;
      for (const m of existing) {
        if (/^\d+$/.test(m.id)) {
          held.add(m.id);
          const n = BigInt(m.id);
          if (oldestHeld === null || n < oldestHeld) oldestHeld = n;
        }
      }
      let oldestPage: Message | null = null;
      for (const m of action.messages) {
        if (/^\d+$/.test(m.id) && (oldestPage === null || BigInt(m.id) < BigInt(oldestPage.id))) oldestPage = m;
      }
      if (oldestPage === null) return state;
      const joins =
        !action.full ||
        oldestHeld === null ||
        held.has(oldestPage.id) ||
        BigInt(oldestPage.id) < oldestHeld;
      if (!joins && !state.tailGapped.has(action.channelId)) {
        return reducer(state, {
          type: 'MESSAGES_SET',
          channelId: action.channelId,
          messages: action.messages,
          reachesTail: true,
        });
      }
      // In by snowflake order, as MESSAGES_MERGE puts a gap's pages in:
      // appended, the rows older than a live row (the gap's, a short jump
      // window's own neighbours) went in after it, out of order for good.
      // Only rows newer than the oldest held: nothing goes in above the
      // reader's history (older rows come with the next older page).
      const ingest = ingestExpiry(state, action.messages);
      const base = ingest.state;
      const fresh = ingest.kept.filter(
        (m) => /^\d+$/.test(m.id) && !held.has(m.id) && (oldestHeld === null || BigInt(m.id) > oldestHeld),
      );
      if (fresh.length === 0) return base;
      const list = base.messagesByChannel[action.channelId] ?? [];
      // oldestFirst is stable and keeps non-snowflake (unsent) rows last.
      // Sorted whole, so a send confirmed in place (MESSAGE_REPLACE_LOCAL)
      // above rows older than it is put back in order. Its unsent rows go
      // to the end: the list doesn't take one already there for a send of
      // the reader's (MessageView isOwnSendGoingIn). Put in among the rows
      // instead, a bubble that then confirmed in place made every later page
      // older than it go in above it, out of order for good.
      const sorted = oldestFirst([...list, ...fresh]);
      const capped = capMessages(base, action.channelId, sorted);
      // Zekk Pet notices don't count (see MESSAGE_APPEND).
      const newestFresh = newestConfirmedId(fresh.filter((m) => !isPetNotice(m)));
      const next: State = {
        ...base,
        messagesByChannel: { ...base.messagesByChannel, [action.channelId]: capped },
        olderExhausted: exhaustedAfterTrim(base, action.channelId, capped.length < sorted.length),
        windowFront:
          capped.length < sorted.length ? bumpWindowFront(base.windowFront, action.channelId) : base.windowFront,
        dmChannels: newestFresh ? bumpDmRecency(base.dmChannels, action.channelId, newestFresh) : base.dmChannels,
        channelsByGuild: newestFresh
          ? bumpGuildRecency(base.channelsByGuild, action.channelId, newestFresh)
          : base.channelsByGuild,
      };
      return upsertUsersFromMessages(next, fresh);
    }
    case 'TAIL_REACHED': {
      if (!state.tailGapped.has(action.channelId)) return state;
      // Only a fetch that joins the FRONTIER to the tail proves the newest
      // loaded rows are contiguous with it. A live row appended above the gap
      // isn't the frontier, and a jump that replaced the window meanwhile set
      // a new one: both keep the mark.
      if (state.tailFrontier[action.channelId] !== action.throughId) return state;
      const tailGapped = new Set(state.tailGapped);
      tailGapped.delete(action.channelId);
      return { ...state, tailGapped };
    }
    case 'TAIL_ADVANCE': {
      if (!state.tailGapped.has(action.channelId)) return state;
      if (state.tailFrontier[action.channelId] !== action.from) return state;
      if (!/^\d+$/.test(action.to) || BigInt(action.to) <= BigInt(action.from)) return state;
      return { ...state, tailFrontier: { ...state.tailFrontier, [action.channelId]: action.to } };
    }
    case 'MESSAGES_MERGE': {
      // Only a page fetched from the CURRENT frontier joins the window.
      if (!state.tailGapped.has(action.channelId)) return state;
      if (state.tailFrontier[action.channelId] !== action.from) return state;
      // Record the page's deadlines and skip rows already past theirs, as
      // MESSAGE_APPEND does; then insert what isn't held by snowflake order.
      const ingest = ingestExpiry(state, action.messages);
      const base = ingest.state;
      const existing = base.messagesByChannel[action.channelId] ?? [];
      const have = new Set(existing.map((m) => m.id));
      const fresh = ingest.kept.filter((m) => /^\d+$/.test(m.id) && !have.has(m.id));
      if (fresh.length === 0) return base;
      // oldestFirst is stable and keeps non-snowflake (unsent) rows last
      // (see MESSAGES_TAIL_PAGE: sorted whole, never put in among the rows).
      const sorted = oldestFirst([...existing, ...fresh]);
      const capped = capMessages(base, action.channelId, sorted);
      // Zekk Pet notices don't count (see MESSAGE_APPEND).
      const newestFresh = newestConfirmedId(fresh.filter((m) => !isPetNotice(m)));
      const next: State = {
        ...base,
        messagesByChannel: { ...base.messagesByChannel, [action.channelId]: capped },
        olderExhausted: exhaustedAfterTrim(base, action.channelId, capped.length < sorted.length),
        windowFront:
          capped.length < sorted.length ? bumpWindowFront(base.windowFront, action.channelId) : base.windowFront,
        dmChannels: newestFresh ? bumpDmRecency(base.dmChannels, action.channelId, newestFresh) : base.dmChannels,
        channelsByGuild: newestFresh
          ? bumpGuildRecency(base.channelsByGuild, action.channelId, newestFresh)
          : base.channelsByGuild,
      };
      return upsertUsersFromMessages(next, fresh);
    }
    case 'MESSAGES_PREPEND': {
      // Fetched for a window that has since been replaced: prepended here it
      // would join rows it doesn't border, a hole nothing marks or fills.
      if (
        action.front !== undefined &&
        (windowFrontStamp(state, action.channelId) !== action.front ||
          !state.messagesByChannel[action.channelId]?.length)
      ) {
        return state;
      }
      // Disappearing messages: record the page's deadlines, skip expired rows.
      const ingest = ingestExpiry(state, action.messages);
      const base = ingest.state;
      const existing = base.messagesByChannel[action.channelId] ?? [];
      // Drop ids that are already present — re-entry races + WebSocket
      // races could make the same id show up twice. The Set keeps the
      // dedupe at O(1) per check.
      const seen = new Set(existing.map((m) => m.id));
      const fresh = ingest.kept.filter((m) => !seen.has(m.id));
      // Prepend in the order we got them (already chronological by the
      // time the loader hands them off).
      const merged = [...fresh, ...existing];
      const exhausted = new Set(base.olderExhausted);
      if (action.reachedHead) exhausted.add(action.channelId);
      const next: State = {
        ...base,
        messagesByChannel: { ...base.messagesByChannel, [action.channelId]: merged },
        olderExhausted: exhausted,
      };
      return upsertUsersFromMessages(next, fresh);
    }
    case 'LOADING_OLDER_BEGIN': {
      if (state.loadingOlder.has(action.channelId)) return state;
      const s = new Set(state.loadingOlder);
      s.add(action.channelId);
      return { ...state, loadingOlder: s };
    }
    case 'LOADING_OLDER_END': {
      if (!state.loadingOlder.has(action.channelId)) return state;
      const s = new Set(state.loadingOlder);
      s.delete(action.channelId);
      return { ...state, loadingOlder: s };
    }
    case 'MESSAGE_APPEND': {
      // Disappearing messages: a reconcile / latest-window refetch re-sends
      // rows we hold (or held), now with `expiresAt` — record it even for a
      // duplicate, and never (re-)add a row that's already past it.
      const ingest = ingestExpiry(state, [action.message]);
      if (ingest.kept.length === 0) return ingest.state;
      const base = ingest.state;
      const existing = base.messagesByChannel[action.channelId] ?? [];
      // A Zekk Pet notice is added but moves no recency: the server leaves
      // channels.last_message_id alone for them (they never make the DM
      // unread or reorder the DM list), so a bump here would light a dot and
      // jump the DM to the top until the next reload put it back.
      const recency = !isPetNotice(action.message);
      // Reconcile a gateway echo with our own optimistic placeholder.
      // The sender's MESSAGE_CREATE carries the `nonce` we sent (the
      // placeholder's local id). If it matches a placeholder we have,
      // replace IN PLACE — otherwise the echo (real id) and the
      // placeholder (local id) would both render until the REST 201
      // lands, which is the brief duplicate "ghost" the user sees.
      // Only a `local-` row by the echo's own author: the nonce reaches
      // every member and anyone can send any nonce, so one naming a real
      // message (or someone else's placeholder) must never replace it.
      const nonce = action.message.nonce;
      const author = action.message.authorId;
      if (nonce && author) {
        const phIdx = existing.findIndex(
          (m) => m.id === nonce && m.id.startsWith('local-') && m.authorId === author,
        );
        if (phIdx !== -1) {
          // Guard against the real id also being present already.
          const dupIdx = existing.findIndex((m) => m.id === action.message.id);
          const replaced = existing.slice();
          replaced[phIdx] = action.message;
          const cleaned =
            dupIdx !== -1 && dupIdx !== phIdx
              ? replaced.filter((_, i) => i !== dupIdx)
              : replaced;
          const next: State = {
            ...base,
            messagesByChannel: {
              ...base.messagesByChannel,
              [action.channelId]: cleaned,
            },
            dmChannels: recency
              ? bumpDmRecency(base.dmChannels, action.channelId, action.message.id)
              : base.dmChannels,
            channelsByGuild: recency
              ? bumpGuildRecency(base.channelsByGuild, action.channelId, action.message.id)
              : base.channelsByGuild,
          };
          return upsertUsersFromMessages(next, [action.message]);
        }
      }
      // Drop dupes — REST optimism + gateway echo can both feed the same id.
      // (`base`, not `state`: keep a deadline the duplicate brought along.)
      if (existing.some((m) => m.id === action.message.id)) return base;
      const nextList = [...existing, action.message];
      // Cap from the front so we keep the newest tail (not on screen).
      const capped = capMessages(base, action.channelId, nextList);
      const next: State = {
        ...base,
        messagesByChannel: { ...base.messagesByChannel, [action.channelId]: capped },
        olderExhausted: exhaustedAfterTrim(base, action.channelId, capped.length < nextList.length),
        windowFront:
          capped.length < nextList.length ? bumpWindowFront(base.windowFront, action.channelId) : base.windowFront,
        dmChannels: recency ? bumpDmRecency(base.dmChannels, action.channelId, action.message.id) : base.dmChannels,
        channelsByGuild: recency
          ? bumpGuildRecency(base.channelsByGuild, action.channelId, action.message.id)
          : base.channelsByGuild,
      };
      return upsertUsersFromMessages(next, [action.message]);
    }
    case 'MESSAGE_PATCH': {
      const existing = state.messagesByChannel[action.channelId];
      if (!existing) return state;
      const idx = existing.findIndex((m) => m.id === action.message.id);
      if (idx === -1) return state;
      // Gateway MESSAGE_UPDATE fans ONE DTO to every channel member, so it
      // cannot carry per-recipient state: poll.myVotes arrives empty and
      // reactions[].me arrives false for everyone. Preserve what this
      // client already knows about the current user (REST hydration,
      // reaction events, and POLL_LOCAL_REPLACE are the per-self truth).
      const prev = existing[idx];
      let merged = action.message;
      if (merged.poll && prev.poll && merged.poll.id === prev.poll.id && prev.poll.myVotes.length > 0) {
        merged = { ...merged, poll: { ...merged.poll, myVotes: prev.poll.myVotes } };
      }
      if (merged.reactions?.length && prev.reactions?.length) {
        const mine = new Set(prev.reactions.filter((r) => r.me).map((r) => r.emoji));
        if (mine.size > 0) {
          merged = {
            ...merged,
            reactions: merged.reactions.map((r) => (mine.has(r.emoji) && !r.me ? { ...r, me: true } : r)),
          };
        }
      }
      const nextList = existing.slice();
      nextList[idx] = merged;
      const next: State = {
        ...state,
        messagesByChannel: {
          ...state.messagesByChannel,
          [action.channelId]: nextList,
        },
      };
      return upsertUsersFromMessages(next, [merged]);
    }
    case 'POLL_LOCAL_REPLACE': {
      const existing = state.messagesByChannel[action.channelId];
      if (!existing) return state;
      const idx = existing.findIndex((m) => m.id === action.messageId);
      if (idx === -1) return state;
      const msg = existing[idx];
      if (!msg.poll || msg.poll.id !== action.poll.id) return state;
      const nextList = existing.slice();
      nextList[idx] = { ...msg, poll: action.poll };
      return {
        ...state,
        messagesByChannel: {
          ...state.messagesByChannel,
          [action.channelId]: nextList,
        },
      };
    }
    case 'POLL_PATCH': {
      // Focused poll-only patch — locate the message and patch the
      // poll subtree's closedAt without touching anything else.
      // If the channel/message/poll isn't in our local cache (user
      // hasn't scrolled here, or the message was pruned by the
      // ring buffer), the action is a no-op — the next message
      // load will pick up the canonical state.
      const existing = state.messagesByChannel[action.channelId];
      if (!existing) return state;
      const idx = existing.findIndex((m) => m.id === action.messageId);
      if (idx === -1) return state;
      const msg = existing[idx];
      if (!msg.poll || msg.poll.id !== action.pollId) return state;
      const patched: Message = {
        ...msg,
        poll: {
          ...msg.poll,
          closedAt: action.closedAt,
        },
      };
      const nextList = existing.slice();
      nextList[idx] = patched;
      return {
        ...state,
        messagesByChannel: {
          ...state.messagesByChannel,
          [action.channelId]: nextList,
        },
      };
    }
    case 'MESSAGE_REMOVE': {
      const existing = state.messagesByChannel[action.channelId];
      if (!existing) return state;
      // No churn for an id we don't hold: every disappearing message hidden
      // locally at its deadline still gets the sweep's MESSAGE_DELETE a few
      // seconds later, which would otherwise re-render the whole channel.
      if (!existing.some((m) => m.id === action.messageId)) return state;
      const kept = existing.filter((m) => m.id !== action.messageId);
      return {
        ...state,
        messagesByChannel: {
          ...state.messagesByChannel,
          [action.channelId]: kept,
        },
        dmChannels: rollbackDmRecency(state.dmChannels, action.channelId, existing, kept, state.tailGapped),
      };
    }
    case 'MESSAGES_REMOVE_BULK': {
      // Channel purge / bulk-mod-delete from the gateway. Strip the
      // listed ids from the channel's message list in one pass.
      const existing = state.messagesByChannel[action.channelId];
      if (!existing) return state;
      const drop = new Set(action.messageIds);
      const next = existing.filter((m) => !drop.has(m.id));
      if (next.length === existing.length) return state;
      return {
        ...state,
        messagesByChannel: {
          ...state.messagesByChannel,
          [action.channelId]: next,
        },
        dmChannels: rollbackDmRecency(state.dmChannels, action.channelId, existing, next, state.tailGapped),
      };
    }
    case 'MESSAGE_RECEIPT_STAMP': {
      // Apply Sent → Delivered / Read stamps from the gateway. We
      // walk the channel's message list once and patch each matched
      // id; ids we don't know about (scrolled out of the window)
      // are silently skipped. The field+timestamp pair lets us reuse
      // this reducer for both event types.
      const existing = state.messagesByChannel[action.channelId];
      if (!existing) return state;
      const ids = new Set(action.messageIds);
      let changed = false;
      const updated = existing.map((m) => {
        if (!ids.has(m.id)) return m;
        // Monotonic: never overwrite a populated stamp with the same
        // event firing twice. The server's UPDATE has the same
        // monotonic guard but the client's local-optimistic state
        // could already carry a stamp from a prior reducer tick.
        const current = m[action.field];
        if (current) return m;
        changed = true;
        return { ...m, [action.field]: action.timestamp };
      });
      if (!changed) return state;
      return {
        ...state,
        messagesByChannel: {
          ...state.messagesByChannel,
          [action.channelId]: updated,
        },
      };
    }
    case 'MESSAGE_REPLACE_LOCAL': {
      const existing = state.messagesByChannel[action.channelId];
      if (!existing) {
        // No list for this channel — fall back to append.
        return {
          ...state,
          messagesByChannel: { ...state.messagesByChannel, [action.channelId]: [action.message] },
        };
      }
      // If the gateway echo already arrived first (server's MESSAGE_CREATE
      // beat our REST 201 response), the real message is already in the
      // list at its correct position. Just remove the temp placeholder —
      // the dedup-by-id logic in MESSAGE_APPEND has already handled the
      // real one (placing it in the correct slot relative to any other
      // messages that arrived around the same time).
      const localIdx = existing.findIndex((m) => m.id === action.localId);
      const realAlreadyPresent = existing.some((m) => m.id === action.message.id);
      let next: Message[];
      if (localIdx === -1) {
        // Placeholder not found (already removed by something else, or
        // the channel state was reset mid-send). Append the real
        // message at the tail unless it's already in.
        next = realAlreadyPresent ? existing : [...existing, action.message];
      } else if (realAlreadyPresent) {
        // Real one already landed via gateway echo — drop the
        // placeholder and let the real one stay wherever the APPEND
        // path put it.
        next = existing.filter((m) => m.id !== action.localId);
      } else {
        // Replace IN PLACE at the placeholder's index. The previous
        // implementation did filter + concat-to-end, which placed the
        // real message AFTER any other messages that had arrived
        // between the optimistic-insert and the REST response. That
        // contradicted snowflake-id ordering: the user's own message
        // would appear after messages created later than it on the
        // server, and a refetch would reshuffle. In-place replacement
        // keeps the user's message visually anchored where they
        // pressed send, and the rest of the array (later arrivals
        // already appended after the placeholder) stays in the
        // correct relative order.
        next = existing.slice();
        next[localIdx] = action.message;
      }
      const nextState: State = {
        ...state,
        messagesByChannel: { ...state.messagesByChannel, [action.channelId]: next },
        dmChannels: bumpDmRecency(state.dmChannels, action.channelId, action.message.id),
      };
      return upsertUsersFromMessages(nextState, [action.message]);
    }
    case 'MESSAGE_MARK_FAILED': {
      const existing = state.messagesByChannel[action.channelId];
      if (!existing) return state;
      const next = existing.map((m) =>
        m.id === action.localId ? { ...m, pending: false, failed: true } : m,
      );
      return {
        ...state,
        messagesByChannel: { ...state.messagesByChannel, [action.channelId]: next },
      };
    }

    case 'USERS_UPSERT': {
      let usersById: Record<string, PublicUser> | null = null;
      for (const u of action.users) {
        if (state.usersById[u.id]) continue;
        if (!usersById) usersById = { ...state.usersById };
        usersById[u.id] = u;
      }
      return usersById ? { ...state, usersById } : state;
    }

    case 'USER_REPLACE': {
      // The incoming row is the new truth for what it carries. What it
      // doesn't (a tag, a bot badge, a staff colour) stays. It goes into every
      // copy of the person that something is drawn from, because the file
      // behind the old picture is gone by now: member rows, the rows of the
      // open chats, the DM list and header, the friends.
      const { id } = action.user;
      const follow = (user: PublicUser, to: Partial<PublicUser> = action.user): PublicUser =>
        (Object.keys(to) as Array<keyof PublicUser>).every((f) => user[f] === to[f]) ? user : { ...user, ...to };
      // The dots there have an event of their own, PRESENCE_UPDATE.
      const { status: _status, ...look } = action.user;
      void _status;
      const known = state.usersById[id];
      const user = known ? follow(known) : action.user;
      const next = {
        usersById: user === known ? state.usersById : { ...state.usersById, [id]: user },
        membersByGuild: changeLists(state.membersByGuild, (m) => {
          const to = m.userId === id ? follow(m.user) : m.user;
          return to === m.user ? m : { ...m, user: to };
        }),
        messagesByChannel: changeLists(state.messagesByChannel, (m) => {
          const to = m.author?.id === id ? follow(m.author, look) : m.author;
          return to === m.author ? m : { ...m, author: to };
        }),
        dmChannels: changeEach(state.dmChannels, (c) => {
          const to = c.recipients && changeEach(c.recipients, (r) => (r.id === id ? follow(r, look) : r));
          return to === c.recipients ? c : { ...c, recipients: to };
        }),
        relationships: changeEach(state.relationships, (r) => {
          const to = r.user.id === id ? follow(r.user, look) : r.user;
          return to === r.user ? r : { ...r, user: to };
        }),
      };
      // Nothing new: no consumer has to render again.
      const same = (Object.keys(next) as Array<keyof typeof next>).every((k) => next[k] === state[k]);
      return same ? state : { ...state, ...next };
    }

    case 'MEMBERS_SET': {
      const loaded = new Set(state.loadedMembers);
      loaded.add(action.guildId);
      // Pull users out into the cache while we're at it.
      let usersById: Record<string, PublicUser> | null = null;
      for (const m of action.members) {
        if (state.usersById[m.user.id]) continue;
        if (!usersById) usersById = { ...state.usersById };
        usersById[m.user.id] = m.user;
      }
      return {
        ...state,
        membersByGuild: { ...state.membersByGuild, [action.guildId]: action.members },
        loadedMembers: loaded,
        usersById: usersById ?? state.usersById,
      };
    }
    case 'MEMBER_UPSERT': {
      const list = state.membersByGuild[action.guildId];
      if (!list) return state; // member list not loaded — gateway events have nowhere to land yet
      const idx = list.findIndex((m) => m.userId === action.member.userId);
      const nextList = idx === -1 ? [...list, action.member] : list.map((m, i) => (i === idx ? action.member : m));
      const usersById = state.usersById[action.member.user.id]
        ? state.usersById
        : { ...state.usersById, [action.member.user.id]: action.member.user };
      return {
        ...state,
        membersByGuild: { ...state.membersByGuild, [action.guildId]: nextList },
        usersById,
      };
    }
    case 'MEMBER_REMOVE': {
      const list = state.membersByGuild[action.guildId];
      if (!list) return state;
      // Short-circuit when the user isn't in our cached list. Without
      // this, .filter() returns an identical-content but fresh-identity
      // array that invalidates every consumer of membersByGuild — for
      // no actual change. Common on remove events for users we hadn't
      // loaded yet (guild member panel never opened).
      if (!list.some((m) => m.userId === action.userId)) return state;
      return {
        ...state,
        membersByGuild: {
          ...state.membersByGuild,
          [action.guildId]: list.filter((m) => m.userId !== action.userId),
        },
      };
    }
    case 'PRESENCE_PATCH': {
      // Patch a single member's status without touching anything else
      // about the row. We also update the parallel `usersById` map so any
      // other render path that resolves users from there sees the new
      // status. If the target isn't a member (transient race), no-op.
      //
      // Early bail when the patch has nothing to land on: presence
      // events fan out per-guild and we receive them for any guild we
      // belong to, but we only hold cached data for guilds the user
      // has actually opened. For guilds we haven't loaded members for
      // AND a user we don't already have in usersById, the work below
      // would allocate two fresh top-level objects and trigger every
      // useAppState consumer to re-render — for a state mutation that
      // wouldn't be visible anywhere. Returning state preserves the
      // reference and React skips the re-render entirely.
      const list = state.membersByGuild[action.guildId];
      const cachedUser = state.usersById[action.userId];

      // The Friends tab renders its status dots from
      // relationships[].user.status — a copy that, despite the doc comment
      // on userStatusById claiming this reducer patches it, was in fact only
      // ever written by a full listRelationships() refetch. Patch it here too
      // so a live presence event moves the Friends-tab dot in lock-step with
      // the member-list and DM dots (it previously froze at the last list
      // fetch until a reconnect — a cross-surface presence split-brain).
      // Computed up front so it still lands when the member/usersById
      // fast-paths below bail out: a friend may be in no loaded guild and not
      // in usersById, yet still visible in the Friends tab. Resolves to the
      // same array reference when nothing matches, so unrelated presence
      // events don't re-render Friends consumers.
      const relIdx = state.relationships.findIndex((r) => r.user.id === action.userId);
      const relPrev = relIdx !== -1 ? state.relationships[relIdx]! : null;
      // DELIBERATELY NOT stamping lastSeenAt locally when a friend flips to
      // offline. An earlier version did, reasoning that a one-shot stamp "can't
      // be used to infer that an invisible user is still connected". That
      // reasoning is wrong, and the bug it hides is subtle:
      //
      // Going Invisible is broadcast as `offline`, identical on the wire to a
      // real disconnect. But the SERVER only advances last_seen_at on a genuine
      // disconnect — never for someone going invisible (that guard is the whole
      // point). So the local stamp makes the two cases diverge on the next
      // fetch:
      //
      //   real disconnect → "just now",  refetch → still "just now"
      //   went Invisible  → "just now",  refetch → snaps back to "5h ago"
      //
      // A last-seen time that jumps BACKWARDS is a reliable tell for "they went
      // invisible and are online right now" — exactly what Invisible hides.
      // Rendering a slightly stale value until the next listRelationships() is
      // the correct trade. Android reached the same conclusion independently.
      const relationships =
        relPrev !== null && relPrev.user.status !== action.status
          ? state.relationships.map((r, i) =>
              i === relIdx
                ? {
                    ...r,
                    user: {
                      ...r.user,
                      status: action.status,
                    },
                  }
                : r,
            )
          : state.relationships;

      if (!list && !cachedUser) {
        // Neither a loaded member list nor a cached identity — but a DM partner
        // you share this guild with (whose member list you never opened and
        // whose messages you never loaded) is in NEITHER map, yet the DM-list
        // dot still needs updating. Same for a friend in no loaded guild. Try
        // both patches; each returns the SAME ref when nothing matched, so we
        // keep the cheap reference-preserving bail for the common case.
        const dmChannels = patchDmRecipientStatus(state.dmChannels, action.userId, action.status);
        if (dmChannels === state.dmChannels && relationships === state.relationships) return state;
        return { ...state, dmChannels, relationships };
      }

      // Single findIndex serves both the early-bail check AND the
      // splice below — the previous code walked the list twice (once
      // in find, once in map) for the common path.
      const memberIdx = list
        ? list.findIndex((m) => m.userId === action.userId)
        : -1;

      // Also bail when the status is already what the patch says. The
      // server re-broadcasts presence on every IDENTIFY (to heal stale
      // member-list state across reconnects), so we get a flood of
      // redundant "user X is still online" updates that previously
      // re-allocated state for no reason. The cached-status check reads
      // the parallel userStatusById slice (below) rather than
      // usersById[x].status — presence no longer writes into usersById,
      // so its embedded status is not a reliable "current" value.
      const statusMatches =
        cachedUser === undefined || state.userStatusById[action.userId] === action.status;
      const memberStatusMatches =
        memberIdx === -1 || list![memberIdx]!.user.status === action.status;
      if (statusMatches && memberStatusMatches) {
        // The member row + status slice are already current, but the
        // relationships / DM-recipient copies might not be — don't drop those
        // patches just because the member-list view is up to date.
        const dmChannels = patchDmRecipientStatus(state.dmChannels, action.userId, action.status);
        if (dmChannels === state.dmChannels && relationships === state.relationships) return state;
        return { ...state, dmChannels, relationships };
      }

      // Write presence into a SEPARATE slice, never into usersById.
      // usersById holds identity (name/avatar/tag) and is subscribed to
      // wholesale by every visible MessageItem to resolve mention names
      // (MessageItem.tsx:111, fed into its renderCtx useMemo dep at
      // MessageItem.tsx:298). Spreading it on a status-only change would
      // flip that map's reference and re-render every message row in the
      // open channel on ANY cached user's online/idle/dnd transition —
      // work that changes nothing MessageItem renders. Rendered status
      // dots come from membersByGuild / dmChannels / relationships, which
      // this reducer patches directly (below), so identity stays stable.
      const userStatusById =
        cachedUser && state.userStatusById[action.userId] !== action.status
          ? { ...state.userStatusById, [action.userId]: action.status }
          : state.userStatusById;

      // No member entry to patch — just write back the status slice (or
      // skip it if it didn't change either). Previously this branch
      // fell through and allocated a fresh-but-identical member list,
      // spuriously invalidating every consumer of membersByGuild.
      if (memberIdx === -1) {
        // Still patch DM recipients — the DM list's status dots read
        // channel.recipients[*].status, which nothing else updates.
        // Without this, a DM partner's dot froze at whatever the list
        // fetch returned (the web-side twin of the iOS stale-pin bug).
        const dmChannels = patchDmRecipientStatus(state.dmChannels, action.userId, action.status);
        if (
          userStatusById === state.userStatusById &&
          dmChannels === state.dmChannels &&
          relationships === state.relationships
        )
          return state;
        return { ...state, userStatusById, dmChannels, relationships };
      }

      // Splice in place — O(1) work instead of .map's O(n) callback
      // invocation across the whole member list. For a 1000-member
      // guild that's the difference between iterating 1000 rows on
      // every presence change vs touching just the one that changed.
      const nextList = list!.slice();
      const m = nextList[memberIdx]!;
      nextList[memberIdx] = { ...m, user: { ...m.user, status: action.status } };
      return {
        ...state,
        membersByGuild: { ...state.membersByGuild, [action.guildId]: nextList },
        userStatusById,
        dmChannels: patchDmRecipientStatus(state.dmChannels, action.userId, action.status),
        relationships,
      };
    }

    case 'REACTION_ADD':
    case 'REACTION_REMOVE': {
      const existing = state.messagesByChannel[action.channelId];
      if (!existing) return state;
      // findIndex + slice update beats .map() on the hot path. For a
      // 200-message scrollback, .map() runs 200 comparison callbacks
      // and rebuilds the array from scratch on every reaction. With
      // findIndex we touch each ref once at slice time (pointer copy)
      // and do exactly one object replacement. Same React semantics
      // (new array identity), much less wasted work.
      const idx = existing.findIndex((m) => m.id === action.messageId);
      if (idx === -1) return state;
      const isSelf = action.selfId !== null && action.userId === action.selfId;
      const meChange = isSelf ? action.type === 'REACTION_ADD' : null;
      const delta = action.type === 'REACTION_ADD' ? 1 : -1;
      const target = existing[idx]!;
      const nextList = existing.slice();
      nextList[idx] = {
        ...target,
        reactions: applyReactionDelta(target.reactions, action.emoji, delta, meChange),
      };
      return {
        ...state,
        messagesByChannel: {
          ...state.messagesByChannel,
          [action.channelId]: nextList,
        },
      };
    }
    case 'REACTION_REMOVE_ALL': {
      const existing = state.messagesByChannel[action.channelId];
      if (!existing) return state;
      const idx = existing.findIndex((m) => m.id === action.messageId);
      if (idx === -1) return state;
      const target = existing[idx]!;
      const nextList = existing.slice();
      nextList[idx] = {
        ...target,
        reactions:
          action.emoji === undefined
            ? []
            : target.reactions.filter((r) => r.emoji !== action.emoji),
      };
      return {
        ...state,
        messagesByChannel: {
          ...state.messagesByChannel,
          [action.channelId]: nextList,
        },
      };
    }

    case 'DMS_SET': {
      const pendingPokes = mergeDmListPokes(
        state.pendingPokes,
        action.channels,
        new Set(action.keepPokes ?? []),
        state.pokeStateEnabled,
      );
      return { ...state, dmChannels: action.channels, loadedDMs: true, pendingPokes };
    }
    case 'DM_UPSERT': {
      const idx = state.dmChannels.findIndex((c) => c.id === action.channel.id);
      // The gateway Channel DTO never carries `streak` (REST-only), so a
      // wholesale replace would wipe a loaded streak on any unrelated
      // CHANNEL_UPDATE (e.g. E2EE toggle). Preserve the existing value.
      const merged =
        idx === -1
          ? action.channel
          : { ...action.channel, streak: action.channel.streak ?? state.dmChannels[idx].streak };
      const next =
        idx === -1
          ? // New DM goes to the top — most-recent-first ordering
            [merged, ...state.dmChannels]
          : state.dmChannels.map((c) => (c.id === action.channel.id ? merged : c));
      return { ...state, dmChannels: next };
    }
    case 'DM_STREAK_SET': {
      const idx = state.dmChannels.findIndex((c) => c.id === action.channelId);
      if (idx === -1) return state;
      const next = state.dmChannels.slice();
      next[idx] = { ...next[idx], streak: action.streak };
      return { ...state, dmChannels: next };
    }
    case 'DM_TIMER_SET': {
      const prev = state.dmTimers[action.channelId];
      if (prev === action.seconds) return state; // includes null === null
      return { ...state, dmTimers: { ...state.dmTimers, [action.channelId]: action.seconds } };
    }
    case 'DM_PET_STATE_SET': {
      const prev = state.dmPets[action.channelId];
      let next = action.keepPet && prev ? { ...action.petState, pet: prev.pet } : action.petState;
      // The pet went away while the fetch was in flight (cancelled, expired,
      // ran away), but the answer still saw it — and the server says "not
      // eligible" whenever a pet exists. Work it out as the server would for
      // no pet, from the answer's live streak and gate; otherwise the Adopt
      // bar stays hidden and nothing refetches (the pet-gone refetch only
      // runs for a DM that had already loaded).
      if (next !== action.petState && next.pet === null && action.petState.pet !== null) {
        const { streak, minStreak, canAct } = action.petState;
        next = { ...next, eligible: canAct !== false && streak >= minStreak };
      }
      return { ...state, dmPets: { ...state.dmPets, [action.channelId]: next } };
    }
    case 'DM_PET_SET': {
      // Not fetched yet: whether the DM may adopt is unknown until getDmPet
      // answers, so assume not (no banner) rather than guess. An invite is
      // only ever sent on a streak of at least the minimum, so take that for
      // one until the fetch says otherwise (Accept doesn't flash "keep a
      // streak going" while the DM opens).
      const prev = state.dmPets[action.channelId] ?? {
        pet: null,
        eligible: false,
        streak: action.pet?.status === 'invited' ? PET_MIN_STREAK : 0,
        minStreak: PET_MIN_STREAK,
      };
      return { ...state, dmPets: { ...state.dmPets, [action.channelId]: { ...prev, pet: action.pet } } };
    }
    case 'ZEKK_PET_FEATURE_SET':
      return state.zekkPetEnabled === action.enabled ? state : { ...state, zekkPetEnabled: action.enabled };
    case 'EXPIRY_STAMP': {
      // Ids we don't hold are recorded too: a message scrolled out of the
      // window (or loaded later) is still known to be counting down.
      const offset = serverOffsetFrom(action.serverNow, action.receivedAt) ?? state.serverClockOffsetMs;
      const entries: Array<[string, number]> = [];
      for (const e of action.expiries) {
        const at = parseServerTime(e.expires_at);
        if (at !== null) entries.push([e.id, at]);
      }
      const expiryDeadlines = mergeDeadlines(state.expiryDeadlines, entries);
      if (expiryDeadlines === state.expiryDeadlines && offset === state.serverClockOffsetMs) return state;
      // Removing what's already due is the scheduler's job (it re-runs
      // whenever these deadlines change), so there's one removal path.
      return { ...state, expiryDeadlines, serverClockOffsetMs: offset };
    }
    case 'SERVER_DATE': {
      // MESSAGE_EXPIRY's offset wins once known; then this one goes unused
      // and isn't worth a re-render.
      if (state.serverClockOffsetMs !== null) return state;
      const sample = dateHeaderOffset(action.serverMs, action.receivedAt);
      if (sample === null) return state;
      const dateClockOffsetMs = nextDateOffset(state.dateClockOffsetMs, sample);
      if (dateClockOffsetMs === state.dateClockOffsetMs) return state;
      return { ...state, dateClockOffsetMs };
    }
    case 'MESSAGES_EXPIRE': {
      const deadlines = state.expiryDeadlines;
      if (Object.keys(deadlines).length === 0) return state;
      const now = serverNow(clockOffsetOf(state));
      let messagesByChannel = state.messagesByChannel;
      let dmChannels = state.dmChannels;
      for (const cid in state.messagesByChannel) {
        const list = state.messagesByChannel[cid]!;
        const kept = dropExpired(list, deadlines, now);
        if (kept !== list) {
          if (messagesByChannel === state.messagesByChannel) messagesByChannel = { ...messagesByChannel };
          messagesByChannel[cid] = kept;
          dmChannels = rollbackDmRecency(dmChannels, cid, list, kept, state.tailGapped);
        }
      }
      const expiryDeadlines = pruneDeadlines(deadlines, now);
      if (messagesByChannel === state.messagesByChannel && expiryDeadlines === deadlines) return state;
      return { ...state, messagesByChannel, expiryDeadlines, dmChannels };
    }
    case 'MESSAGES_TRIM': {
      // Never while an older page is on its way: it would go in above rows
      // that no longer reach it, leaving a hole.
      if (state.loadingOlder.has(action.channelId)) return state;
      const list = state.messagesByChannel[action.channelId];
      if (!list || list.length <= action.keep) return state;
      return {
        ...state,
        messagesByChannel: { ...state.messagesByChannel, [action.channelId]: list.slice(list.length - action.keep) },
        olderExhausted: exhaustedAfterTrim(state, action.channelId, true),
        windowFront: bumpWindowFront(state.windowFront, action.channelId),
      };
    }
    case 'CHANNEL_ON_SCREEN': {
      const has = state.onScreenChannels.has(action.channelId);
      if (has === action.onScreen) return state;
      const onScreenChannels = new Set(state.onScreenChannels);
      if (action.onScreen) onScreenChannels.add(action.channelId);
      else onScreenChannels.delete(action.channelId);
      return { ...state, onScreenChannels };
    }
    case 'CLOSED_CACHES_DROP': {
      // A closed chat's list can stop short of the server's tail after the
      // gap; a live row appended to it and then removed would roll the DM's
      // lastMessageId back past unread messages. With no server rows cached,
      // a live row builds a list of its own and the rollback has nothing
      // older to fall back to. A closed chat keeps only its unsent (`local-`)
      // rows, so the failed bubble and its retry survive; the next open's
      // latest-window load carries them forward (MESSAGES_SET). Only
      // allocate new refs when something is dropped.
      const drop = (cid: string) => cid !== action.keep;
      const without = (set: Set<string>) =>
        [...set].some(drop) ? new Set([...set].filter((cid) => !drop(cid))) : set;
      let messagesByChannel = state.messagesByChannel;
      let windowFront = state.windowFront;
      let windowSet = state.windowSet;
      for (const cid in state.messagesByChannel) {
        if (!drop(cid)) continue;
        const list = state.messagesByChannel[cid]!;
        const unsent = list.filter((m) => m.id.startsWith('local-'));
        if (unsent.length > 0 && unsent.length === list.length) continue;
        if (messagesByChannel === state.messagesByChannel) messagesByChannel = { ...messagesByChannel };
        if (unsent.length > 0) messagesByChannel[cid] = unsent;
        else delete messagesByChannel[cid];
        windowFront = bumpWindowFront(windowFront, cid);
        windowSet = bumpWindowFront(windowSet, cid);
      }
      const loadedChannels = without(state.loadedChannels);
      const olderExhausted = without(state.olderExhausted);
      const loadingOlder = without(state.loadingOlder);
      const tailGapped = without(state.tailGapped);
      if (
        messagesByChannel === state.messagesByChannel &&
        loadedChannels === state.loadedChannels &&
        olderExhausted === state.olderExhausted &&
        loadingOlder === state.loadingOlder &&
        tailGapped === state.tailGapped
      ) {
        return state;
      }
      return {
        ...state,
        messagesByChannel,
        loadedChannels,
        olderExhausted,
        loadingOlder,
        tailGapped,
        windowFront,
        windowSet,
      };
    }

    // ── Pending pokes. Each helper returns the same map when nothing
    //    changed, and so does the reducer: no churn for the rows reading it.
    case 'POKE_FEATURE_SET':
      return state.pokeStateEnabled === action.enabled ? state : { ...state, pokeStateEnabled: action.enabled };
    case 'POKE_RECEIVED': {
      const pendingPokes = withPokeEvent(state.pendingPokes, action.payload, action.receivedAt);
      return pendingPokes === state.pendingPokes ? state : { ...state, pendingPokes };
    }
    case 'POKE_STATE_SET': {
      const pendingPokes = withPokeState(state.pendingPokes, action.payload);
      return pendingPokes === state.pendingPokes ? state : { ...state, pendingPokes };
    }
    case 'POKE_PENDING_SEEN': {
      const pendingPokes = withPokeSeen(state.pendingPokes, action.channelId);
      return pendingPokes === state.pendingPokes ? state : { ...state, pendingPokes };
    }
    case 'POKE_PENDING_REMOVE': {
      const pendingPokes = withoutPoke(state.pendingPokes, action.channelId);
      return pendingPokes === state.pendingPokes ? state : { ...state, pendingPokes };
    }
    case 'POKE_PENDING_RESTORE':
      if (state.pendingPokes[action.channelId]) return state;
      return { ...state, pendingPokes: { ...state.pendingPokes, [action.channelId]: action.pending } };
    case 'POKE_OWN_MESSAGE': {
      const cid = action.message.channelId;
      if (!ownMessageAnswers(state.pendingPokes[cid], action.message)) return state;
      return { ...state, pendingPokes: withoutPoke(state.pendingPokes, cid) };
    }
    case 'POKE_LEGACY_CLEAR': {
      // Only a poke the server doesn't keep: one from a live POKE with no id,
      // i.e. from a server older than features.poke_state. Keyed on the poke,
      // not on READY's flag, which can land after the DM opens (a page
      // loaded straight into it) — a kept poke must survive that.
      if (!isLegacyPoke(state.pendingPokes[action.channelId])) return state;
      return { ...state, pendingPokes: withoutPoke(state.pendingPokes, action.channelId) };
    }

    case 'READ_STATES_SET': {
      const map: Record<string, ReadState> = {};
      for (const rs of action.readStates) map[rs.channelId] = rs;
      return { ...state, readStateByChannel: map, loadedReadStates: true };
    }

    case 'READ_STATE_UPSERT': {
      const existing = state.readStateByChannel[action.readState.channelId];
      // Same monotonicity guard as the server: refuse backwards moves on
      // lastMessageId. Compare numerically (snowflakes are monotonic but
      // they're strings on the wire — bigint comparison is the safe path).
      // Guard with a digit-only check first: optimistic placeholder ids
      // (`local-...`) would crash BigInt() with InvalidBigIntSyntax. They
      // shouldn't reach here because callers filter, but a runtime safety
      // net is cheap and surface-area-bounded — silently drop the update
      // rather than crash the dispatch chain.
      //
      // A marker equal to ours is taken whole, count included: the server
      // lowers mention_count without moving the marker (the sweep removing
      // an unread @mention that disappeared because another member read it
      // first, "Clear all mentions") and says so with a CHANNEL_ACK carrying
      // the marker we already have. That includes no marker at all — a
      // mention in a channel never acked — which is null on both sides.
      const looksNumeric = (s: string | null | undefined): s is string =>
        typeof s === 'string' && /^\d+$/.test(s);
      if (action.readState.lastMessageId === null) {
        // No marker is behind any marker of ours.
        if (existing?.lastMessageId) return state;
      } else if (!looksNumeric(action.readState.lastMessageId)) {
        return state;
      } else if (existing && existing.lastMessageId && looksNumeric(existing.lastMessageId)) {
        if (BigInt(action.readState.lastMessageId) < BigInt(existing.lastMessageId)) {
          // Backwards — keep existing marker AND existing count.
          // The server (see services/readStates.ts) preserves
          // mention_count when the marker doesn't advance, so an
          // incoming value in this branch is either an optimistic
          // 0 (client guessed before the server response landed)
          // or a stale echo from a different device. Either way
          // it's not authoritative; the genuine count is what we
          // already have. The previous behavior of accepting the
          // incoming count caused a 5 → 0 → 5 flicker when the
          // user clicked "jump to message" on an older message
          // and the optimistic ack temporarily zeroed mentions.
          return state;
        }
      }
      return {
        ...state,
        readStateByChannel: {
          ...state.readStateByChannel,
          [action.readState.channelId]: action.readState,
        },
      };
    }
    case 'MENTION_INCREMENT': {
      // Bump mention_count for a channel; preserves lastMessageId. If no
      // row exists yet, create one with lastMessageId=null and count=1
      // (matches the server's INSERT path in services/messages.ts).
      const existing = state.readStateByChannel[action.channelId];
      // Not for a message at or below the read marker: it's read already (an
      // ack, or a later message of ours, beat its echo). The server doesn't
      // count a mention at or below a reader's marker either (createMessage's
      // direct-mention upsert, readStates.bumpMentions for an @everyone), and
      // an ack that moves the marker resets the count.
      const marker = existing?.lastMessageId;
      if (
        marker &&
        /^\d+$/.test(marker) &&
        /^\d+$/.test(action.messageId) &&
        BigInt(marker) >= BigInt(action.messageId)
      ) {
        return state;
      }
      const next: ReadState = existing
        ? { ...existing, mentionCount: existing.mentionCount + 1 }
        : { channelId: action.channelId, lastMessageId: null, mentionCount: 1 };
      return {
        ...state,
        readStateByChannel: {
          ...state.readStateByChannel,
          [action.channelId]: next,
        },
      };
    }
    case 'VOICE_STATES_SET': {
      // READY-frame hydration: replace the entire map. Each row's userId
      // is the key — one voice state per user.
      const map: Record<string, VoiceState> = {};
      for (const v of action.voiceStates) {
        if (v.channelId !== null) map[v.userId] = v;
      }
      return { ...state, voiceStatesByUser: map };
    }
    case 'VOICE_STATE_UPSERT': {
      // VOICE_STATE_UPDATE — channelId=null means the user left voice
      // entirely; remove them from the map. Otherwise upsert.
      const next = { ...state.voiceStatesByUser };
      if (action.voiceState.channelId === null) {
        delete next[action.voiceState.userId];
      } else {
        next[action.voiceState.userId] = action.voiceState;
      }
      return { ...state, voiceStatesByUser: next };
    }
    case 'VOICE_STATES_MERGE_GUILD': {
      // Authoritative snapshot for every voice channel in one server that the
      // user can see. Anyone we have filed under this guild who is NOT in the
      // snapshot has left while an event went missing; anyone in it who we
      // didn't have is exactly the "invisible until someone joined" case.
      // Other guilds and DM calls are untouched.
      const next = { ...state.voiceStatesByUser };
      const present = new Set(action.voiceStates.map((v) => v.userId));
      for (const [userId, v] of Object.entries(next)) {
        if (v.guildId === action.guildId && !present.has(userId)) delete next[userId];
      }
      for (const v of action.voiceStates) {
        if (v.channelId !== null) next[v.userId] = v;
      }
      return { ...state, voiceStatesByUser: next };
    }

    case 'VOICE_STATES_MERGE_CHANNEL': {
      // Authoritative snapshot for one channel — used after the
      // joiner's REST joinVoice returns to ensure their local map
      // matches reality for that channel. We do NOT touch entries
      // for OTHER channels (other DMs, other guild voice rooms);
      // only the named channel is rebuilt from the snapshot.
      const next = { ...state.voiceStatesByUser };
      // Remove existing entries that were in this channel but aren't
      // in the snapshot — they left while we weren't paying attention.
      const snapshotUserIds = new Set<string>();
      for (const v of action.voiceStates) snapshotUserIds.add(v.userId);
      for (const [userId, v] of Object.entries(next)) {
        if (v.channelId === action.channelId && !snapshotUserIds.has(userId)) {
          delete next[userId];
        }
      }
      // Upsert every entry from the snapshot.
      for (const v of action.voiceStates) {
        next[v.userId] = v;
      }
      return { ...state, voiceStatesByUser: next };
    }
    case 'VOICE_SELF_LEFT': {
      // Checked here, at reduce time, not by the caller: an event queued
      // ahead of this action may have moved our row since the click.
      const mine = state.voiceStatesByUser[action.userId];
      if (mine ? mine.channelId !== action.channelId : !(action.purgeChannel && action.evenIfGone)) {
        return state;
      }
      const next = { ...state.voiceStatesByUser };
      let changed = false;
      for (const [userId, v] of Object.entries(next)) {
        if (v.channelId !== action.channelId) continue;
        if (userId === action.userId || action.purgeChannel) {
          delete next[userId];
          changed = true;
        }
      }
      return changed ? { ...state, voiceStatesByUser: next } : state;
    }
    case 'CHANNEL_PINS_BUMP': {
      // CHANNEL_PINS_UPDATE — bump the timestamp so panels watching
      // this channel re-fetch the pin list. We don't store pinned
      // messages in app state; the panel owns its own list and re-runs
      // listPinnedMessages on every bump.
      return {
        ...state,
        channelPinUpdateAt: {
          ...state.channelPinUpdateAt,
          [action.channelId]: Date.now(),
        },
      };
    }
    case 'NOTIF_OVERRIDES_SET': {
      const map: Record<string, 'all' | 'mentions' | 'nothing'> = {};
      for (const o of action.overrides) {
        map[`${o.targetType}:${o.targetId}`] = o.level;
      }
      return { ...state, notificationOverrides: map, loadedNotificationOverrides: true };
    }
    case 'NOTIF_OVERRIDE_SET': {
      const key = `${action.targetType}:${action.targetId}`;
      const next = { ...state.notificationOverrides };
      if (action.level === null) delete next[key];
      else next[key] = action.level;
      return { ...state, notificationOverrides: next };
    }
    case 'DM_NICKNAMES_SET': {
      return { ...state, dmNicknames: action.nicknames };
    }
    case 'DM_NICKNAME_SET': {
      const next = { ...state.dmNicknames };
      if (action.nickname) next[action.userId] = action.nickname;
      else delete next[action.userId];
      return { ...state, dmNicknames: next };
    }
    case 'RELATIONSHIPS_SET': {
      return { ...state, relationships: action.relationships, loadedRelationships: true };
    }
    case 'SUPERVISION_SET': {
      return { ...state, supervision: action.supervision };
    }
    case 'FAMILY_NUDGE': {
      return { ...state, familyNudge: state.familyNudge + 1 };
    }
    case 'RELATIONSHIP_UPSERT': {
      // Replace any existing row for the same target user, otherwise
      // append. We dedupe by user id since a relationship is uniquely
      // identified by the (self, target) pair.
      const id = action.relationship.user.id;
      const next = state.relationships.filter((r) => r.user.id !== id);
      next.unshift(action.relationship);
      return { ...state, relationships: next };
    }
    case 'RELATIONSHIP_REMOVE': {
      return {
        ...state,
        relationships: state.relationships.filter((r) => r.user.id !== action.userId),
      };
    }
    case 'EMOJIS_SET': {
      // Replace the whole list for this guild — the gateway broadcasts
      // the post-mutation truth, and the initial-load path also delivers
      // the full list, so there's never a need to merge/diff here.
      return {
        ...state,
        emojisByGuild: { ...state.emojisByGuild, [action.guildId]: action.emojis },
      };
    }
    case 'STICKERS_SET': {
      // Same lifecycle as EMOJIS_SET — bulk replace, no merging.
      return {
        ...state,
        stickersByGuild: { ...state.stickersByGuild, [action.guildId]: action.stickers },
      };
    }
    case 'STAGE_PARTICIPANTS_SET': {
      // Bulk-replace per channel. Stage joins/leaves/promotions all
      // come through this reducer; the gateway broadcasts the full
      // post-mutation list so we don't merge.
      return {
        ...state,
        stageParticipantsByChannel: {
          ...state.stageParticipantsByChannel,
          [action.channelId]: action.participants,
        },
      };
    }
    case 'ROLES_SET': {
      // Replace the whole list — same pattern as EMOJIS_SET. Roles
      // change rarely; the role-edit UI dispatches this after each
      // save, and any initial-load path delivers the full list.
      return {
        ...state,
        rolesByGuild: { ...state.rolesByGuild, [action.guildId]: action.roles },
      };
    }
    case 'ROLE_UPSERT': {
      // Live patch of a single role (color/name/permission edit) from
      // GUILD_ROLE_UPDATE. Member name colors + role pills read
      // state.rolesByGuild, which was otherwise only ever written by a full
      // REST loadRoles — so a role recolor stayed stale until a guild-settings
      // open or a reload (reconnect didn't even heal it).
      const existing = state.rolesByGuild[action.guildId];
      // Do NOT create a fresh guild entry from a single-role event: a
      // 1-element list would satisfy the mount-time `if (guildRoles) return`
      // load guard and suppress the full fetch, leaving every OTHER role's
      // color unknown. Only patch a guild whose role list is already loaded.
      if (!existing) return state;
      const idx = existing.findIndex((r) => r.id === action.role.id);
      const next =
        idx >= 0
          ? existing.map((r) => (r.id === action.role.id ? action.role : r))
          : [...existing, action.role];
      return {
        ...state,
        rolesByGuild: { ...state.rolesByGuild, [action.guildId]: next },
      };
    }
    case 'ROLE_REMOVE': {
      const existing = state.rolesByGuild[action.guildId];
      if (!existing?.some((r) => r.id === action.roleId)) return state;
      return {
        ...state,
        rolesByGuild: { ...state.rolesByGuild, [action.guildId]: existing.filter((r) => r.id !== action.roleId) },
      };
    }
    case 'EVENTS_SET': {
      // Full replace after a list fetch. Same shape as ROLES_SET.
      return {
        ...state,
        eventsByGuild: { ...state.eventsByGuild, [action.guildId]: action.events },
        eventChangeCounter: state.eventChangeCounter + 1,
      };
    }
    case 'EVENT_UPSERT': {
      // Insert-or-merge. When the guild's entry doesn't exist yet
      // we don't pre-populate from a broadcast — the user hasn't
      // opened the events surface, so caching here would just hold
      // memory for views nobody is observing. The next EventsModal
      // mount will load the full list.
      //
      // BUT: we still bump eventChangeCounter even in the
      // no-entry-yet path so cross-guild observers (MyEventsModal)
      // pick up the signal. They don't depend on eventsByGuild;
      // they care that *some* event somewhere changed.
      const existing = state.eventsByGuild[action.guildId];
      if (!existing) {
        return { ...state, eventChangeCounter: state.eventChangeCounter + 1 };
      }
      const idx = existing.findIndex((e) => e.id === action.event.id);
      const incoming = action.event;
      // Preserve per-recipient fields when the payload omits them
      // (broadcast deltas do). REST mutation responses include
      // them and overwrite as expected.
      const merged: ScheduledEvent =
        idx >= 0
          ? {
              ...existing[idx],
              ...incoming,
              rsvpCounts: incoming.rsvpCounts ?? existing[idx].rsvpCounts,
              myRsvp: incoming.myRsvp !== undefined ? incoming.myRsvp : existing[idx].myRsvp,
            }
          : incoming;
      const next =
        idx >= 0
          ? [...existing.slice(0, idx), merged, ...existing.slice(idx + 1)]
          : [...existing, merged].sort((a, b) => a.startAt.localeCompare(b.startAt));
      return {
        ...state,
        eventsByGuild: { ...state.eventsByGuild, [action.guildId]: next },
        eventChangeCounter: state.eventChangeCounter + 1,
      };
    }
    case 'EVENT_REMOVE': {
      const existing = state.eventsByGuild[action.guildId];
      // Even when we have no local entry, bump the counter — cross-
      // guild observers (MyEventsModal) need the signal regardless
      // of whether THIS reducer's eventsByGuild slot changed.
      if (!existing) {
        return { ...state, eventChangeCounter: state.eventChangeCounter + 1 };
      }
      const filtered = existing.filter((e) => e.id !== action.eventId);
      // Avoid pointless object churn if nothing matched. But still
      // bump the counter — broadcast received means cross-guild
      // observers should refetch.
      if (filtered.length === existing.length) {
        return { ...state, eventChangeCounter: state.eventChangeCounter + 1 };
      }
      return {
        ...state,
        eventsByGuild: { ...state.eventsByGuild, [action.guildId]: filtered },
        eventChangeCounter: state.eventChangeCounter + 1,
      };
    }
    case 'EVENT_RSVP_PATCH': {
      const existing = state.eventsByGuild[action.guildId];
      if (!existing) return state;
      const idx = existing.findIndex((e) => e.id === action.eventId);
      if (idx < 0) return state;
      const updated: ScheduledEvent = {
        ...existing[idx],
        myRsvp: action.myRsvp,
        rsvpCounts: action.rsvpCounts,
      };
      return {
        ...state,
        eventsByGuild: {
          ...state.eventsByGuild,
          [action.guildId]: [
            ...existing.slice(0, idx),
            updated,
            ...existing.slice(idx + 1),
          ],
        },
      };
    }
    case 'SAVED_HYDRATE': {
      // Add ALL ids in the action to the set (i.e. these ids are
      // confirmed saved). Doesn't remove anything — a non-empty set
      // before this action implies some optimistic state from
      // toggle, and the hydrate is intersecting with server truth
      // for the queried subset only.
      if (action.messageIds.length === 0) return state;
      const next = new Set(state.savedMessageIds);
      for (const id of action.messageIds) next.add(id);
      return { ...state, savedMessageIds: next };
    }
    case 'SAVED_TOGGLE': {
      const cur = state.savedMessageIds;
      // Bail when no-op — keeps reducer dispatch cheap and avoids
      // re-rendering subscribed components for nothing.
      const has = cur.has(action.messageId);
      if (action.saved && has) return state;
      if (!action.saved && !has) return state;
      const next = new Set(cur);
      if (action.saved) next.add(action.messageId);
      else next.delete(action.messageId);
      return { ...state, savedMessageIds: next };
    }
  }
}

/** The reducer and its empty state, exported only for the node unit tests
    (test/disappearingState.test.ts); the app goes through AppStateProvider. */
export { reducer as appStateReducer, initialState as initialAppState };

// ── Context ────────────────────────────────────────────────────────────────

interface AppStateValue {
  state: State;
  /** Load the user's guild list from REST. Idempotent. */
  refreshGuilds: () => Promise<void>;
  /** Load a guild's channels into state, and hand them back. Idempotent. */
  loadChannels: (guildId: string) => Promise<Channel[]>;
  /**
   * For whoever comes back to a server. No event says that somebody gave them
   * a right in one channel, or took it. A minute after the last time at the
   * earliest.
   */
  refreshChannelRights: (guildId: string) => void;
  /**
   * The REST client (same instance as useAuth().rest). Exposed here so
   * memoized rows can select it without subscribing to auth-context changes.
   */
  rest: RestClient;
  /**
   * Shows a dragged channel at its new place at once. The caller asks the
   * server and loads the list again when it says no.
   */
  applyChannelReorder: (
    guildId: string,
    changes: Array<{ id: string; position: number; parentId?: string | null }>,
  ) => void;
  /** Load (or reload) the recent messages of a channel. `onAsk`: the
   *  window ask it took, told before the fetch (not for a background load). */
  loadMessages: (
    channelId: string,
    opts?: { background?: boolean; onAsk?: (ask: number) => void; ifNotLoaded?: boolean },
  ) => Promise<void>;
  /**
   * Load a window of messages centered on a specific message id. Used
   * by message-link jumping — a click on a `/channels/G/C/M` link
   * needs context loaded around M before scroll-to-message can find
   * it in the DOM. Replaces the channel's current message list with
   * the fetched window (≈ 50 messages straddling M).
   *
   * Idempotent on the same id: if the window we'd fetch contains the
   * id we're already displaying, this becomes a no-op. Returns
   * whether the message was found in the loaded window.
   *
   * `keepWindowIfMissing`: when the fetched window doesn't contain M
   * (deleted, expired), leave the current list alone instead of
   * replacing it with M's neighbours — a reply quote's jump, which only
   * moves when there is somewhere to go.
   */
  loadMessagesAround: (
    channelId: string,
    messageId: string,
    opts?: {
      keepWindowIfMissing?: boolean;
      /** Told the jump's ask number at once (isWindowAskCurrent). */
      onAsk?: (ask: number) => void;
    },
  ) => Promise<{ found: boolean; superseded?: boolean }>;
  /** Whether a window ask (loadMessagesAround's onAsk) is still the reader's
      latest for the channel: a jump whose ask a later one replaced must
      never fire, however its rows turn up later. */
  isWindowAskCurrent: (channelId: string, ask: number) => boolean;
  /** The reader asked for something with no window to load (the newest,
      in a window that reaches it; a row already on screen): a jump still
      on its way lands nowhere. */
  supersedeWindowJump: (channelId: string) => void;
  /** Append any messages newer than what we hold for an already-loaded
      channel (web analog of the native open-channel self-heal).
      `fillGap: false` leaves a tail-gapped window's gap alone (no page
      from its frontier) and only follows rows that landed past it: the
      open view's poll while the reader is away from the window's bottom. */
  reconcileChannel: (channelId: string, opts?: { fillGap?: boolean }) => Promise<void>;
  /** A message list is (or is no longer) showing this chat: while it is,
      its loaded history is never trimmed (see State.onScreenChannels). */
  setChannelOnScreen: (channelId: string, onScreen: boolean) => void;
  /** The open chat's list, its reader at the bottom: drop all but the newest
      `keep` rows (see State.onScreenChannels). No-op while an older page
      loads. */
  trimChannelMessages: (channelId: string, keep: number) => void;
  /** Bulletproof latest-window catch-up for the open channel (merges, never
      resets scroll) — the return-from-background floor the after-cursor
      reconcile can miss. */
  refreshChannelLatest: (channelId: string) => Promise<void>;
  /**
   * Load the page of messages immediately older than what's currently
   * in state. Returns the number of messages added (0 = no new
   * results, exhausted). Idempotent if a load is already in flight.
   */
  loadOlderMessages: (channelId: string) => Promise<{ added: number; dropped?: boolean }>;
  /** Load a guild's member list. Idempotent. */
  loadMembers: (guildId: string) => Promise<void>;
  /**
   * Load a guild's roles list. Idempotent — safe to call repeatedly;
   * the latest payload replaces the cached list. Used by member-list
   * + message rendering to compute display colors, and by permission
   * checks that need full role data.
   */
  loadRoles: (guildId: string) => Promise<Role[]>;
  /**
   * Load a guild's scheduled events (excluding completed/canceled
   * by default). Used by the EventsModal mount. Idempotent — the
   * REST roundtrip is cheap relative to the modal-open latency.
   * Returns the events array as a convenience so the caller can
   * avoid a re-read of state for the initial render.
   */
  loadGuildEvents: (guildId: string) => Promise<ScheduledEvent[]>;
  /** Load the user's DM channel list. Idempotent. */
  loadDMs: () => Promise<void>;
  /** Load the user's read-state set from REST. */
  loadReadStates: () => Promise<void>;
  /** Acknowledge a message — fires REST and updates state optimistically. */
  ackChannel: (channelId: string, messageId: string) => Promise<void>;
  /**
   * MessageView opened this DM. A poke from a server without
   * features.poke_state is cleared by that, as it always was — `ackChannel`
   * alone can't: a poke creates no message, so a DM with nothing unread is
   * never acked. A poke the server keeps stays until answered or dismissed.
   */
  pokeDmOpened: (channelId: string) => void;
  /**
   * The DM is on screen (open, tab visible, window focused): close its
   * delivered notifications — pokes included — and mark its pending poke
   * seen. For a poke the server keeps, GET …/pokes tells the server, which
   * tells our other devices (POKE_STATE); it stays pending.
   */
  markPokeSeen: (channelId: string) => void;
  /**
   * Poke the other person in a 1:1 DM (`pokeType`: poke | heart | wave |
   * like | fire). Any poke we send there answers the poke waiting for us, so
   * the DM's pending poke goes. Rejects with the server's error (429 when
   * too fast, 404 across a block) for the caller to show.
   */
  sendPoke: (channelId: string, pokeType: string) => Promise<void>;
  /**
   * Dismiss the DM's pending poke without poking back: gone on all our
   * devices (POST …/pokes/dismiss). Gone here at once; an older server's poke
   * (or a 404 — no such route, or no longer in the DM) is just dismissed
   * here. Any other failure puts it back and rejects.
   */
  dismissPoke: (channelId: string) => Promise<void>;
  /** The DM's recent pokes for its poke button's history (newest first, at
   *  most 6). Listing them marks them seen, here and on the server. */
  loadPokeHistory: (channelId: string) => Promise<PokeHistoryEntry[]>;
  /**
   * Re-read who is in voice across a whole server and replace our copy of it.
   * The sidebar calls this for the server it is showing, so a dropped
   * VOICE_STATE_UPDATE heals within seconds instead of lasting until somebody
   * joins the channel.
   */
  reconcileGuildVoice: (guildId: string) => Promise<void>;
  /**
   * Send a message with optimistic insertion. The bubble appears
   * immediately as a `pending` placeholder; on REST success it's
   * replaced by the real server-issued row. On failure it's marked
   * `failed` for the retry affordance to pick up. Resolves to the
   * placeholder's local id as soon as the placeholder is in the chat —
   * NOT when the send lands — so the composer can clear at once while an
   * upload carries on behind the bubble (its progress: useUploadProgress).
   * `input.encryptAttachmentsForDm`: the caller must have already
   * confirmed the local key exists.
   */
  sendMessageOptimistic: (channelId: string, input: SendInput) => Promise<string>;
  /** Retry a previously-failed optimistic send. */
  retrySendMessage: (channelId: string, localId: string) => Promise<void>;
  /** Discard a failed optimistic placeholder without retrying. */
  discardFailedMessage: (channelId: string, localId: string) => void;
  /** Load all notification overrides for the current user. */
  loadNotificationOverrides: () => Promise<void>;
  /**
   * Set or clear an override. Pass `null` to clear (return to default).
   * Optimistically updates local state, then fires REST. On failure the
   * UI surfaces a toast; the optimistic mutation stays put because
   * fixing it would require remembering the previous value across the
   * async call — the user can just toggle again.
   */
  setNotificationOverride: (
    targetType: 'guild' | 'channel',
    targetId: string,
    level: 'all' | 'mentions' | 'nothing' | null,
  ) => Promise<void>;
  /** Hydrate the relationships list from REST. Idempotent. */
  loadRelationships: () => Promise<void>;
  /** Re-fetch the current user's personal DM-nickname map. */
  loadDmNicknames: () => Promise<void>;
  /** Set (non-empty) or clear (null) the personal DM nickname for a user.
      Optimistic + fires the REST mutation; reverts on failure. */
  setDmNickname: (userId: string, nickname: string | null) => Promise<void>;
  /** Re-fetch the current user's parental-controls summary. Call after
      a linking mutation so the banner / Family settings reflect it. */
  reloadSupervision: () => Promise<void>;
  /**
   * Apply a relationship change locally (optimistic). Pass `null` to
   * remove. Doesn't fire REST — caller wires the REST call separately
   * because the action varies (sendFriendRequest vs accept vs block).
   */
  applyRelationship: (
    user: PublicUser,
    type: 'friend' | 'incoming_request' | 'outgoing_request' | 'blocked' | null,
  ) => void;
  /**
   * Replace a single user in the cache (state.usersById + propagation
   * into membersByGuild). Use after a self-mutation (avatar upload,
   * profile edit) so caches stay in sync without waiting for the
   * gateway USER_UPDATE round-trip.
   */
  replaceUser: (user: PublicUser) => void;
  /**
   * Merge an authoritative snapshot of one channel's voice states
   * into local state. Used after rest.joinVoice returns to make
   * sure the joining client has the complete current participant
   * list for that channel, defending against missed earlier
   * gateway events.
   */
  mergeChannelVoiceStates: (channelId: string, voiceStates: VoiceState[]) => void;
  /**
   * HANG UP — the one path every hang-up control takes (VoicePanel and
   * VoiceView Leave, the DM header's Hang up, the outgoing-call Cancel, the
   * stage Leave, Shell's 1:1 auto-end and eviction teardown, the OS media
   * controls). Ends this user's call in `channelId` without waiting on
   * anything:
   *
   *  1. Optimistic: our own voice row goes from local state now (for a 1:1
   *     DM the partner's too, as iOS does, so no phantom "Incoming call"
   *     flashes), so every call surface — all derived from that state —
   *     changes at the click instead of when the gateway echo lands. Not for
   *     a stage: stage participants hold no voice row.
   *  2. hangUpVoice(): local teardown, cancelling a join still in flight.
   *  3. The server leave (leaveStage for a stage) IN PARALLEL with that
   *     teardown, retried once — unless the user has joined the channel
   *     again by then (the leave is per channel: it would end the new
   *     call). If it still fails, the channel's roster is re-read: if the
   *     server still has us in the call it is merged so the screen shows
   *     the truth (Leave can be pressed again), and a toast says so. When
   *     there is nothing honest to put back (the roster can't be read, or
   *     it is our row alone in a 1:1 DM, which would read as a fresh
   *     ring-out) the leave keeps going in the background instead.
   *
   * Resolves true once the server has us out (a 404 counts: nothing left to
   * leave), false after the failure toast. Options: `stage` overrides the
   * stage detection (from the channel lists); `teardown: false` when the
   * caller already ran hangUpVoice (VoiceView's 1:1 hang-up starts it at the
   * click, under its 1.2 s swallow animation); `notifyServer: false` when
   * the server has already removed us (eviction) — its leave is per user and
   * could end a call another of our devices has since joined.
   */
  hangUpCall: (channelId: string, opts?: HangUpCallOptions) => Promise<boolean>;
  /**
   * Toggle the saved state of a message. Optimistic — flips the
   * local set immediately, then fires REST. On REST failure, the
   * UI toasts and the optimistic flip is reverted by re-calling
   * toggleSavedMessage with the previous value.
   */
  toggleSavedMessage: (messageId: string) => Promise<void>;
  /**
   * Bulk-check which of the given message ids the caller has saved
   * and merge them into state.savedMessageIds. Called once per
   * channel load so the bookmark icon renders correctly for
   * already-saved messages.
   */
  hydrateSavedMembership: (messageIds: string[]) => Promise<void>;
  /** Persist the voter's optimistic poll snapshot (tallies + own myVotes)
   *  into the canonical message — gateway poll broadcasts carry no
   *  per-recipient vote state. */
  setPollLocal: (channelId: string, messageId: string, poll: Poll) => void;
  /**
   * Fetch a DM's settings (getDmSettings) and refresh its disappearing-
   * messages timer in `state.dmTimers`. A response that raced a newer
   * DM_SETTINGS_UPDATE or save doesn't overwrite it. Returns the response
   * (the caller may want notificationShowContent / maxTtlSeconds).
   */
  loadDmSettings: (channelId: string) => ReturnType<RestClient['getDmSettings']>;
  /**
   * Set a DM's disappearing-messages timer (null = off). Optimistic on
   * `state.dmTimers`, reverted when the PATCH fails (which rethrows). Resolves
   * with the value the server confirmed.
   */
  saveDmTimer: (channelId: string, seconds: number | null) => Promise<number | null>;
  /**
   * Fetch a 1:1 DM's Zekk Pet (getDmPet) into `state.dmPets`. A response
   * that raced a newer DM_PET_UPDATE or change keeps the newer pet.
   */
  loadDmPet: (channelId: string) => Promise<DmPetState>;
  /**
   * Invite the other person to adopt, accept their invite, decline / cancel
   * the invite, or rename the pet. The server's answer goes into
   * `state.dmPets` unless a DM_PET_UPDATE arrived while it was in flight
   * (that one is as new or newer); failures rethrow (after a refetch, since
   * a 409 means this view was behind).
   */
  changeDmPet: (channelId: string, change: DmPetChange) => Promise<PetDTO | null>;
}

/** What changeDmPet does. */
export type DmPetChange =
  | { kind: 'invite' }
  | { kind: 'accept' }
  | { kind: 'decline' }
  | { kind: 'rename'; name: string };

type AppActions = Omit<AppStateValue, 'state'>;

/** The state together with everything that loads or changes it, as the
    components see them: one object for as long as neither has changed. */
class AppStateSource implements Source<AppStateValue> {
  private value: AppStateValue;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly store: Store<State, Action>,
    private actions: AppActions,
  ) {
    this.value = { state: store.current, ...actions };
  }

  readonly get = (): AppStateValue => {
    if (this.value.state !== this.store.current) this.value = { state: this.store.current, ...this.actions };
    return this.value;
  };

  /** Others from now on (another account, another token). */
  setActions(actions: AppActions): void {
    if (actions === this.actions) return;
    this.actions = actions;
    this.value = { state: this.store.current, ...actions };
    for (const tell of [...this.listeners]) tell();
  }

  readonly subscribe = (tell: () => void): (() => void) => {
    this.listeners.add(tell);
    const stop = this.store.subscribe(tell);
    return () => {
      this.listeners.delete(tell);
      stop();
    };
  };
}

const AppStateContext = createContext<AppStateSource | null>(null);

// Family notifications (flags, approval requests) are dispatched per-user
// and fan out to EVERY active connection for that account — multiple tabs
// or devices, plus any momentary reconnect overlap. Message events are
// deduped by id in the reducer, but one-shot toasts/notifications have no
// such guard, so the same alert could surface several times. This keeps a
// short content-keyed memory so a repeated alert within the window shows
// exactly once.
const recentFamilyNotifs = new Map<string, number>();
function familyNotifyOnce(key: string, windowMs = 6000): boolean {
  const now = Date.now();
  for (const [k, exp] of recentFamilyNotifs) {
    if (exp < now) recentFamilyNotifs.delete(k);
  }
  if (recentFamilyNotifs.has(key)) return false;
  recentFamilyNotifs.set(key, now + windowMs);
  return true;
}

/**
 * Close any delivered OS notifications for a channel when the user reads it,
 * so Notification Center / the lock screen don't keep showing banners for a
 * conversation that's already open. Mirrors the iOS clearDeliveredNotifications
 * path. Message pushes tag their notification with the channelId AND carry
 * channelId in `data` (see public/sw.js), so we match on either. A poke's tag
 * is `poke-<channelId>`; its `data` carries the channelId only from servers
 * with features.poke_state, so the tag is matched too, for older ones.
 * Best-effort: silently no-ops where the service worker or getNotifications()
 * is unavailable.
 */
function clearChannelNotifications(channelId: string): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  navigator.serviceWorker.ready
    .then((reg) => reg.getNotifications())
    .then((notes) => {
      for (const n of notes) {
        const dataChannel =
          n.data && typeof n.data === 'object'
            ? (n.data as { channelId?: string }).channelId
            : undefined;
        if (n.tag === channelId || n.tag === `poke-${channelId}` || dataChannel === channelId) n.close();
      }
    })
    .catch(() => {
      /* getNotifications unsupported or SW not ready — ignore */
    });
}

// ── Optimistic send: the parts outside the provider ───────────────────────

/** One optimistic send the bubble can Retry: what the composer asked for,
    and — once built — the upload it makes. */
interface PendingSend {
  channelId: string;
  input: SendInput;
  /** Built by the first try and kept (null until then, or after a try that
      failed while building it). Under E2EE it holds the ciphertext, so a
      Retry re-sends exactly those bytes, unless the chat's encryption has
      changed since (retrySendMessage). */
  upload: PreparedUpload | null;
  /** The placeholder's blob: previews, revoked when the send is over. */
  blobUrls: string[];
  /** Tries started (attemptSend): the first is 1, each Retry one more. */
  tries: number;
  /** A try failed in a way that leaves its message possibly stored (no
      answer, a 5xx, "already_sent": mayHaveStored), so a cancelled Retry
      can't say nothing was sent. */
  mayHaveLanded: boolean;
  /** Its message was stored, then deleted: only a new one can go out. */
  wasDeleted: boolean;
}

/** How long a cancelled send's echo is watched for (cancelledNoncesRef). */
const CANCELLED_NONCE_TTL_MS = 5 * 60_000;

/** Encrypting an attachment failed: the send stops (never plaintext). */
class AttachmentEncryptionError extends Error {
  constructor() {
    super('attachment-encryption-failed');
  }
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new ApiError(0, 'ABORTED', 'The upload was cancelled.');
}

/** An image's pixel dims from its plaintext bitmap; null for anything else
    or when the browser can't decode it. */
async function plainImageDims(f: File): Promise<{ width: number; height: number } | null> {
  if (!f.type.startsWith('image/') || typeof createImageBitmap !== 'function') return null;
  try {
    const bmp = await createImageBitmap(f);
    const d = bmp.width && bmp.height ? { width: bmp.width, height: bmp.height } : null;
    bmp.close();
    return d;
  } catch {
    return null;
  }
}

/**
 * Build the upload one send makes (state/uploadProgress phases: Preparing,
 * then Encrypting i of n under E2EE). `signal` is the bubble's ×: checked
 * between files.
 */
async function prepareUpload(
  localId: string,
  input: SendInput,
  signal: AbortSignal | undefined,
): Promise<PreparedUpload> {
  const files = input.files ?? [];
  if (files.length === 0) return { files: [] };

  if (input.encryptAttachmentsForDm) {
    // E2EE: encrypt attachments before they leave the device. The optimistic
    // placeholder already used the plaintext originals for an instant local
    // preview; only the uploaded bytes are encrypted, each whole file in one
    // AES-GCM pass before the first byte goes up. Each encrypted file gets
    // the `.zke` suffix the renderer/gallery use to detect it.
    let e2ee: typeof import('../lib/e2ee');
    try {
      e2ee = await import('../lib/e2ee');
    } catch {
      throw new AttachmentEncryptionError();
    }
    const cid = input.encryptAttachmentsForDm;
    const out: File[] = [];
    const meta: AttachmentMeta[] = [];
    const thumbs: (File | null)[] = [];
    for (let i = 0; i < files.length; i++) {
      throwIfCancelled(signal);
      setUploadPhase(localId, 'encrypting', { index: i + 1, count: files.length });
      const f = files[i]!;
      let enc: Uint8Array | null = null;
      try {
        enc = await e2ee.encryptBytesForDm(new Uint8Array(await f.arrayBuffer()), cid);
      } catch {
        // The file can't be read any more (moved, deleted) or the cipher
        // threw: the same failure as no key — the send stops.
      }
      if (!enc) throw new AttachmentEncryptionError();
      out.push(
        new File([enc as BlobPart], `${f.name}.zke`, {
          // A voice note's part declares its bare audio type, every other
          // encrypted part octet-stream. The send route wants audio/* for a
          // voice message (and servers before 2026-12-08 hold ciphertext to
          // that too), while every server files a .zke as octet-stream
          // whatever is declared — see encryptedVoicePartType. Don't "fix"
          // this back to octet-stream.
          type: input.voiceMessage && i === 0 ? encryptedVoicePartType(f) : 'application/octet-stream',
        }),
      );
      // For images: make a small ENCRYPTED thumbnail (loaded inline) and
      // send the original's dims (slot reservation). The dims/thumb come
      // from the plaintext original, never the ciphertext. If thumbnailing
      // fails, still send dims so the slot is reserved.
      if (f.type.startsWith('image/')) {
        const r = await e2ee.makeEncryptedThumbnail(f, cid);
        if (r) {
          meta.push({ width: r.width, height: r.height, hasThumbnail: true });
          thumbs.push(r.thumb);
        } else {
          const d = await e2ee.imageBitmapDims(f);
          meta.push(d ? { width: d.width, height: d.height } : null);
          thumbs.push(null);
        }
      } else {
        meta.push(null);
        thumbs.push(null);
      }
    }
    throwIfCancelled(signal);
    return { files: out, attachmentsMeta: meta, thumbs };
  }

  // Non-E2EE: read pixel dims from the plaintext bitmap and send them so
  // the server persists width/height and every client reserves the image
  // box up front — no reflow-on-load that makes the virtualized list jump
  // while scrolling. Best-effort; unreserved is the pre-existing behavior.
  const meta = await Promise.all(files.map(plainImageDims));
  throwIfCancelled(signal);
  return { files, ...(meta.some((m) => m) ? { attachmentsMeta: meta } : {}) };
}

export function AppStateProvider({ children }: { children: ReactNode }) {
  const { rest, gateway, token, user, updateUser } = useAuth();
  const toasts = useToasts();
  // Outside React, so that a change renders the components that show it and
  // not this provider with everything it makes.
  const [appStore] = useState(() => new Store(reducer, initialState));
  const dispatch = appStore.dispatch;

  // Wipe all cached state when the signed-in identity changes.
  //
  // This provider stays MOUNTED across sign-out (only the routed children swap),
  // so without this the reducer kept the previous account's guilds, channels,
  // messages, member lists and read states. Sign out, sign in as someone else,
  // and you were looking at the last user's data until each slice happened to be
  // refetched — a cross-account leak on any shared machine.
  //
  // Keyed on user id, not on a logout callback, so it also covers the
  // switch-account path (A -> B with no intervening null) and a token swap.
  // The ref keeps the very first identity from firing a pointless reset.
  const lastIdentityRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const identity = user?.id ?? null;
    if (lastIdentityRef.current === undefined) {
      lastIdentityRef.current = identity;
      return;
    }
    if (lastIdentityRef.current === identity) return;
    lastIdentityRef.current = identity;
    dispatch({ type: 'RESET' });
    // Hidden Zekk Pet bars live outside the reducer; the next account on
    // this tab starts with none hidden.
    clearPetBannerDismissals();
  }, [user?.id]);
  // Tracks whether the gateway has delivered its first READY for the
  // current auth session. Used by the READY handler below to distinguish
  // "initial connect (bootstrap effect already running)" from "reconnect
  // (need to refetch state we may have missed events for)". Reset to false
  // only on a genuine login → logout identity flip (a dedicated effect keyed
  // on user?.id), NOT on token refresh or self-user churn, so a logout → login
  // cycle gets a fresh first-READY semantic while a mid-session token rotation
  // keeps the reconnect-resync behavior.
  const readyOnceRef = useRef(false);

  // ── REST loaders ──────────────────────────────────────────────────────

  const refreshGuilds = useCallback(async () => {
    const r = await rest.listGuilds();
    dispatch({ type: 'GUILDS_SET', guilds: r.guilds });
  }, [rest]);

  const listAskedAtRef = useRef(new Map<string, number>());
  const loadChannelList = useCallback(
    async (guildId: string) => {
      listAskedAtRef.current.set(guildId, Date.now());
      const r = await askedInPeace(
        () => rest.listGuildChannels(guildId),
        () => appStore.current.channelsByGuild[guildId],
      );
      dispatch({ type: 'CHANNELS_SET', guildId, ...r });
      return r.channels;
    },
    [rest],
  );

  // Events go to everyone alike, so none says what this user may do now. After
  // one that may have changed it the channel list is asked again, once for all
  // that come together. A role can be that of thousands: they spread it out.
  const rightsTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const askForListIn = useCallback(
    (guildId: string, ms: number) => {
      const timers = rightsTimersRef.current;
      clearTimeout(timers.get(guildId));
      const ask = () => {
        timers.delete(guildId);
        if (appStore.current.channelsByGuild[guildId]) void loadChannelList(guildId).catch(() => undefined);
      };
      timers.set(guildId, setTimeout(ask, ms));
    },
    [loadChannelList],
  );
  const recheckRights = useCallback(
    (guildId: string, spreadMs = 0) => askForListIn(guildId, 300 + Math.random() * spreadMs),
    [askForListIn],
  );

  const refreshChannelRights = useCallback(
    (guildId: string) => {
      const last = listAskedAtRef.current.get(guildId);
      if (last === undefined || rightsTimersRef.current.has(guildId)) return;
      askForListIn(guildId, Math.max(300, last + 60_000 - Date.now()));
    },
    [askForListIn],
  );

  const loadChannels = useCallback(
    async (guildId: string) => {
      const channels = await loadChannelList(guildId);
      // Hydrate emoji index for this guild on first channel-load. Soft
      // failure: a 403 here means the user isn't actually a member
      // (race during permission revocation), and rendering :name:
      // tokens as plain text is a graceful degradation. Other
      // failures we just swallow — no user-facing toast since the
      // emoji feature is supplementary, not critical-path.
      void rest
        .listGuildEmojis(guildId)
        .then((er) => {
          dispatch({ type: 'EMOJIS_SET', guildId, emojis: er.emojis });
        })
        .catch(() => undefined);
      // Same lifecycle for stickers — hydrate on first channel-load
      // for the guild, soft-failure on permission errors.
      void rest
        .listGuildStickers(guildId)
        .then((sr) => {
          dispatch({ type: 'STICKERS_SET', guildId, stickers: sr.stickers });
        })
        .catch(() => undefined);
      return channels;
    },
    [rest, loadChannelList],
  );

  const applyChannelReorder = useCallback(
    (guildId: string, changes: Array<{ id: string; position: number; parentId?: string | null }>) => {
      dispatch({ type: 'CHANNEL_REORDER', guildId, changes });
    },
    [],
  );

  // Persist a locally-computed poll snapshot (the voter's optimistic
  // tallies + their own myVotes) into the canonical message. Gateway
  // poll broadcasts carry no per-recipient vote state, so without this
  // the next MESSAGE_UPDATE resync would wipe the user's selection.
  const setPollLocal = useCallback((channelId: string, messageId: string, poll: Poll) => {
    dispatch({ type: 'POLL_LOCAL_REPLACE', channelId, messageId, poll });
  }, []);

  // The reader's asks for a whole window, per channel (lib/windowAsks): the
  // latest wins whichever answer lands first. Background loads (a poll's or
  // a refocus's first load, a resync) take no ask: they give way to the
  // reader's — a deep-linked jump's window, still on its way, replaced by the
  // newest page a poll asked for after it.
  const [windowAsks] = useState(createWindowAsks);
  // Channels whose history the server doesn't show this person (they may see
  // the channel, and write there, but not read what was written before).
  const historyRefused = useRef(new Set<string>());

  const loadMessages = useCallback(
    async (
      channelId: string,
      opts?: { background?: boolean; onAsk?: (ask: number) => void; ifNotLoaded?: boolean },
    ) => {
      // In the background: no ask of its own. It gives way to the reader's
      // window load — skipped while one is on its way, dropped if they ask
      // for one while it is.
      const background = opts?.background === true;
      if (background && windowAsks.loading(channelId)) return;
      const ask = background ? windowAsks.current(channelId) : windowAsks.ask(channelId);
      // The reader's ask, told at once (before the fetch): see leaveGappedWindow.
      if (!background && ask !== undefined) opts?.onAsk?.(ask);
      if (!background) windowAsks.started(channelId);
      let r: Awaited<ReturnType<typeof rest.listMessages>>;
      try {
        r = await rest.listMessages(channelId, { limit: 50 });
        historyRefused.current.delete(channelId);
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 403)) throw e;
        // Refused, not failed: an empty chat, which shows what comes in from
        // now on. Left unloaded it kept its placeholders for good, over the
        // reader's own messages too. The poll goes on asking for the page.
        const known = historyRefused.current.has(channelId);
        historyRefused.current.add(channelId);
        if (known && appStore.current.loadedChannels.has(channelId)) return;
        r = { messages: [] };
      } finally {
        if (!background) windowAsks.ended(channelId);
      }
      if (!windowAsks.isCurrent(channelId, ask)) return;
      // REST returns newest-first; reverse for chronological render.
      const ordered = [...r.messages].reverse();
      dispatch({
        type: 'MESSAGES_SET',
        channelId,
        messages: ordered,
        reachesTail: true,
        ...(opts?.ifNotLoaded ? { ifNotLoaded: true } : {}),
      });
      if (historyRefused.current.has(channelId)) {
        dispatch({ type: 'MESSAGES_PREPEND', channelId, messages: [], reachedHead: true });
      }
      // Hydrate the saved-message set for these ids so the bookmark
      // icon renders correctly. Fire-and-forget — purely decorative
      // and fine to land a beat after the message bodies.
      const ids = ordered.map((m) => m.id).filter((id) => !id.startsWith('local-'));
      if (ids.length > 0) {
        void rest
          .savedMembership(ids)
          .then((sr) => {
            if (sr.savedIds.length > 0) {
              dispatch({ type: 'SAVED_HYDRATE', messageIds: sr.savedIds });
            }
          })
          .catch(() => undefined);
      }
    },
    [rest, windowAsks],
  );

  const loadMessagesAround = useCallback(
    async (
      channelId: string,
      messageId: string,
      opts?: { keepWindowIfMissing?: boolean; onAsk?: (ask: number) => void },
    ): Promise<{ found: boolean; superseded?: boolean }> => {
      // An ask even when the rows are here already: a window asked for
      // before it (the present, still on its way) must not land over it.
      const ask = windowAsks.ask(channelId, 'around');
      opts?.onAsk?.(ask);
      // Cheap reuse: if the message is already in the current list,
      // skip the round trip. The scroll-to handler picks it up from
      // the existing DOM.
      // Not in a chat not loaded yet: the rows it holds came live (a
      // mention's, a link's to a message just posted), and are no window.
      // Taken there, the jump loaded nothing, the chat stayed on its
      // skeleton, and a background first load later landed the newest page
      // over the jump.
      const existing = appStore.current.messagesByChannel[channelId];
      if (appStore.current.loadedChannels.has(channelId) && existing?.some((m) => m.id === messageId)) {
        return { found: true };
      }
      windowAsks.started(channelId);
      let r: Awaited<ReturnType<typeof rest.listMessages>>;
      try {
        r = await rest.listMessages(channelId, {
          around: messageId,
          limit: 50,
        });
      } catch (e) {
        // Failed after the reader had asked for another window: that one is
        // theirs. Thrown, the jump's fallback (a load of the newest) would
        // take an ask of its own and land over it.
        if (!windowAsks.isCurrent(channelId, ask)) return { found: false, superseded: true };
        throw e;
      } finally {
        windowAsks.ended(channelId);
      }
      const found = r.messages.some((m) => m.id === messageId);
      // The reader asked for another window meanwhile (sent from this one, or
      // jumped again): theirs is the latest, this one goes nowhere.
      if (!windowAsks.isCurrent(channelId, ask)) return { found, superseded: true };
      // `around` on a deleted id answers with its neighbours alone: a reply
      // jump then stays where it is (the caller says so) rather than
      // swapping the reader's window for a spot with nothing to land on.
      if (!found && opts?.keepWindowIfMissing) return { found };
      // `around` returns chronological order from the server (oldest
      // first) — no reverse needed. We REPLACE the current window
      // because mixing two disjoint windows would create gaps that
      // the scroll-up paginator can't bridge.
      // A jump lands on an arbitrary older window — replace, don't union the
      // newest tail on (that would leave a gap between the two windows).
      dispatch({
        type: 'MESSAGES_SET',
        channelId,
        messages: r.messages,
        preserveNewerSurvivors: false,
      });
      return { found };
    },
    [rest, windowAsks],
  );
  const isWindowAskCurrent = useCallback(
    (channelId: string, ask: number) => windowAsks.isCurrent(channelId, ask),
    [windowAsks],
  );
  const supersedeWindowJump = useCallback(
    (channelId: string) => {
      windowAsks.supersedeJump(channelId);
    },
    [windowAsks],
  );

  /**
   * Reconcile an ALREADY-loaded channel against the server: fetch anything
   * newer than the newest message we hold and append it. This is the web
   * analog of the native openChannel self-heal — the open effect only calls
   * loadMessages when a channel is first opened (loadedChannels guard), so a
   * DM the user opened earlier in the session can go stale if a live
   * MESSAGE_CREATE was ever missed (tab/laptop asleep, a silent socket drop, a
   * resume-buffer gap). Without this, re-opening that DM shows the old list
   * until a full page refresh — exactly the reported bug.
   *
   * Append-only via the `after` cursor: never replaces the array, so loaded
   * older history and scroll position survive. MESSAGE_APPEND dedups by id, so
   * a no-gap channel is a cheap no-op fetch. The GET also stamps viewed_at +
   * fires MESSAGE_VIEWED server-side, so opening a DM marks it read promptly.
   */
  const setChannelOnScreen = useCallback((channelId: string, onScreen: boolean) => {
    dispatch({ type: 'CHANNEL_ON_SCREEN', channelId, onScreen });
  }, []);
  const trimChannelMessages = useCallback((channelId: string, keep: number) => {
    dispatch({ type: 'MESSAGES_TRIM', channelId, keep });
  }, []);

  const reconcileChannel = useCallback(
    async (channelId: string, opts?: { fillGap?: boolean }) => {
      // Whether to page a tail-gapped window's gap in from its frontier. The
      // open view's poll passes false while the reader is away from the
      // window's bottom (a reply jump's original up in it), so the gap fills
      // at their pace as they read down to it, not 50 rows a poll into a
      // list nothing trims while it is open. Rows that landed past the gap
      // are still followed below.
      const fillGap = opts?.fillGap ?? true;
      const existing = appStore.current.messagesByChannel[channelId];
      // Nothing loaded yet → a normal first load is correct, in the
      // background: the reader's own (the open's, a jump's) comes first. So
      // for rows that never came with a load (the chat isn't loaded): a send
      // made while the open's jump was on its way (it then lands nowhere), or
      // live rows a closed chat gathered. Paged on from them, the chat stayed
      // on its skeleton for good, the reader's own message hidden.
      const notLoaded = !appStore.current.loadedChannels.has(channelId);
      if (!existing || existing.length === 0 || notLoaded || historyRefused.current.has(channelId)) {
        await loadMessages(channelId, { background: true, ifNotLoaded: notLoaded });
        return;
      }
      // Newest message with a real (server snowflake) id, by value — skip
      // optimistic `local-` placeholders, which the server cursor wouldn't
      // understand.
      const newest = newestConfirmedId(existing);
      if (!newest) {
        await loadMessages(channelId, { background: true });
        return;
      }
      // A tail-gapped chat whose frontier isn't the newest row pages from the
      // frontier: that fills the gap below a live row and lets the mark clear.
      const cursor = reconcileCursor(appStore.current, channelId, newest);
      if (cursor.fromFrontier && fillGap) {
        const fr = await rest.listMessages(channelId, { after: cursor.after, limit: 50 });
        dispatch({ type: 'MESSAGES_MERGE', channelId, messages: fr.messages, from: cursor.after });
        const reached = tailJoinedAt(cursor.after, fr.messages, 50);
        if (reached) {
          dispatch({ type: 'TAIL_REACHED', channelId, throughId: reached });
          return;
        }
        const to = newestConfirmedId(fr.messages);
        if (to) dispatch({ type: 'TAIL_ADVANCE', channelId, from: cursor.after, to });
        // The gap is still filling: also page after the newest row held, so a
        // message newer than it still shows within one poll when the socket
        // delivers nothing (this poll is then the only path). Not from the
        // frontier, so no TAIL_* here.
      }
      const after = newest;
      // A tail-gapped chat whose frontier IS the newest row pages from the
      // frontier here too, so its page takes the same guarded merge: dropped
      // if a resync, jump or full load moved the frontier while it was in
      // flight, and sorted below a live row that landed meanwhile.
      const atFrontier =
        !cursor.fromFrontier &&
        appStore.current.tailGapped.has(channelId) &&
        appStore.current.tailFrontier[channelId] === after;
      // That page IS the gap filling in: held with the frontier's (fillGap).
      if (atFrontier && !fillGap) return;
      const r = await rest.listMessages(channelId, {
        after,
        limit: 50,
      });
      if (cursor.fromFrontier) {
        for (const m of oldestFirst(r.messages)) {
          dispatch({ type: 'MESSAGE_APPEND', channelId, message: m });
        }
        return;
      }
      // An `after`-only page comes back oldest-first (the server's ascending
      // read); sorted anyway, since MESSAGE_APPEND only appends. Reversed, a
      // burst would land newest-before-older and the open DM would ack only
      // the oldest of it — the newer rows on screen would never start their
      // countdown.
      if (atFrontier) {
        dispatch({ type: 'MESSAGES_MERGE', channelId, messages: r.messages, from: after });
      } else {
        for (const m of oldestFirst(r.messages)) {
          dispatch({ type: 'MESSAGE_APPEND', channelId, message: m });
        }
      }
      // A short page leaves nothing newer: the rows from `after` on now reach
      // the tail, so a jump window paged up to it is no longer short of it. A
      // full page moves a jump window's frontier on. Both are no-ops unless
      // `after` is the frontier (not a live row that landed above the gap).
      const through = tailJoinedAt(after, r.messages, 50);
      if (through) {
        dispatch({ type: 'TAIL_REACHED', channelId, throughId: through });
      } else {
        const to = newestConfirmedId(r.messages);
        if (to) dispatch({ type: 'TAIL_ADVANCE', channelId, from: after, to });
      }
    },
    [loadMessages, rest],
  );

  /**
   * BULLETPROOF catch-up for the OPEN conversation. Fetches the LATEST window
   * (no `after` cursor — exactly what re-opening the channel does, the one
   * recovery that always works) and MERGES it via MESSAGE_APPEND, which dedups
   * by id, so it never clobbers loaded history or resets scroll. The after-
   * cursor `reconcileChannel` above can still miss on a return-from-background
   * (a stale/failed cursor fetch, a fetch racing the socket coming back); the
   * plain latest fetch shares none of those failure modes, so a message that
   * slipped through every live path appears the instant the tab regains focus
   * or visibility — no page reload needed.
   */
  const refreshChannelLatest = useCallback(
    async (channelId: string) => {
      const existing = appStore.current.messagesByChannel[channelId];
      if (!existing || existing.length === 0) {
        // In the background: the reader's own window load comes first.
        await loadMessages(channelId, {
          background: true,
          ifNotLoaded: !appStore.current.loadedChannels.has(channelId),
        });
        return;
      }
      // A jump window's frontier (its newest row contiguous with the window),
      // not the newest row held: a live row above the gap is no anchor.
      const frontier = appStore.current.tailGapped.has(channelId)
        ? (appStore.current.tailFrontier[channelId] ?? null)
        : null;
      const r = await rest.listMessages(channelId, { limit: 50 });
      dispatch({
        type: 'MESSAGES_TAIL_PAGE',
        channelId,
        messages: [...r.messages].reverse(),
        full: r.messages.length >= 50,
      });
      // The latest page is the tail. It joins the frontier to it when it is
      // the whole channel (short) or reaches back to the frontier; a full page
      // that doesn't leaves a gap, so the mark stays.
      const through = tailJoinedAt(frontier, r.messages, 50);
      if (through) dispatch({ type: 'TAIL_REACHED', channelId, throughId: through });
    },
    [loadMessages, rest],
  );

  /**
   * Full open-window RESYNC for an already-loaded channel. This is the
   * MUTATION twin of refreshChannelLatest above, not a replacement for it:
   * both fetch the tail, but refreshChannelLatest merges via MESSAGE_APPEND
   * (dedups by id, so it can only ADD messages it doesn't have) while this
   * REPLACES the loaded window, healing mutations that landed on rows the
   * client ALREADY holds — edits, deletes, reactions, and read-receipts.
   *
   * That's precisely what the reconnect resync needs and what neither
   * refreshChannelLatest nor the append-only reconcileChannel can do: a fresh
   * IDENTIFY (RESUME failed) replays no MESSAGE_UPDATE / MESSAGE_DELETE /
   * REACTION / *_VIEWED for the outage, so an append-merge returning zero new
   * messages still leaves the open DM showing stale text / stuck 'Delivered' /
   * wrong reaction counts / the ghost of a deleted message until a hard
   * refresh. The two compose safely if both run (a reconnect that coincides
   * with the tab regaining visibility): whichever lands last converges on the
   * same server tail, since APPEND dedups and REPLACE takes server truth.
   *
   * Anchors the `around=<id>` window on the newest real (server snowflake) id
   * so the refetched window is the same tail the user is viewing — which also
   * means MESSAGES_SET's default `preserveNewerSurvivors` is the behavior we
   * want here (unlike loadMessagesAround's jump to an older window, which
   * opts out): any REAL row newer than the fetched tail that landed during the
   * round trip is unioned back by the reducer, so we don't re-implement that.
   * Optimistic `local-` placeholders are carried forward by the reducer too,
   * after the survivors, from the list as it is when the page lands: taken
   * from the list as it was when the page was asked for, a placeholder its
   * send's 201 had already swapped out came back as a second copy of the
   * message.
   * No-op when nothing is loaded (a normal first open handles that) or only
   * optimistic rows exist.
   *
   * A window behind the present by more than the page's newer half (the
   * outage was busy) pages on to the present first, in a chat that isn't a
   * jump window: the rows that came live sit past the ones the page didn't
   * reach, a hole nothing marked (the poll pages on from the newest row). Too
   * far behind, the newest page takes the window's place. A jump window's gap
   * is marked (its frontier), and is filled from there as the reader reads
   * down to it.
   */
  const resyncChannelWindow = useCallback(
    async (channelId: string) => {
      const existing = appStore.current.messagesByChannel[channelId];
      if (!existing || existing.length === 0) return;
      // The newest real row, by value, anchors the window; optimistic `local-`
      // rows the server cursor wouldn't understand are skipped.
      const anchor = newestConfirmedId(existing);
      if (!anchor) return; // only optimistic rows — nothing server-side to heal
      // One of the reader's window loads is on its way (a jump, the present):
      // wait for it. One that lands brings fresh rows of its own (the window
      // stamp moves) and needs no heal; one that lands nowhere (superseded,
      // failed, a jump to a deleted message keeping the window) leaves the
      // window as it was, still to heal. Skipped outright, nothing healed it
      // until the next reconnect.
      // The window replaced outright meanwhile (a jump, the present: fresh
      // rows of their own) is no longer the one this heal is for. A trim is
      // no reason (the heal keeps whatever older rows are there), and an ask
      // that replaced nothing (a jump to a row on screen, a send) leaves it:
      // the heal keeps every row above its page (keepOlder), the one jumped
      // to included. Checked again in the reducer, on state never stale.
      const front = windowSetStamp(appStore.current, channelId);
      for (let i = 0; i < 80 && windowAsks.loading(channelId); i++) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (windowAsks.loading(channelId)) return;
      if (windowSetStamp(appStore.current, channelId) !== front) return;
      const r = await rest.listMessages(channelId, {
        around: anchor,
        limit: 50,
      });
      // `around` returns chronological order (oldest-first) — no reverse.
      let rows = r.messages;
      // The newer half came back full (the server sends up to 24 rows after
      // an anchor it has, 25 after one deleted): the window may be further
      // behind the present than that. See the doc comment.
      const anchorN = BigInt(anchor);
      const newerHalf = rows.filter((m) => /^\d+$/.test(m.id) && BigInt(m.id) > anchorN).length;
      let behind = newerHalf >= HEAL_NEWER_HALF && !appStore.current.tailGapped.has(channelId);
      for (let i = 0; behind && i < HEAL_CATCHUP_PAGES; i++) {
        const after = newestConfirmedId(rows);
        if (!after) break;
        // `after` pages walk forward, oldest first.
        const more = await rest.listMessages(channelId, { after, limit: HEAL_CATCHUP_PAGE });
        rows = [...rows, ...more.messages];
        behind = more.messages.length >= HEAL_CATCHUP_PAGE;
      }
      if (windowSetStamp(appStore.current, channelId) !== front) return;
      if (!appStore.current.messagesByChannel[channelId]?.some((m) => m.id === anchor)) return;
      if (behind) {
        const latest = await rest.listMessages(channelId, { limit: 50 });
        dispatch({
          type: 'MESSAGES_SET',
          channelId,
          messages: [...latest.messages].reverse(),
          reachesTail: true,
          front,
          anchorId: anchor,
        });
        return;
      }
      dispatch({ type: 'MESSAGES_SET', channelId, messages: rows, keepOlder: true, front, anchorId: anchor });
    },
    [rest, windowAsks],
  );

  /**
   * Load older messages for the given channel — called from the
   * Scroller when the user scrolls near the top. We use the oldest
   * locally-known message id as the `before` cursor. The server
   * returns up to `limit` messages older than that id. If fewer than
   * the page size came back, the channel head has been reached and
   * we mark the channel olderExhausted so future scroll-ups short-
   * circuit.
   *
   * Re-entrancy: we ignore calls for a channel that's already loading
   * older messages (loadingOlder set membership). This prevents a
   * scroll handler that fires multiple times in quick succession from
   * racing two requests.
   */
  const loadOlderMessages = useCallback(
    async (channelId: string): Promise<{ added: number; dropped?: boolean }> => {
      // Guard against re-entry.
      if (appStore.current.loadingOlder.has(channelId)) return { added: 0 };
      if (appStore.current.olderExhausted.has(channelId)) return { added: 0 };
      const existing = appStore.current.messagesByChannel[channelId];
      if (!existing || existing.length === 0) return { added: 0 };
      const oldestId = oldestSentId(existing);
      if (!oldestId) return { added: 0 };
      const front = windowFrontStamp(appStore.current, channelId);

      dispatch({ type: 'LOADING_OLDER_BEGIN', channelId });
      try {
        const PAGE = 50;
        const r = await rest.listMessages(channelId, {
          before: oldestId,
          limit: PAGE,
        });
        // REST returns newest-first relative to the page; reverse so
        // the oldest of the returned set comes first when prepended.
        const ordered = [...r.messages].reverse();
        // The window was replaced while the page was on its way (the reducer
        // drops it too): nothing went in, and the caller may ask again.
        if (
          windowFrontStamp(appStore.current, channelId) !== front ||
          !appStore.current.messagesByChannel[channelId]?.length
        ) {
          return { added: 0, dropped: true };
        }
        dispatch({
          type: 'MESSAGES_PREPEND',
          channelId,
          messages: ordered,
          reachedHead: r.messages.length < PAGE,
          front,
        });
        return { added: ordered.length };
      } finally {
        dispatch({ type: 'LOADING_OLDER_END', channelId });
      }
    },
    [rest],
  );

  const loadMembers = useCallback(
    async (guildId: string) => {
      const r = await rest.listMembers(guildId, { limit: 200 });
      dispatch({ type: 'MEMBERS_SET', guildId, members: r.members });
    },
    [rest],
  );

  const loadRoles = useCallback(
    async (guildId: string): Promise<Role[]> => {
      const r = await rest.listRoles(guildId);
      dispatch({ type: 'ROLES_SET', guildId, roles: r.roles });
      return r.roles;
    },
    [rest],
  );

  const loadGuildEvents = useCallback(
    async (guildId: string): Promise<ScheduledEvent[]> => {
      // Default to upcoming + active only; admin UI can request the
      // full set including completed via its own call site if needed.
      const r = await rest.listGuildEvents(guildId, { includeArchived: false });
      dispatch({ type: 'EVENTS_SET', guildId, events: r.events });
      return r.events;
    },
    [rest],
  );

  // Pending pokes: a per-DM counter bumped by everything that moves a DM's
  // pending poke here (a live POKE or POKE_STATE, our own answer, a dismiss,
  // marking it seen). The DM list says what was pending when the server read
  // it, so on a DM whose counter moved while the list was in flight, what we
  // hold is newer than the list — and DMS_SET keeps it (mergeDmListPokes).
  const pokeEpochRef = useRef(new Map<string, number>());
  const bumpPokeEpoch = useCallback((channelId: string) => {
    const m = pokeEpochRef.current;
    m.set(channelId, (m.get(channelId) ?? 0) + 1);
  }, []);
  // The ids of the last pokes received (servers with features.poke_state
  // send one). The same POKE delivered twice — a resume replaying what we
  // already had — must neither toast again nor bring back a poke answered or
  // dismissed since. Insertion-ordered, so the oldest go first.
  const handledPokeIdsRef = useRef(new Set<string>());

  const loadDMs = useCallback(async () => {
    const before = new Map(pokeEpochRef.current);
    const r = await rest.listDMs();
    const keepPokes: string[] = [];
    for (const [cid, epoch] of pokeEpochRef.current) {
      if (before.get(cid) !== epoch) keepPokes.push(cid);
    }
    dispatch({ type: 'DMS_SET', channels: r.channels, keepPokes });
  }, [rest]);

  const loadReadStates = useCallback(async () => {
    const r = await rest.listReadStates();
    dispatch({ type: 'READ_STATES_SET', readStates: r.readStates });
  }, [rest]);

  const loadNotificationOverrides = useCallback(async () => {
    const r = await rest.listNotificationOverrides();
    dispatch({ type: 'NOTIF_OVERRIDES_SET', overrides: r.overrides });
  }, [rest]);

  const loadRelationships = useCallback(async () => {
    const r = await rest.listRelationships();
    dispatch({ type: 'RELATIONSHIPS_SET', relationships: r.relationships });
  }, [rest]);

  const loadDmNicknames = useCallback(async () => {
    const r = await rest.getDmNicknames();
    dispatch({ type: 'DM_NICKNAMES_SET', nicknames: r.nicknames });
  }, [rest]);

  /**
   * Set (non-empty) or clear (null) a personal DM nickname for a user. Updates
   * local state optimistically then fires the REST mutation; reverts on failure.
   */
  const setDmNickname = useCallback(
    async (userId: string, nickname: string | null) => {
      const prev = appStore.current.dmNicknames[userId] ?? null;
      dispatch({ type: 'DM_NICKNAME_SET', userId, nickname });
      try {
        if (nickname && nickname.trim()) await rest.setDmNickname(userId, nickname.trim());
        else await rest.clearDmNickname(userId);
      } catch (e) {
        dispatch({ type: 'DM_NICKNAME_SET', userId, nickname: prev });
        throw e;
      }
    },
    [rest],
  );

  const loadSupervision = useCallback(async () => {
    const r = await rest.familyMe();
    dispatch({ type: 'SUPERVISION_SET', supervision: r });
  }, [rest]);

  const replaceUser = useCallback((u: PublicUser) => {
    dispatch({ type: 'USER_REPLACE', user: u });
  }, []);

  const mergeChannelVoiceStates = useCallback(
    (channelId: string, voiceStates: VoiceState[]) => {
      dispatch({ type: 'VOICE_STATES_MERGE_CHANNEL', channelId, voiceStates });
    },
    [],
  );

  // See AppStateValue.hangUpCall; the body is runHangUpCall.
  const selfIdForVoice = user?.id ?? null;
  const hangUpCall = useCallback(
    (channelId: string, opts?: HangUpCallOptions): Promise<boolean> =>
      runHangUpCall(
        {
          state: appStore.current,
          getState: () => appStore.current,
          selfId: selfIdForVoice,
          dispatch,
          rest,
          teardown: () => void hangUpVoice(),
          joinedAgain: (id) => isSelfVoiceTarget(id) && !isVoiceJoinCancelled(id),
          toast: (message) => toasts.push(message, 'error'),
          retryDelayMs: HANGUP_RETRY_MS,
          backgroundRetryDelaysMs: HANGUP_BACKGROUND_RETRY_MS,
        },
        channelId,
        opts,
      ),
    [rest, toasts, selfIdForVoice],
  );

  // The OS / browser media controls' Hang Up (lock screen, Chrome's media
  // hub, picture-in-picture) is a hang-up like the in-app buttons: through
  // hangUpCall, so the server hears about it too.
  useEffect(() => {
    setSystemHangupHandler((channelId) => void hangUpCall(channelId));
    return () => setSystemHangupHandler(null);
  }, [hangUpCall]);

  /**
   * IN-CALL ROSTER RECONCILE — the missing safety net.
   *
   * The voice roster was EVENT-ONLY: built from VOICE_STATE_UPDATE frames plus
   * the snapshot in your own join response. Messages have three layers of
   * catch-up (3s poll, focus refetch, resume reconcile); voice states had ZERO.
   * So a single dropped frame left a participant permanently invisible while
   * their audio played — LiveKit is a separate transport with its own
   * reconnect, which is exactly why you can hear someone you cannot see.
   *
   * While connected to a voice channel this re-reads the authoritative roster
   * every 10s, and immediately on window focus and on regaining network. The
   * GET is side-effect free and the merge is idempotent, so a redundant call
   * costs one small query and changes nothing.
   *
   * 10s, not 3s: unlike messages (where staleness is read as "my message never
   * sent"), a roster row is low-stakes and this runs for the whole call.
   * Focus/online cover the case that actually bites — a desktop window that sat
   * unfocused while the gateway went quiet.
   */
  useEffect(() => {
    if (!token) return;
    let cancelled = false;

    const reconcile = async (): Promise<void> => {
      try {
        // Dynamic import, matching the other voice touchpoints in this file —
        // a static one would create an AppState <-> voice cycle.
        const voiceMod = await import('../lib/voice');
        const channelId = voiceMod.getConnectedChannelId();
        if (!channelId || cancelled) return;
        const { voiceStates } = await rest.listVoiceStates(channelId);
        if (cancelled) return;
        // Re-check the channel: a leave/switch can land mid-flight, and
        // applying a stale channel's roster would resurrect ghosts.
        if (voiceMod.getConnectedChannelId() !== channelId) return;
        dispatch({ type: 'VOICE_STATES_MERGE_CHANNEL', channelId, voiceStates });
      } catch {
        // Best-effort: a failed reconcile leaves the event-driven state as-is.
      }
    };

    const id = window.setInterval(() => void reconcile(), 10_000);
    const onFocus = (): void => void reconcile();
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onFocus);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onFocus);
    };
  }, [token, rest]);

  /**
   * Toggle the saved state of a message. Optimistic dispatch first
   * (the bookmark icon flips immediately), then REST. On failure,
   * roll back the dispatch and toast.
   */
  const toggleSavedMessage = useCallback(
    async (messageId: string) => {
      const wasSaved = appStore.current.savedMessageIds.has(messageId);
      const nextSaved = !wasSaved;
      dispatch({ type: 'SAVED_TOGGLE', messageId, saved: nextSaved });
      try {
        if (nextSaved) await rest.saveMessage(messageId);
        else await rest.unsaveMessage(messageId);
      } catch (e) {
        // Revert and surface the error. Idempotent so a retry from
        // the user works; we don't auto-retry to avoid spamming the
        // server on a flaky network.
        dispatch({ type: 'SAVED_TOGGLE', messageId, saved: wasSaved });
        toasts.push(
          e instanceof ApiError
            ? e.message
            : nextSaved
              ? 'Could not save message'
              : 'Could not remove bookmark',
          'error',
        );
      }
    },
    [rest, toasts],
  );

  /**
   * Bulk-fetch membership for a list of message ids and merge the
   * results into the saved set. Called on initial channel load so
   * the bookmark icon renders correctly for already-saved messages.
   * Silently degrades on error (saved icons just stay outlined
   * until the user re-renders); not worth toasting.
   */
  const hydrateSavedMembership = useCallback(
    async (messageIds: string[]) => {
      if (messageIds.length === 0) return;
      try {
        const r = await rest.savedMembership(messageIds);
        if (r.savedIds.length > 0) {
          dispatch({ type: 'SAVED_HYDRATE', messageIds: r.savedIds });
        }
      } catch {
        // best-effort; not worth surfacing
      }
    },
    [rest],
  );

  const setNotificationOverride = useCallback(
    async (
      targetType: 'guild' | 'channel',
      targetId: string,
      level: 'all' | 'mentions' | 'nothing' | null,
    ) => {
      // Optimistic local mutation so the toggle UI flips instantly.
      dispatch({ type: 'NOTIF_OVERRIDE_SET', targetType, targetId, level });
      await rest.setNotificationOverride(targetType, targetId, level);
    },
    [rest],
  );

  /**
   * Optimistically advance the local marker to messageId, then send the ack
   * to the server. The reducer's monotonic guard means an in-flight server
   * response that lands after a newer optimistic update won't roll us back.
   * On REST failure we DON'T revert — the next CHANNEL_ACK from the server
   * will reconcile if the marker actually didn't move, and surfacing a
   * "your read marker rolled back" toast would be more confusing than
   * useful.
   */
  const ackChannel = useCallback(
    async (channelId: string, messageId: string) => {
      // Reading a channel clears its delivered OS notifications from
      // Notification Center / the lock screen. Done before the snowflake
      // guard so it fires on every read, even if the marker id is somehow
      // an optimistic placeholder.
      clearChannelNotifications(channelId);
      // On a server without features.poke_state, reading the conversation
      // clears its poke, as it always did. With it, only answering does.
      dispatch({ type: 'POKE_LEGACY_CLEAR', channelId });
      // Defensive: reject any non-snowflake id outright. Optimistic
      // local-prefixed ids would crash the bigint comparison in the
      // READ_STATE_UPSERT reducer, AND would 400 on the server's ack
      // route which validates as snowflake. The MessageView call site
      // also filters these out, but a second safety net here means
      // any future caller can't accidentally trigger the same bug.
      if (!/^\d+$/.test(messageId)) return;
      dispatch({
        type: 'READ_STATE_UPSERT',
        readState: { channelId, lastMessageId: messageId, mentionCount: 0 },
      });
      try {
        await rest.ack(channelId, messageId);
      } catch {
        // Silent — the gateway is the source of truth for read-state
        // reconciliation. Logging to console for the operator's benefit.
        // (No toast — acks happen frequently and silently in the
        // background; surfacing failures would be noisy.)
        // eslint-disable-next-line no-console
        console.warn('[ack] failed for channel', channelId);
      }
    },
    [rest],
  );

  // ── Pending pokes (lib/pendingPokes) ──────────────────────────────────

  const pokeDmOpened = useCallback((channelId: string) => {
    dispatch({ type: 'POKE_LEGACY_CLEAR', channelId });
  }, []);

  const markPokeSeen = useCallback(
    (channelId: string) => {
      // The conversation is in front of the user: its banners in the
      // notification centre have done their job — a poke's too, which no
      // ack would ever close (a poke creates no message).
      clearChannelNotifications(channelId);
      const p = appStore.current.pendingPokes[channelId];
      if (!p || p.seen) return;
      bumpPokeEpoch(channelId);
      dispatch({ type: 'POKE_PENDING_SEEN', channelId });
      // A poke the server keeps: listing the DM's pokes is what marks it seen
      // there, which tells our other devices (POKE_STATE). Best-effort: if it
      // fails, the next DM list says unseen and the pill pops once more,
      // nothing worse. (An older server's poke is only marked seen here.)
      if (!isLegacyPoke(p)) void rest.listPokes(channelId).catch(() => undefined);
    },
    [rest, bumpPokeEpoch],
  );

  const sendPoke = useCallback(
    async (channelId: string, pokeType: string) => {
      await rest.poke(channelId, pokeType);
      // The server answered the poke waiting for us in this DM as it stored
      // ours. Our POKE's echo and a POKE_STATE say the same while the socket
      // is up; this covers it when it isn't.
      bumpPokeEpoch(channelId);
      dispatch({ type: 'POKE_PENDING_REMOVE', channelId });
    },
    [rest, bumpPokeEpoch],
  );

  const dismissPoke = useCallback(
    async (channelId: string) => {
      const prev = appStore.current.pendingPokes[channelId];
      bumpPokeEpoch(channelId);
      dispatch({ type: 'POKE_PENDING_REMOVE', channelId });
      // An older server's poke isn't kept there, so there's nothing to tell
      // it: dismissing is local, as closing the toast always was.
      if (!prev || isLegacyPoke(prev)) return;
      try {
        await rest.dismissPoke(channelId);
      } catch (e) {
        // A server without the route, or a DM we're no longer in: dismissed
        // here, which is all there is to do.
        if (e instanceof ApiError && e.status === 404) return;
        if (prev) {
          bumpPokeEpoch(channelId);
          dispatch({ type: 'POKE_PENDING_RESTORE', channelId, pending: prev });
        }
        throw e;
      }
    },
    [rest, bumpPokeEpoch],
  );

  const loadPokeHistory = useCallback(
    async (channelId: string) => {
      const r = await rest.listPokes(channelId);
      // The listing marked them seen on the server; say so here too.
      if (appStore.current.pendingPokes[channelId]) {
        bumpPokeEpoch(channelId);
        dispatch({ type: 'POKE_PENDING_SEEN', channelId });
      }
      return r.pokes;
    },
    [rest, bumpPokeEpoch],
  );

  // ── Disappearing messages: the per-DM timer ───────────────────────────
  //
  // Bumped per channel by every DM_SETTINGS_UPDATE and own save. A
  // getDmSettings that started before the latest bump is stale (the event
  // or save it raced is newer), so its value is dropped.
  const dmTimerEpochRef = useRef(new Map<string, number>());
  const bumpDmTimerEpoch = useCallback((channelId: string) => {
    const m = dmTimerEpochRef.current;
    m.set(channelId, (m.get(channelId) ?? 0) + 1);
  }, []);

  const loadDmSettings = useCallback(
    async (channelId: string) => {
      const epoch = dmTimerEpochRef.current.get(channelId) ?? 0;
      const r = await rest.getDmSettings(channelId);
      if ((dmTimerEpochRef.current.get(channelId) ?? 0) === epoch) {
        dispatch({ type: 'DM_TIMER_SET', channelId, seconds: r.ttlSecondsAfterRead ?? null });
      }
      return r;
    },
    [rest],
  );

  const saveDmTimer = useCallback(
    async (channelId: string, seconds: number | null) => {
      const prev = appStore.current.dmTimers[channelId];
      bumpDmTimerEpoch(channelId);
      dispatch({ type: 'DM_TIMER_SET', channelId, seconds });
      try {
        const r = await rest.updateDmSettings(channelId, seconds);
        const confirmed = r.ttlSecondsAfterRead ?? null;
        bumpDmTimerEpoch(channelId);
        dispatch({ type: 'DM_TIMER_SET', channelId, seconds: confirmed });
        return confirmed;
      } catch (e) {
        // Revert — unless a DM_SETTINGS_UPDATE landed meanwhile; that one
        // is the server's word and stays.
        if (appStore.current.dmTimers[channelId] === seconds) {
          bumpDmTimerEpoch(channelId);
          if (prev !== undefined) dispatch({ type: 'DM_TIMER_SET', channelId, seconds: prev });
          // Nothing known to go back to — ask the server.
          else void loadDmSettings(channelId).catch(() => undefined);
        }
        throw e;
      }
    },
    [rest, bumpDmTimerEpoch, loadDmSettings],
  );

  // ── Zekk Pet: the per-DM pet ──────────────────────────────────────────
  //
  // Same staleness rule as the timer: bumped per channel by every
  // DM_PET_UPDATE and own change, and a getDmPet that started before the
  // latest bump keeps the newer pet (its eligibility and streak still apply).
  const dmPetEpochRef = useRef(new Map<string, number>());
  const bumpDmPetEpoch = useCallback((channelId: string) => {
    const m = dmPetEpochRef.current;
    m.set(channelId, (m.get(channelId) ?? 0) + 1);
  }, []);

  const loadDmPet = useCallback(
    async (channelId: string) => {
      const epoch = dmPetEpochRef.current.get(channelId) ?? 0;
      const r = await rest.getDmPet(channelId);
      const keepPet = (dmPetEpochRef.current.get(channelId) ?? 0) !== epoch;
      dispatch({ type: 'DM_PET_STATE_SET', channelId, petState: r, keepPet });
      return r;
    },
    [rest],
  );

  const changeDmPet = useCallback(
    async (channelId: string, change: DmPetChange) => {
      const epoch = dmPetEpochRef.current.get(channelId) ?? 0;
      try {
        const r =
          change.kind === 'invite'
            ? await rest.inviteDmPet(channelId)
            : change.kind === 'accept'
              ? await rest.acceptDmPet(channelId)
              : change.kind === 'decline'
                ? await rest.declineDmPet(channelId)
                : await rest.renameDmPet(channelId, change.name);
        // A DM_PET_UPDATE came in meanwhile: the server publishes the
        // change's own event before it answers, and one socket keeps order,
        // so the pet from events is this change's or a newer one (a send
        // that fed it while we waited). The answer may be older; leave it.
        // No event (socket down, a no-op rename): the answer goes in.
        if ((dmPetEpochRef.current.get(channelId) ?? 0) === epoch) {
          bumpDmPetEpoch(channelId);
          dispatch({ type: 'DM_PET_SET', channelId, pet: r.pet });
        }
        // No pet any more: whether the DM may invite again (and its streak)
        // only comes with a fetch.
        if (r.pet === null) void loadDmPet(channelId).catch(() => undefined);
        return r.pet;
      } catch (e) {
        // A 409 / 404 means this view was behind (the other person invited
        // or accepted first, the invite expired …): resync, then report.
        void loadDmPet(channelId).catch(() => undefined);
        throw e;
      }
    },
    [rest, bumpDmPetEpoch, loadDmPet],
  );

  /**
   * Optimistically apply a relationship change to local state. Caller
   * is responsible for firing the REST mutation; we expose this so
   * UIs (ProfileCard, friend list) can update the global view as
   * they act, instead of waiting for the next loadRelationships()
   * round-trip. Pass `null` to remove a relationship row entirely.
   */
  const applyRelationship = useCallback(
    (
      user: PublicUser,
      type: 'friend' | 'incoming_request' | 'outgoing_request' | 'blocked' | null,
    ) => {
      if (type === null) {
        dispatch({ type: 'RELATIONSHIP_REMOVE', userId: user.id });
      } else {
        dispatch({
          type: 'RELATIONSHIP_UPSERT',
          relationship: { type, createdAt: new Date().toISOString(), user },
        });
      }
      // A block or unblock opens or closes the pet actions of our DM with
      // them (GET's canAct), and no event says so: re-read its pet. The
      // callers apply this once their REST change has answered, so the
      // fetch sees it.
      for (const channelId of petDmIdsWithUser(appStore.current, user.id)) {
        void loadDmPet(channelId).catch(() => undefined);
      }
    },
    [loadDmPet],
  );

  // ── Disappearing messages: local expiry ───────────────────────────────
  //
  // ONE timer for the whole app (scheduleExpiry), armed for the earliest
  // future deadline; each run drops everything already due from every loaded
  // channel in a single MESSAGES_EXPIRE (which re-checks the time itself) and
  // re-arms. Background tabs throttle timers, so coming back to the tab runs
  // it at once. The server's sweep MESSAGE_DELETE stays the authoritative
  // removal (and the only one for an author whose reader has read receipts
  // off, who never learns the deadline).
  //
  // The server-clock offset is seeded from every REST response's `Date`
  // header (SERVER_DATE) until a MESSAGE_EXPIRY gives the precise one. The
  // listener runs just before each request settles, so a message page's
  // `expiresAt` is ingested with the offset its own response carried.
  useEffect(
    () =>
      rest.onServerDate((serverMs, receivedAt) => {
        dispatch({ type: 'SERVER_DATE', serverMs, receivedAt });
      }),
    [rest],
  );
  const expiryDeadlines = useSelected(appStore, selectExpiryDeadlines);
  const clockOffsetMs = useSelected(appStore, clockOffsetOf);
  useEffect(() => {
    // Nothing counting down (every chat without disappearing messages).
    if (Object.keys(expiryDeadlines).length === 0) return;
    const scheduler = scheduleExpiry({
      deadlines: expiryDeadlines,
      offsetMs: clockOffsetMs,
      expire: () => dispatch({ type: 'MESSAGES_EXPIRE' }),
    });
    const onWake = () => {
      if (document.visibilityState === 'visible') scheduler.recheck();
    };
    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('focus', onWake);
    return () => {
      scheduler.cancel();
      document.removeEventListener('visibilitychange', onWake);
      window.removeEventListener('focus', onWake);
    };
  }, [expiryDeadlines, clockOffsetMs]);

  // ── Optimistic message sending ────────────────────────────────────────
  //
  // The user shouldn't wait 200ms for the server before seeing their own
  // message in the stream. We insert a placeholder bubble immediately
  // with a temp id, then either replace it with the server-issued row
  // on success or mark it failed on error. The send's whole input (and,
  // once built, the upload it makes) is kept on a parallel map keyed by
  // localId so a Retry replays exactly that send without re-prompting the
  // user for the same upload.
  //
  // sendMessageOptimistic resolves as soon as the placeholder is in the
  // chat, so the composer clears at once — like iOS and Android — while
  // the upload carries on behind the bubble: its progress (rings, "Uploading
  // 42%", Processing) lives in state/uploadProgress, outside this reducer,
  // and the bubble's × cancels it (cancelUpload).

  const pendingSendsRef = useRef<Map<string, PendingSend>>(new Map());
  /** Text-only sends per channel, chained so they reach the server in the
      order they were sent. The composer used to hold every send until the
      previous one's response landed; now that it clears at once, two quick
      messages would otherwise race each other there. Attachment sends don't
      join the chain (an upload can take minutes): a text sent meanwhile
      lands first, as on iOS. Each waits at most SEND_CHAIN_MAX_WAIT_MS for
      the one before it, so one hung request can't stall the rest. */
  const sendChainRef = useRef<Map<string, Promise<void>>>(new Map());
  /** Tries the user cancelled, by attemptId (servers with READY
      features.send_attempts echo it). The × can race the last bytes of the
      body, so such a try can still post its message: the MESSAGE_CREATE
      echo carrying its attemptId is deleted rather than shown (cancelled
      means not sent). Entries expire after a few minutes. */
  const cancelledAttemptsRef = useRef<Set<string>>(new Set());
  /** The same, by nonce: a cancelled FIRST try's (the nonce is its own), or
      any cancelled try's on a server without send_attempts — which stores
      every try anew and echoes no attemptId. Never a Retry's on a server
      with it: that nonce is shared with the first try, whose message may
      have been delivered (its echo can come late, replayed on a resume) and
      isn't the cancel's to take back. */
  const cancelledNoncesRef = useRef<Set<string>>(new Set());

  /** A send is over (landed, or cancelled / discarded): free its previews
      and forget it. */
  const forgetSend = useCallback((localId: string) => {
    const send = pendingSendsRef.current.get(localId);
    if (send) for (const url of send.blobUrls) URL.revokeObjectURL(url);
    pendingSendsRef.current.delete(localId);
  }, []);

  const [landed, setLanded] = useState<readonly { channelId: string; messageId: string }[]>([]);

  // A send can arrive with nothing to say so: its answer lost, and its echo,
  // too, in an outage longer than a session can be resumed. A page has the
  // nonce on our own messages, so the one that brings it ends the send, and the
  // message takes the bubble's place. One we cancelled is deleted, as its echo
  // would be (where that is too late, in a direct chat, it stays: it was sent).
  useEffect(() => {
    let seen = appStore.current.messagesByChannel;
    return appStore.subscribe(() => {
      const lists = appStore.current.messagesByChannel;
      if (lists === seen) return;
      seen = lists;
      if (pendingSendsRef.current.size === 0 && cancelledNoncesRef.current.size === 0) return;
      for (const { id, channelId, nonce } of Object.values(lists).flat()) {
        if (!nonce) continue;
        if (pendingSendsRef.current.has(nonce)) {
          forgetSend(nonce);
          setLanded((all) => [...all, { channelId, messageId: nonce }]);
        }
        if (cancelledNoncesRef.current.delete(nonce)) void rest.deleteMessage(channelId, id).catch(() => undefined);
      }
    });
  }, [appStore, rest, forgetSend]);

  // Its bubble goes when the page has been drawn, and before both are seen. In
  // one go with an older page, the list would take the difference for the rows
  // that came in front (virtua's shift), and everything moved by its height.
  useLayoutEffect(() => {
    if (landed.length === 0) return;
    for (const bubble of landed) dispatch({ type: 'MESSAGE_REMOVE', ...bubble });
    setLanded((all) => all.slice(landed.length));
  }, [landed, dispatch]);

  /**
   * One try of a send: build its upload if it isn't built yet (under E2EE:
   * encrypt each file, its dims and encrypted thumbnail; otherwise read the
   * images' dims), then POST the whole input. Never throws: a failure marks
   * the bubble failed (Retry / Discard) with a toast where the server said
   * why; a cancel removes the bubble.
   */
  const attemptSend = useCallback(
    async (localId: string): Promise<void> => {
      const send = pendingSendsRef.current.get(localId);
      if (!send) return;
      const { channelId, input } = send;
      const files = input.files ?? [];
      send.tries += 1;
      const firstTry = send.tries === 1;
      // This try's own id, beside the nonce every try shares.
      const attemptId = newAttemptId();
      // Only attachment sends report progress (a text send is one small
      // request) and only they can be cancelled.
      const tracked = files.length > 0;
      const signal = tracked ? beginUpload(localId, files.length) : undefined;
      try {
        let upload = send.upload;
        if (!upload) {
          upload = await prepareUpload(localId, input, signal);
          // Kept for a Retry: the same bytes again.
          send.upload = upload;
        }
        if (signal?.aborted) throw new ApiError(0, 'ABORTED', 'The upload was cancelled.');
        if (tracked) {
          const parts = uploadParts(upload);
          setUploadParts(localId, parts.partSizes, parts.fileParts);
          setUploadPhase(localId, 'uploading');
        }
        const r = await rest.sendMessage(
          channelId,
          buildSendRequest(input, upload, localId, attemptId),
          tracked
            ? {
                onUploadProgress: (loaded, total) => setUploadBytes(localId, loaded, total),
                // Every byte is up: the server is storing the files and making
                // thumbnails until it answers (and a cancel can't stop it now).
                onUploadComplete: () => setUploadPhase(localId, 'processing'),
                signal,
              }
            : undefined,
        );
        dispatch({
          type: 'MESSAGE_REPLACE_LOCAL',
          channelId,
          localId,
          message: r.message,
        });
        // Free object URLs once the real DTO has the real CDN URLs.
        forgetSend(localId);
      } catch (err) {
        if ((err instanceof ApiError && err.code === 'ABORTED') || signal?.aborted) {
          // Cancelled from the bubble: it goes, and this try sends nothing.
          // Should its request have reached the server anyway, its echo is
          // deleted: known by this try's attemptId, or by the nonce when no
          // other try shares it (cancelledNoncesRef).
          const attempts = gateway?.getFeatures().send_attempts === true;
          if (attempts) {
            cancelledAttemptsRef.current.add(attemptId);
            setTimeout(() => cancelledAttemptsRef.current.delete(attemptId), CANCELLED_NONCE_TTL_MS);
          }
          if (firstTry || !attempts) {
            cancelledNoncesRef.current.add(localId);
            setTimeout(() => cancelledNoncesRef.current.delete(localId), CANCELLED_NONCE_TTL_MS);
          }
          dispatch({ type: 'MESSAGE_REMOVE', channelId, messageId: localId });
          forgetSend(localId);
          toasts.push(
            // A cancelled Retry after a try that may have got through (its
            // answer lost): that message stays sent. (Without send_attempts
            // the shared nonce takes back whichever arrives after this.)
            attempts && send.mayHaveLanded
              ? 'Upload cancelled. If an earlier try got through, that one stays sent.'
              : "Upload cancelled — the message wasn't sent.",
            'info',
          );
          return;
        }
        if (mayHaveStored(err)) send.mayHaveLanded = true;
        if (isDeletedSince(err)) send.wasDeleted = true;
        dispatch({ type: 'MESSAGE_MARK_FAILED', channelId, localId });
        if (err instanceof AttachmentEncryptionError) {
          // Never fall back to plaintext under E2EE — fail the bubble.
          toasts.push('Could not encrypt attachment — message not sent.', 'error');
          return;
        }
        // A refusal the server explains is toasted; a network blip or a 5xx
        // leaves the bubble's Retry as the signal.
        const toast = sendFailureToast(err);
        if (toast) toasts.push(toast.message, toast.kind);
      } finally {
        if (tracked) endUpload(localId);
      }
    },
    [rest, gateway, toasts, forgetSend],
  );

  // Told that a chat is encrypted now, or supervised: from the next try on this
  // tab sends what the chat takes. Whatever it was that got refused, a message,
  // an edit, a forward or a scheduled one.
  useEffect(
    () =>
      rest.onRefusal((refusal) => {
        if (isEncryptionNews(refusal)) void loadDMs().catch(() => undefined);
      }),
    [rest, loadDMs],
  );

  /** Run a try: at once for an attachment send, in order behind the
      channel's earlier text sends for a text one (sendChainRef). */
  const scheduleSend = useCallback(
    (localId: string): Promise<void> => {
      const send = pendingSendsRef.current.get(localId);
      if (!send) return Promise.resolve();
      if ((send.input.files ?? []).length > 0) return attemptSend(localId);
      const { channelId } = send;
      const prev = sendChainRef.current.get(channelId) ?? Promise.resolve();
      // Bounded: a predecessor stuck on a dead connection delays this send,
      // never holds it (SEND_CHAIN_MAX_WAIT_MS).
      const run = afterOrTimeout(prev, SEND_CHAIN_MAX_WAIT_MS).then(() => attemptSend(localId));
      sendChainRef.current.set(channelId, run);
      void run.then(() => {
        if (sendChainRef.current.get(channelId) === run) sendChainRef.current.delete(channelId);
      });
      return run;
    },
    [attemptSend],
  );

  const sendMessageOptimistic = useCallback(
    async (channelId: string, input: SendInput): Promise<string> => {
      // Build a temp id distinct from any server-issued snowflake (those
      // are pure digits). The `local-` prefix collides with nothing and
      // is unsigned-int-incompatible so it never accidentally matches.
      const localId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const files = input.files ?? [];

      // Insert placeholder. Every attachment previews from the device — a
      // blob: url of the picked file itself (no copy) — so images render,
      // a voice note plays and a file opens before the upload completes;
      // the bubble draws its progress over them (Attachments). They used to
      // be '#' for anything but an image: a dead link, a <video src="#">.
      const blobUrls = files.map((f) => URL.createObjectURL(f));
      const placeholderAttachments = files.map((f, i) => ({
        id: `${localId}-att-${i}`,
        filename: f.name,
        contentType: f.type || 'application/octet-stream',
        size: f.size,
        url: blobUrls[i]!,
        width: null,
        height: null,
        // Voice metadata: the placeholder already plays the local clip; the
        // real DTO brings the same waveform + duration. We carry the flag so
        // the bubble's render logic routes correctly before the server
        // replaces the row.
        isVoiceMessage: !!input.voiceMessage && i === 0,
        durationSeconds: input.voiceMessage && i === 0 ? input.voiceMessage.durationSeconds : null,
        waveform: input.voiceMessage && i === 0 ? input.voiceMessage.waveform : null,
        // Optimistic row renders the local full image inline; no thumb needed.
        thumbnailUrl: null,
      }));

      const placeholder: Message = {
        id: localId,
        channelId,
        authorId: user?.id ?? null,
        author: user
          ? {
              id: user.id,
              username: user.username,
              displayName: user.displayName,
              avatarUrl: user.avatarUrl ?? null,
              status: effectiveStatusOf(user),
              customStatus: user.customStatus ?? null,
            }
          : null,
        type: 'default',
        content: input.content,
        replyToId: input.replyToId ?? null,
        pinned: false,
        editedAt: null,
        mentionsEveryone: false,
        mentionedUserIds: [],
        mentionedRoleIds: [],
        attachments: placeholderAttachments,
        reactions: [],
        // Embeds: optimistic placeholder uses null = "still loading"
        // so the renderer doesn't show an empty terminal state. The
        // server's MESSAGE_UPDATE will arrive with the real list once
        // the background OG fetcher resolves.
        embeds: null,
        // Polls aren't optimistically rendered — the placeholder shows
        // the user's text content (or empty) and the poll bubble appears
        // when the server response replaces the local row.
        poll: null,
        // Forwards: the snapshot lands when the real DTO arrives. The
        // optimistic placeholder just shows the forwarder's comment
        // (their `content`) without the source quote — close enough
        // visually and avoids fetching the source twice.
        forwardedFromMessageId: input.forwardFromMessageId ?? null,
        forwardedFrom: null,
        // Stickers: the placeholder carries the id but no snapshot;
        // the real DTO arrives within a few hundred ms and the
        // sticker image renders then. We could optimistically render
        // by looking up state.stickersByGuild, but the wait is short
        // enough that a brief blank slot is acceptable and saves us
        // the matching code.
        stickerId: input.stickerId ?? null,
        sticker: null,
        // Webhook fields — null on user-authored optimistic placeholders.
        // The renderer treats null as "not a webhook message" and falls
        // back to the user identity from `author`.
        webhookId: null,
        authorOverrideName: null,
        authorOverrideAvatar: null,
        // Disappearing messages: the server stamps the DM's timer on the row
        // at send time; mirror the known setting so the timer icon shows
        // before the echo (which carries the authoritative value).
        expireAfterSeconds: appStore.current.dmTimers[channelId] ?? null,
        createdAt: new Date().toISOString(),
        pending: true,
      };
      pendingSendsRef.current.set(localId, {
        channelId,
        input,
        upload: null,
        blobUrls,
        tries: 0,
        mayHaveLanded: false,
        wasDeleted: false,
      });
      dispatch({ type: 'MESSAGE_APPEND', channelId, message: placeholder });

      // The request goes on behind the bubble; the caller (the composer)
      // clears now. Failures show on the bubble, never here.
      void scheduleSend(localId);
      return localId;
    },
    [user, scheduleSend],
  );

  const discardFailedMessage = useCallback(
    (channelId: string, localId: string) => {
      dispatch({ type: 'MESSAGE_REMOVE', channelId, messageId: localId });
      // Free the placeholder's object URLs (forgetSend). Through refs, not
      // the closure, so this callback's identity never flips on message
      // events (which would re-render every mounted MessageItem — see
      // MessageItem.tsx:94-97).
      forgetSend(localId);
    },
    [forgetSend],
  );

  const retrySendMessage = useCallback(
    async (channelId: string, localId: string) => {
      const send = pendingSendsRef.current.get(localId);
      if (!send || send.channelId !== channelId) return;

      // Read via appStore (not the closure) so a stale callback instance can't
      // miss the message in an old snapshot.
      const patchBubble = (change: Partial<Message>) => {
        const bubble = appStore.current.messagesByChannel[channelId]?.find((m) => m.id === localId);
        if (bubble) dispatch({ type: 'MESSAGE_PATCH', channelId, message: { ...bubble, ...change } });
      };
      patchBubble({ pending: true, failed: false });

      // The chat may have been encrypted since, or not be any more, or have a
      // new password: what was made for it as it was, the server refuses or
      // nobody there can read.
      const { dmChannels, supervision } = appStore.current;
      const chat = dmChannels.find((c) => c.id === channelId);
      if (chat && send.input.seal && send.input.seal.key !== sealOf(chat, supervision)) {
        const sealed = await sealFor(chat, supervision, send.input);
        if (pendingSendsRef.current.get(localId) !== send) return; // it has arrived after all
        if ('refusal' in sealed) {
          dispatch({ type: 'MESSAGE_MARK_FAILED', channelId, localId });
          toasts.push(sealed.refusal, 'error');
          return;
        }
        send.input = sealed.input;
        send.upload = null;
        patchBubble({ content: sealed.input.content });
      }

      if (send.wasDeleted) {
        discardFailedMessage(channelId, localId);
        await sendMessageOptimistic(channelId, send.input);
        return;
      }
      // The whole input again — the voice flag, the encrypted thumbnails and
      // dims, a poll or sticker — through the same try as the first send
      // (it used to re-send only the text, the reply and the files, so a
      // retried voice note arrived as a plain file). Same nonce, so the
      // echo still swaps the placeholder, and a first try that landed with
      // its answer lost is answered with the message it stored instead of
      // posting twice (a server before migration 0139 posts it twice).
      await scheduleSend(localId);
    },
    [appStore, toasts, scheduleSend, sendMessageOptimistic, discardFailedMessage],
  );

  // ── Initial bootstrap on auth ────────────────────────────────────────

  useEffect(() => {
    if (!token || !user) return;
    void refreshGuilds().catch(() => {
      // If listing guilds fails, leave state empty; the UI surfaces the
      // empty state. A retry button is a polish-pass concern.
    });
    // Load DMs and read-states alongside guilds — they share the bootstrap
    // moment. Read-states arrive in the gateway's READY frame too, but
    // hitting REST in parallel makes the unread badges paint sooner if the
    // WS handshake is slow.
    void loadDMs().catch(() => undefined);
    void loadReadStates().catch(() => undefined);
    void loadNotificationOverrides().catch(() => undefined);
    void loadRelationships().catch(() => undefined);
    void loadDmNicknames().catch(() => undefined);
    void loadSupervision().catch(() => undefined);
  }, [token, user, refreshGuilds, loadDMs, loadReadStates, loadNotificationOverrides, loadRelationships, loadDmNicknames, loadSupervision]);

  // ── Voice-prefs sync ─────────────────────────────────────────────────
  //
  // Pull the user's persisted voice prefs from the server and merge
  // into the local store on auth. Wire the syncer so future local
  // changes write back. Logout detaches the syncer so a re-login as
  // a different user doesn't briefly fire PATCHes attributed to the
  // wrong account.
  useEffect(() => {
    if (!token || !user) return;
    let cancelled = false;
    let again: ReturnType<typeof setTimeout> | undefined;
    setVoicePrefsSyncer((nextState) =>
      rest.updateVoicePrefs(nextState as unknown as Record<string, unknown>),
    );
    const ask = () => {
      rest
        .getVoicePrefs()
        .then((r) => {
          // Bail if the auth session changed mid-fetch (logout, or
          // re-login as a different user). Otherwise we'd apply the
          // previous user's prefs to the new user's local store, or
          // PATCH attributed to whichever user the syncer is now
          // bound to.
          if (cancelled) return;
          hydrateVoicePrefs(r.voicePrefs ?? {});
          // A new account has none yet.
          if (Object.keys(r.voicePrefs ?? {}).length === 0) {
            // Brand-new user → push the current local state up so the
            // server starts holding it. Using the syncer triggers the
            // 500ms debounce; a single extra setTimeout below ensures
            // the upload actually fires (the debounce is only armed by
            // persist() calls). We do this once explicitly.
            void rest.updateVoicePrefs(
              getVoicePrefs() as unknown as Record<string, unknown>,
            ).catch(() => undefined);
          }
        })
        .catch(() => {
          // Until it is here, nothing somebody changes is saved.
          if (!cancelled) again = setTimeout(ask, 15_000);
        });
    };
    ask();
    return () => {
      cancelled = true;
      clearTimeout(again);
      setVoicePrefsSyncer(null);
    };
  }, [token, user, rest]);

  // On logout, drop any pending optimistic-send state. The provider stays
  // mounted across auth changes, so without this the refs hold the previous
  // session's File objects + input metadata indefinitely (cross-session leak).
  // Uploads still in flight are aborted: they'd go up under the old session.
  useEffect(() => {
    if (!token) {
      cancelAllUploads();
      for (const send of pendingSendsRef.current.values()) {
        for (const url of send.blobUrls) URL.revokeObjectURL(url);
      }
      pendingSendsRef.current.clear();
      sendChainRef.current.clear();
      cancelledAttemptsRef.current.clear();
      cancelledNoncesRef.current.clear();
    }
  }, [token]);

  // ── Gateway → state ──────────────────────────────────────────────────
  // Subscriptions are scoped to the lifetime of the auth session.

  // Register all gateway→state handlers on the gateway client and return
  // the unsubscribe list.
  const subscribeGateway = useCallback(
    (gateway: GatewayClient) => {
      const selfId = user?.id ?? '';
      const unsubs: Array<() => void> = [];
      const followServerBar = (bar: ServerBar | undefined) => {
        const change = user && serverBarChange(user, bar);
        if (change) updateUser(change);
      };
      // Not known for sure: the member list has the first 200 only.
      const mayHaveRole = (guildId: string, roleId: string) =>
        roleId === guildId ||
        appStore.current.membersByGuild[guildId]?.find((m) => m.userId === selfId)?.roleIds.includes(roleId) !== false;

      // What a new or moved channel has from its category is only a guess: it
      // can have exceptions of its own.
      const recheckGuess = (guildId: string) => {
        const { channelsByGuild, guildPermissions } = appStore.current;
        if (managesAnything(channelsByGuild[guildId] ?? [], parsePerms(guildPermissions[guildId]))) recheckRights(guildId);
      };

    unsubs.push(
      gateway.on<Message>(GatewayEvent.MESSAGE_CREATE, (m) => {
        // Our own send that we cancelled, posted anyway (the × raced the
        // last bytes): delete it instead of showing it — cancelled means not
        // sent. Known by the try's attemptId, or a nonce no other try shares
        // (cancelledNoncesRef). Every member gets the nonce and attemptId,
        // so only our own message counts.
        if (
          m.authorId === selfId &&
          ((m.attemptId && cancelledAttemptsRef.current.has(m.attemptId)) ||
            (m.nonce && cancelledNoncesRef.current.has(m.nonce)))
        ) {
          if (m.attemptId) cancelledAttemptsRef.current.delete(m.attemptId);
          if (m.nonce) cancelledNoncesRef.current.delete(m.nonce);
          void rest.deleteMessage(m.channelId, m.id).catch(() => undefined);
          return;
        }
        // The nonce and attemptId mean something only on our own messages
        // (they reach every member): anyone else's go in without them, so
        // nothing can match them against our rows.
        const own = !!selfId && m.authorId === selfId;
        dispatch({
          type: 'MESSAGE_APPEND',
          channelId: m.channelId,
          message: own || (m.nonce == null && m.attemptId == null) ? m : { ...m, nonce: null, attemptId: null },
        });

        // ── Notification surfacing rules ────────────────────────────
        // Three signals can fire here:
        //   1. mention badge increment (existing)
        //   2. mention ping (sound)
        //   3. DM ping (sound, softer)
        //
        // Mute resolution: read state.notificationOverrides via the
        // synchronous ref. A muted channel/guild suppresses BOTH the
        // mention badge (handled in DMList/ChannelList render via
        // isChannelMuted) and the audio ping. We honor the same rule
        // server-side in the push fan-out — push is filtered by the
        // resolveLevelsBulk helper — so mute is consistent across
        // every notification surface.

        if (!selfId || m.authorId === selfId) {
          // Our OWN message must not light an unread dot for us. Unread is a
          // bare lastMessageId comparison with no authorship concept, so a
          // message we sent (from this or another tab/device) would show a
          // dot in DMList/ChannelList until the channel is opened. Advance
          // our read marker locally; the READ_STATE_UPSERT reducer's
          // monotonic + numeric-id guards make this safe (optimistic
          // `local-` ids are dropped). The server also advances it on create,
          // except for a row that isn't a read (a scheduled message firing,
          // the streak warning) while someone else's timed message still
          // waits for one; MessageView re-acks that case (lib/readAck).
          // Zekk Pet notices never move it (ownEchoReadState).
          const own = ownEchoReadState(m, selfId);
          if (own) dispatch({ type: 'READ_STATE_UPSERT', readState: own });
          // A message we sent live into a 1:1 DM answers the poke waiting for
          // us there (lib/pendingPokes ownMessageAnswers — not a scheduled
          // one firing). The server resolves it as well, and says so with
          // POKE_STATE; this is just sooner.
          if (selfId && m.authorId === selfId) {
            if (ownMessageAnswers(appStore.current.pendingPokes[m.channelId], m)) {
              bumpPokeEpoch(m.channelId);
            }
            dispatch({ type: 'POKE_OWN_MESSAGE', message: m });
          }
          return;
        }

        // The disappearing-messages timer notice is quiet, as in Signal: no
        // sound, no desktop notification (the server doesn't push it either).
        // So are the Zekk Pet notices.
        if (isDisappearingNotice(m) || isPetNotice(m)) return;

        const fresh = appStore.current;
        // @everyone/@here counts as a mention too (own messages already
        // returned above, so this can't self-badge). mentionsEveryone is only
        // ever true on guild messages the recipient can see.
        const isMention = m.mentionedUserIds.includes(selfId) || m.mentionsEveryone;

        // Look up the channel to decide if this is a DM. We check the
        // dmChannels list first (fast O(n) over <50 channels in
        // practice) then fall back to assuming it's a guild channel.
        const isDM = fresh.dmChannels.some((c) => c.id === m.channelId);

        // Mention badge. Mirrors the server's read_states.mention_count
        // increment so the UI badge updates without waiting for a page
        // reload to re-fetch read-states. The reducer skips a message the
        // read marker already covers (an ack beat this echo); otherwise we
        // rely on at-most-once delivery of MESSAGE_CREATE per
        // channel-recipient.
        if (isMention) {
          dispatch({ type: 'MENTION_INCREMENT', channelId: m.channelId, messageId: m.id });
        }

        // Find the channel's guild id for mute resolution. DMs have
        // null guildId; guild channels carry it on the Channel row.
        const guildIdForChannel: string | null = (() => {
          if (isDM) return null;
          for (const [gid, channels] of Object.entries(fresh.channelsByGuild)) {
            if (channels.some((c) => c.id === m.channelId)) return gid;
          }
          return null;
        })();
        const muted = isChannelMuted(
          fresh.notificationOverrides,
          m.channelId,
          guildIdForChannel,
        );

        // Ping rules:
        //   - @-mention OR DM → audible ping (unless muted)
        //   - Plain guild message (no mention) → no ping (would be a
        //     fire-hose in any active server)
        // Additional suppression: if the user is already actively
        // looking at this channel (window focused AND URL path
        // includes the channel id), skip the ping — they don't need
        // an audible cue for a message that's already on-screen.
        const looking =
          typeof document !== 'undefined' &&
          document.hasFocus() &&
          typeof window !== 'undefined' &&
          window.location.pathname.includes(`/${m.channelId}`);
        // "Get notifications from servers too": also ping for a plain guild
        // message when the user EXPLICITLY chose All for this channel (or its
        // guild). Must be explicit — the resolver defaults to 'all', so a bare
        // resolve would fire-hose every guild message. Mirrors the server push.
        const chOverride = fresh.notificationOverrides[`channel:${m.channelId}`];
        let explicitAll = chOverride === 'all';
        // Reuse guildIdForChannel (already resolved above) instead of a second
        // full channelsByGuild scan. The null-guard preserves the old loop's
        // behavior: a channel not found in channelsByGuild never matched, so
        // explicitAll stayed false.
        if (!chOverride && !isDM && guildIdForChannel) {
          explicitAll = fresh.notificationOverrides[`guild:${guildIdForChannel}`] === 'all';
        }
        // Device-local "Messages & mentions" toggle (Settings) gates BOTH
        // the audible ping and the desktop notification, mirroring the
        // native app's notifyMessages switch.
        if (
          getNotifyPrefs().notifyMessages &&
          !muted &&
          !looking &&
          (isMention || isDM || explicitAll)
        ) {
          playMentionPing();

          // Native desktop notification (Electron app only — browsers
          // use service-worker push). Build a concise title/body.
          const author = m.authorId ? fresh.usersById[m.authorId] : undefined;
          const authorName =
            author?.displayName ?? author?.username ?? 'New message';
          // Resolve a channel label for guild messages. Key directly off the
          // guild id resolved above rather than scanning every guild's channels.
          let channelName: string | null = null;
          if (!isDM && guildIdForChannel) {
            channelName =
              fresh.channelsByGuild[guildIdForChannel]?.find((c) => c.id === m.channelId)
                ?.name ?? null;
          }
          // DMs are end-to-end encrypted; m.content here may be
          // ciphertext, so we don't surface DM bodies. Guild messages
          // are plaintext and safe to preview.
          const body = isDM
            ? 'Sent you a message'
            : typeof m.content === 'string' && m.content.trim().length > 0
              ? withoutHidden(m.content).slice(0, 140)
              : 'New message';
          showDesktopNotification({
            title: isDM
              ? authorName
              : channelName
                ? `${authorName} · #${channelName}`
                : authorName,
            body,
            tag: m.channelId,
            onClick: () => {
              try {
                const path = isDM
                  ? `/channels/@me/${m.channelId}`
                  : guildIdForChannel
                    ? `/channels/${guildIdForChannel}/${m.channelId}`
                    : null;
                // Soft navigation — same pattern as the service-worker
                // NAVIGATE handler in main.tsx. location.assign() here
                // was a full bundle reload: in-memory AppState and the
                // gateway connection were torn down and re-bootstrapped
                // just to switch channels.
                if (path) navigate(path);
              } catch {
                // ignore — focusing the window already happened
              }
            },
          });
        }
      }),
      gateway.on<Message>(GatewayEvent.MESSAGE_UPDATE, (m) => {
        dispatch({ type: 'MESSAGE_PATCH', channelId: m.channelId, message: m });
      }),

      // MESSAGE_POLL_UPDATE — focused poll-only delta. Currently
      // fires from the server's poll expiry sweep when closed_at
      // flips. Reducer patches the poll subtree in place rather
      // than replacing the whole message DTO.
      gateway.on<{
        poll_id: string;
        message_id: string;
        channel_id: string;
        guild_id: string | null;
        closed_at: string;
      }>(GatewayEvent.MESSAGE_POLL_UPDATE, (d) => {
        dispatch({
          type: 'POLL_PATCH',
          channelId: d.channel_id,
          messageId: d.message_id,
          pollId: d.poll_id,
          closedAt: d.closed_at,
        });
      }),
      gateway.on<{ id: string; channel_id: string }>(GatewayEvent.MESSAGE_DELETE, (d) => {
        dispatch({ type: 'MESSAGE_REMOVE', channelId: d.channel_id, messageId: d.id });
      }),
      gateway.on<{ ids: string[]; channel_id: string }>(GatewayEvent.MESSAGE_DELETE_BULK, (d) => {
        dispatch({
          type: 'MESSAGES_REMOVE_BULK',
          channelId: d.channel_id,
          messageIds: d.ids,
        });
      }),

      // DM read-receipt events. Both fire only to the sender's own
      // connections (server scopes the audience to { kind: 'user',
      // userId: authorId }), and only on 1:1 DMs where the recipient
      // has receipts enabled. The reducer is shared — both fire
      // MESSAGE_RECEIPT_STAMP with a field name + timestamp so the
      // same code path handles "Delivered" and "Read".
      gateway.on<{
        channel_id: string;
        message_ids: string[];
        delivered_at: string;
      }>(GatewayEvent.MESSAGE_DELIVERED, (d) => {
        dispatch({
          type: 'MESSAGE_RECEIPT_STAMP',
          channelId: d.channel_id,
          messageIds: d.message_ids,
          field: 'deliveredAt',
          timestamp: d.delivered_at,
        });
      }),
      gateway.on<{
        channel_id: string;
        message_ids: string[];
        viewed_at: string;
      }>(GatewayEvent.MESSAGE_VIEWED, (d) => {
        dispatch({
          type: 'MESSAGE_RECEIPT_STAMP',
          channelId: d.channel_id,
          messageIds: d.message_ids,
          field: 'viewedAt',
          timestamp: d.viewed_at,
        });
      }),

      // CHANNEL_PINS_UPDATE — fired alongside MESSAGE_UPDATE on pin/unpin.
      // We bump a per-channel timestamp; PinPanel watches it and re-runs
      // its listPinnedMessages call when the timestamp changes.
      gateway.on<{ channel_id: string; last_pin_timestamp: string }>(
        GatewayEvent.CHANNEL_PINS_UPDATE,
        (d) => {
          dispatch({ type: 'CHANNEL_PINS_BUMP', channelId: d.channel_id });
        },
      ),

      gateway.on<{ message_id: string; channel_id: string; user_id: string; emoji: string }>(
        GatewayEvent.MESSAGE_REACTION_ADD,
        (d) => {
          dispatch({
            type: 'REACTION_ADD',
            channelId: d.channel_id,
            messageId: d.message_id,
            userId: d.user_id,
            emoji: d.emoji,
            selfId,
          });
        },
      ),
      gateway.on<{ message_id: string; channel_id: string; user_id: string; emoji: string }>(
        GatewayEvent.MESSAGE_REACTION_REMOVE,
        (d) => {
          dispatch({
            type: 'REACTION_REMOVE',
            channelId: d.channel_id,
            messageId: d.message_id,
            userId: d.user_id,
            emoji: d.emoji,
            selfId,
          });
        },
      ),
      gateway.on<{ message_id: string; channel_id: string; emoji?: string }>(
        GatewayEvent.MESSAGE_REACTION_REMOVE_ALL,
        (d) => {
          dispatch({
            type: 'REACTION_REMOVE_ALL',
            channelId: d.channel_id,
            messageId: d.message_id,
            emoji: d.emoji,
          });
        },
      ),

      gateway.on<Channel>(GatewayEvent.CHANNEL_CREATE, (ch) => {
        // Route DMs to their own slice; guild channels go to the per-guild map.
        if (!ch.guildId) return dispatch({ type: 'DM_UPSERT', channel: ch });
        dispatch({ type: 'CHANNEL_UPSERT', channel: ch });
        recheckGuess(ch.guildId);
      }),
      gateway.on<Channel>(GatewayEvent.CHANNEL_UPDATE, (ch) => {
        if (!ch.guildId) return dispatch({ type: 'DM_UPSERT', channel: ch });
        const before = appStore.current.channelsByGuild[ch.guildId]?.find((c) => c.id === ch.id);
        dispatch({ type: 'CHANNEL_UPSERT', channel: ch });
        if (before && before.parentId !== ch.parentId) recheckGuess(ch.guildId);
      }),
      gateway.on<{ channel_id: string; streak: number }>(GatewayEvent.DM_STREAK_UPDATE, (d) => {
        dispatch({ type: 'DM_STREAK_SET', channelId: d.channel_id, streak: d.streak });
        // A DM without a pet may just have become able to adopt one (or the
        // banner's streak count moved), and an open invite may be acceptable
        // again (its streak was rebuilt). The pet event doesn't cover that,
        // so refetch the eligibility and streak of a DM we've already loaded.
        const fresh = appStore.current;
        const petState = fresh.dmPets[d.channel_id];
        if (fresh.zekkPetEnabled && petState && (!petState.pet || petState.pet.status === 'invited')) {
          void loadDmPet(d.channel_id).catch(() => undefined);
        }
      }),
      // Zekk Pet changed (either participant, the server's daily check, any
      // of our tabs). camelCase payload like DM_SETTINGS_UPDATE.
      gateway.on<DmPetUpdatePayload>(GatewayEvent.DM_PET_UPDATE, (d) => {
        if (!d || typeof d.channelId !== 'string') return;
        const pet = d.pet && typeof d.pet === 'object' ? d.pet : null;
        const loaded = d.channelId in appStore.current.dmPets;
        bumpDmPetEpoch(d.channelId);
        dispatch({ type: 'DM_PET_SET', channelId: d.channelId, pet });
        // Gone (declined, expired, ran away): may the DM adopt again?
        if (!pet && loaded) void loadDmPet(d.channelId).catch(() => undefined);
      }),
      // Disappearing-messages timer changed (either participant, any of our
      // tabs). camelCase payload — the event predates the snake_case ones.
      gateway.on<DmSettingsUpdatePayload>(GatewayEvent.DM_SETTINGS_UPDATE, (d) => {
        if (!d || typeof d.channelId !== 'string') return;
        const seconds = typeof d.ttlSecondsAfterRead === 'number' ? d.ttlSecondsAfterRead : null;
        bumpDmTimerEpoch(d.channelId);
        dispatch({ type: 'DM_TIMER_SET', channelId: d.channelId, seconds });
      }),
      // A read started disappearing messages' countdowns. Reaches the
      // reader's own devices, and the author's only when the reader has
      // read receipts on.
      gateway.on<MessageExpiryPayload>(GatewayEvent.MESSAGE_EXPIRY, (d) => {
        if (!d || !Array.isArray(d.expiries) || d.expiries.length === 0) return;
        dispatch({
          type: 'EXPIRY_STAMP',
          expiries: d.expiries,
          serverNow: d.server_now,
          receivedAt: Date.now(),
        });
      }),
      // Poke / nudge — a notification, not a message. It becomes the DM's
      // pending poke (lib/pendingPokes) and shows a toast (emoji + who) AND,
      // in the desktop app, an OS banner. A closed app is reached by the push.
      gateway.on<PokeEventPayload>(GatewayEvent.POKE, (d) => {
        if (!selfId || !d || typeof d.channel_id !== 'string') return;
        if (typeof d.id === 'string' && d.id) {
          const handled = handledPokeIdsRef.current;
          if (handled.has(d.id)) return;
          handled.add(d.id);
          if (handled.size > 64) handled.delete(handled.values().next().value as string);
        }
        bumpPokeEpoch(d.channel_id);
        // Our own poke, echoed to the DM's audience (from this device or
        // another of ours): poking back answers whatever was waiting for us
        // there — the server resolved it in the same transaction.
        if (d.initiator_id === selfId) {
          dispatch({ type: 'POKE_PENDING_REMOVE', channelId: d.channel_id });
          return;
        }
        // Mute resolution, mirroring MESSAGE_CREATE above and the server's own
        // poke fan-out (which skips any recipient whose level for this DM
        // resolves to 'nothing'). A poke is a nudge, not an exemption — it
        // must not be the one alert that punches through a DM the user muted.
        // Pokes only ever land on 1:1 DMs, so there is no guild level to
        // inherit from.
        const muted = isChannelMuted(
          appStore.current.notificationOverrides,
          d.channel_id,
          null,
        );
        // Already looking at this DM in a focused window → the toast is the
        // whole story and an OS banner on top is noise. Same suppression the
        // service worker applies to the push copy of a poke.
        const looking =
          typeof document !== 'undefined' &&
          document.hasFocus() &&
          typeof window !== 'undefined' &&
          window.location.pathname.includes(`/${d.channel_id}`);
        // Device-local "Messages & mentions" toggle gates this the same way it
        // gates message banners: a device the user silenced stays silent.
        if (getNotifyPrefs().notifyMessages && !muted && !looking) {
          // Electron only (browsers receive the service-worker push instead,
          // see lib/desktopNotify). Without this a BACKGROUNDED desktop app
          // showed nothing at all for a poke: the toast renders behind
          // whatever window has focus and is gone before the user looks.
          // Title / body / tag deliberately match the server's push copy
          // (routes/messages.ts poke) so both surfaces read identically —
          // sender's name, the emoji and what they did ("👉 poked you"), one
          // banner per DM.
          showDesktopNotification({
            title: d.initiator_name,
            body: `${d.emoji} ${pokeVerb(d.poke_type)}`,
            tag: `poke-${d.channel_id}`,
            onClick: () => navigate(`/channels/@me/${d.channel_id}`),
          });
        }
        // What the poke leaves behind for someone who wasn't looking: the
        // DM's pending poke (the emoji on its row, the bar in the DM).
        dispatch({ type: 'POKE_RECEIVED', payload: d, receivedAt: Date.now() });
        // The toast is for someone looking at the app right now — but not
        // when that DM is open (the bar under its header shows the poke,
        // with the same poke-back) and not in a DM they muted (the quiet
        // pill on its row is all a muted DM gets).
        if (muted || routeChannelId() === d.channel_id) return;
        // 8s, the same on every platform: long enough to survive a glance
        // away (the 4s default routinely went unseen), and the poke no longer
        // depends on it — it stays pending until answered.
        // The 'poke' kind is the themed in-app banner (iOS PokeBannerView):
        // the big emoji, the sender, the hint line, and an accent-tinted
        // poke-back chip, inside an accent stroke + glow.
        toasts.push(d.initiator_name, 'poke', 8_000, {
          emoji: d.emoji,
          caption: 'Tap to open · tap the emoji to poke back',
          chatId: d.channel_id,
          // Tap the toast → open the DM with the sender (the poke arrived on
          // their DM channel). Soft-nav (no full reload — keeps the gateway up).
          onClick: () => navigate(`/channels/@me/${d.channel_id}`),
          // Tap the emoji → poke them back with the SAME variant.
          action: {
            label: d.emoji,
            ariaLabel: 'Poke back',
            onClick: () => {
              sendPoke(d.channel_id, d.poke_type).catch((e: unknown) => {
                toasts.push(e instanceof ApiError ? e.message : 'Could not poke back', 'error');
              });
            },
          },
        });
      }),
      // The current user's pending poke on a DM changed on the server: seen
      // (they looked at it on another device), answered or dismissed (null).
      // Our own connections only; a NEW poke comes as POKE instead.
      gateway.on<PokeStatePayload>(GatewayEvent.POKE_STATE, (d) => {
        if (!d || typeof d.channel_id !== 'string') return;
        bumpPokeEpoch(d.channel_id);
        dispatch({ type: 'POKE_STATE_SET', payload: d });
      }),
      // A new achievement just unlocked (sent only to this user's own
      // connections) → celebratory toast. The server already gates this on the
      // per-account notify_achievements preference, so if it arrives, show it.
      // The 'achievement' kind is the themed banner (iOS AchievementBannerView):
      // the badge's OWN glyph — the one its shelf tile wears — in the shelf's
      // accent circle, not a fixed trophy in gold or the green success card.
      gateway.on<{ id: string; name: string; description: string; marker: string }>(
        GatewayEvent.ACHIEVEMENT_UNLOCK,
        (a) => {
          toasts.push(a.name, 'achievement', 6000, {
            caption: 'Achievement unlocked',
            icon: badgeIcon(a.id),
          });
        },
      ),
      gateway.on<Channel>(GatewayEvent.CHANNEL_DELETE, (ch) => {
        dispatch({ type: 'CHANNEL_REMOVE', channelId: ch.id, guildId: ch.guildId });
      }),
      gateway.on<Guild>(GatewayEvent.GUILD_CREATE, (g) => {
        dispatch({ type: 'GUILD_UPSERT', guild: g });
        // Eagerly load channels so the user can navigate to it immediately.
        void loadChannels(g.id).catch(() => undefined);
      }),
      // Its name, pictures or settings changed. The files of the old pictures
      // are gone by now.
      gateway.on<Guild>(GatewayEvent.GUILD_UPDATE, (g) => {
        const owner = appStore.current.guildsById[g.id]?.ownerId;
        dispatch({ type: 'GUILD_UPSERT', guild: g });
        if (owner !== g.ownerId && (owner === selfId || g.ownerId === selfId)) recheckRights(g.id);
      }),
      gateway.on<{ id: string }>(GatewayEvent.GUILD_DELETE, (g) => {
        dispatch({ type: 'GUILD_REMOVE', guildId: g.id });
      }),

      gateway.on<GuildMember>(GatewayEvent.GUILD_MEMBER_ADD, (m) => {
        dispatch({ type: 'MEMBER_UPSERT', guildId: m.guildId, member: m });
      }),
      // GUILD_MEMBER_UPDATE — role assignment/removal, hoist, and timeout
      // (communicationDisabledUntil) changes. The wire DTO is produced by the
      // same toGuildMember() serializer as GUILD_MEMBER_ADD (camelCase
      // guildId/userId/roleIds), so the ADD handler body works verbatim.
      // Without this the member row (role color, hoisted grouping, timeout
      // state) stayed stale until a guild switch or reconnect. MEMBER_UPSERT
      // is idempotent, so replaying for an existing member just refreshes it.
      gateway.on<GuildMember>(GatewayEvent.GUILD_MEMBER_UPDATE, (m) => {
        dispatch({ type: 'MEMBER_UPSERT', guildId: m.guildId, member: m });
        if (m.userId === selfId) recheckRights(m.guildId);
      }),
      gateway.on<{ guild_id: string; user_id: string }>(GatewayEvent.GUILD_MEMBER_REMOVE, (d) => {
        dispatch({ type: 'MEMBER_REMOVE', guildId: d.guild_id, userId: d.user_id });
      }),

      // Roles made, changed (rename / recolor / permission edit) and deleted. The
      // toRole() DTO carries a camelCase guildId. Member name colors and role
      // pills read state.rolesByGuild; without these handlers the frame is
      // dropped and the stale color persists (not even healed on reconnect —
      // see the loadRoles refetch in the READY resync below).
      gateway.on<Role>(GatewayEvent.GUILD_ROLE_CREATE, (role) => {
        dispatch({ type: 'ROLE_UPSERT', guildId: role.guildId, role });
      }),
      gateway.on<Role>(GatewayEvent.GUILD_ROLE_UPDATE, (role) => {
        const before = appStore.current.rolesByGuild[role.guildId]?.find((r) => r.id === role.id);
        dispatch({ type: 'ROLE_UPSERT', guildId: role.guildId, role });
        if (changesManaging(before?.permissions, role.permissions) && mayHaveRole(role.guildId, role.id)) {
          recheckRights(role.guildId, 5000);
        }
      }),
      gateway.on<{ guild_id: string; role_id: string }>(GatewayEvent.GUILD_ROLE_DELETE, (d) => {
        const before = appStore.current.rolesByGuild[d.guild_id]?.find((r) => r.id === d.role_id);
        dispatch({ type: 'ROLE_REMOVE', guildId: d.guild_id, roleId: d.role_id });
        if (changesManaging(before?.permissions, undefined) && mayHaveRole(d.guild_id, d.role_id)) {
          recheckRights(d.guild_id, 5000);
        }
      }),

      // GUILD_EMOJIS_UPDATE — bulk replace of a guild's emoji list.
      // Fires on create/rename/delete. Payload carries the full
      // post-mutation list, so we just splice it in without diffing.
      gateway.on<{ guild_id: string; emojis: GuildEmoji[] }>(
        GatewayEvent.GUILD_EMOJIS_UPDATE,
        (d) => {
          dispatch({ type: 'EMOJIS_SET', guildId: d.guild_id, emojis: d.emojis });
        },
      ),

      // GUILD_STICKERS_UPDATE — same pattern as emojis. Fires on
      // create/patch/delete; payload is the full current list.
      gateway.on<{ guild_id: string; stickers: Sticker[] }>(
        GatewayEvent.GUILD_STICKERS_UPDATE,
        (d) => {
          dispatch({ type: 'STICKERS_SET', guildId: d.guild_id, stickers: d.stickers });
        },
      ),

      // STAGE_PARTICIPANTS_UPDATE — bulk-replace of a stage channel's
      // speaker/audience list. Fires on join/leave/promote/demote/
      // hand-raise. We mirror the convention used for emoji + stickers.
      gateway.on<{ guild_id: string; channel_id: string; participants: StageParticipant[] }>(
        GatewayEvent.STAGE_PARTICIPANTS_UPDATE,
        (d) => {
          dispatch({
            type: 'STAGE_PARTICIPANTS_SET',
            channelId: d.channel_id,
            participants: d.participants,
          });
        },
      ),

      // SCHEDULED_EVENT_* — three discrete events for scheduled-event
      // CRUD. Reducer handles the "no entry yet" case (won't
      // pre-populate from broadcasts for guilds whose EventsModal
      // hasn't been opened; next open does a fresh REST load).
      gateway.on<ScheduledEvent>(GatewayEvent.SCHEDULED_EVENT_CREATE, (d) => {
        dispatch({ type: 'EVENT_UPSERT', guildId: d.guildId, event: d });
      }),
      gateway.on<ScheduledEvent>(GatewayEvent.SCHEDULED_EVENT_UPDATE, (d) => {
        dispatch({ type: 'EVENT_UPSERT', guildId: d.guildId, event: d });
      }),
      gateway.on<{ event_id: string; guild_id: string }>(
        GatewayEvent.SCHEDULED_EVENT_DELETE,
        (d) => {
          dispatch({ type: 'EVENT_REMOVE', guildId: d.guild_id, eventId: d.event_id });
        },
      ),

      // PRESENCE_UPDATE — fired when any user changes their status. We
      // patch the matching member row in the affected guild so the dot
      // color updates live without re-fetching the member list. Servers
      // dispatch one event per guild the user is in, so we just trust
      // the guild_id that came in.
      //
      // Our OWN effective status arrives the same way (multi-device presence:
      // it follows whichever of our devices is in use), and the guild_id=null
      // frame of it also carries our chosen status. Both go to the self-status
      // store, which drives our own avatar dot and the status picker — NOT
      // into the auth user, whose every replacement reruns the effects keyed
      // on it (see SelfStatusStore).
      gateway.on<PresenceUpdateFrame>(GatewayEvent.PRESENCE_UPDATE, (d) => {
        dispatch({
          type: 'PRESENCE_PATCH',
          guildId: d.guild_id ?? '',
          userId: d.user_id,
          status: d.status,
        });
        const self = selfStatusFromFrame(selfId, d);
        if (self) selfStatusStore.set(self);
      }),

      // USER_UPDATE — fired when a user's profile (names, pictures, bio,
      // custom status) changes. Server fans out to every guild the
      // user is in plus their own connection. The reducer also propagates
      // into cached GuildMember.user references so MemberList rows update
      // without a re-fetch. Self-tab gets this too — useful for multi-tab
      // sync (avatar uploaded on tab A → tab B's profile menu refreshes).
      gateway.on<{ user: UserUpdateWire }>(GatewayEvent.USER_UPDATE, (d) => {
        // A stray empty payload shouldn't crash this.
        if (!d?.user) return;
        dispatch({ type: 'USER_REPLACE', user: userFromUpdate(d.user) });
        if (d.user.id === selfId) updateUser(ourselvesFromUpdate(d.user));
      }),

      // The order of the servers or the folders, changed on another device
      // (or here, and then it is what we have).
      gateway.on<ServerBar>(
        GatewayEvent.SERVER_BAR_UPDATE,
        followServerBar,
      ),

      // CHANNEL_ACK keeps cross-tab read state in sync. The server publishes
      // to the user's audience after every ack; both this tab and any other
      // open client of the same user converge on the same marker.
      gateway.on<ReadState>(GatewayEvent.CHANNEL_ACK, (rs) => {
        dispatch({ type: 'READ_STATE_UPSERT', readState: rs });
      }),
      gateway.on<{ childName: string; kind: 'friend' | 'guild' | 'guardian'; label: string }>(
        GatewayEvent.FAMILY_REQUEST_CREATE,
        (p) => {
          // Who asks to be a guardian stands in the summary, not in the list
          // of requests.
          if (p.kind === 'guardian') void loadSupervision().catch(() => undefined);
          if (!familyNotifyOnce(`req:${p.childName}:${p.kind}:${p.label}`)) return;
          dispatch({ type: 'FAMILY_NUDGE' });
          const msg = `${p.childName} wants to ${p.label}`;
          // One alert, not two: prefer the OS notification (desktop app);
          // fall back to an in-app toast when it isn't available (web, or
          // notifications not granted). showDesktopNotification returns
          // null in those cases.
          const notified = showDesktopNotification({
            title: 'Approval request',
            body: msg,
            tag: 'family-request',
          });
          if (!notified) toasts.push(msg, 'info');
        },
      ),
      gateway.on<{ childName: string; matchedWord: string; direction: 'sent' | 'received' }>(
        GatewayEvent.FAMILY_FLAG_CREATE,
        (p) => {
          if (!familyNotifyOnce(`flag:${p.childName}:${p.matchedWord}:${p.direction}`)) return;
          dispatch({ type: 'FAMILY_NUDGE' });
          const msg = `Flagged for ${p.childName}: “${p.matchedWord}” (${p.direction})`;
          const notified = showDesktopNotification({
            title: 'Watch word flagged',
            body: msg,
            tag: 'family-flag',
          });
          if (!notified) toasts.push(msg, 'info');
        },
      ),
      // The SUBJECT's own supervision changed — a guardian edited their
      // restrictions, a link was accepted or ended, a server was
      // blocked/unblocked, or the 18+ sweep released them. Audience is this
      // user alone, so receiving it means OUR gates are stale.
      //
      // The frame carries the effective restrictions, but state.supervision is
      // a FamilySummary (it also lists guardians and the grace-window fields,
      // which this payload deliberately omits), so we re-read /family/me rather
      // than splice a partial shape in. That single refetch re-gates every
      // consumer at once — DM policy + E2EE, messaging, friend adds, guild
      // create/join, voice/video/stream, the profanity mask, the supervision
      // banner — instead of waiting for the next page load.
      //
      // No payload is read, hence `unknown`. A failed refetch keeps the last
      // good snapshot (loadSupervision only dispatches on success), same as
      // every other supervision refresh path.
      gateway.on<unknown>(GatewayEvent.FAMILY_SUPERVISION_UPDATE, () => {
        void loadSupervision().catch(() => undefined);
        // Which chats are encrypted goes with it, and only their list says.
        void loadDMs().catch(() => undefined);
        // A restriction applied or lifted also opens or closes the open DM's
        // pet actions (GET's canAct), which no pet event covers. A DM that
        // isn't open re-reads its pet when it opens.
        const openChannelId = routeChannelId();
        const fresh = appStore.current;
        if (openChannelId && fresh.zekkPetEnabled && openChannelId in fresh.dmPets) {
          void loadDmPet(openChannelId).catch(() => undefined);
        }
      }),
      gateway.on<VoiceState>(GatewayEvent.VOICE_STATE_UPDATE, (v) => {
        // ── Ambient join/leave blips ──────────────────────────────────────
        // A quiet blip when somebody ELSE arrives in or departs from the
        // voice channel we're currently sitting in.
        //
        // Read the previous channel BEFORE the dispatch below overwrites it.
        // VOICE_STATE_UPDATE also fires for mute / deafen / video toggles, so
        // only an actual channel *transition* counts as an arrival or a
        // departure — otherwise every mute click in the room would blip.
        const prevChannelId = appStore.current.voiceStatesByUser[v.userId]?.channelId ?? null;
        const nextChannelId = v.channelId ?? null;
        if (selfId && v.userId !== selfId && prevChannelId !== nextChannelId) {
          void (async () => {
            // Dynamic import for the same reason as the self-move detector
            // below: a static one would make AppState ↔ voice circular.
            const voiceMod = await import('../lib/voice');
            // The channel we hold live media in. Null when we're not in voice
            // at all, which silences other channels' churn for free — and
            // deafened means no audio, chrome included.
            const myChannelId = voiceMod.getConnectedChannelId();
            if (!myChannelId || voiceMod.isDeafened()) return;
            const { playVoiceJoin, playVoiceLeave } = await import('../lib/sounds');
            if (nextChannelId === myChannelId) playVoiceJoin();
            else if (prevChannelId === myChannelId) playVoiceLeave();
          })();
        }
        dispatch({ type: 'VOICE_STATE_UPSERT', voiceState: v });
        // Self-move detection. If the gateway just told us OUR voice
        // state moved to a channel this device neither holds nor is
        // trying to reach, a moderator dragged us. We need to disconnect
        // from the old LiveKit room and join the new one — the server's
        // already updated the DB and evicted us from the old SFU room.
        // Voice mod is imported dynamically to avoid circular reference
        // between AppState and the voice module.
        //
        // Only states the server marks `moved` (POST /voice/move, the AFK
        // sweep). Any other own state naming another channel is another of
        // our devices joining it, e.g. answering a DM call on the phone:
        // following it took the call from that device (same LiveKit
        // identity). Shell's session-id takeover watcher ends this device's
        // call instead.
        //
        // getConnectedChannelId() reports INTENT, not just settled state:
        // every join site stakes a claim on its target before calling
        // rest.joinVoice, because the server fans this very event out over
        // the gateway BEFORE it writes the join response. Without the
        // claim our own join's echo arrives while we're still connected to
        // nothing (or to the room we're leaving), reads as a drag, and
        // races a duplicate join against the one in flight. A REAL drag
        // has no local claim, so `connected` is the old room and the
        // mismatch below still fires.
        if (selfId && v.userId === selfId && v.channelId && v.moved === true) {
          const newChannelId = v.channelId;
          void (async () => {
            const voiceMod = await import('../lib/voice');
            const connected = voiceMod.getConnectedChannelId();
            // Not in voice at all: nothing to move.
            if (!connected) return;
            if (!followsMove(connected, newChannelId, appStore.current.dmChannels)) return;
            // Our own doing — either we're already there, or we claimed it
            // before the REST join. Matching against OUTSTANDING CLAIMS as
            // well as the settled channel is what makes two overlapping
            // joins safe: with a single "current channel" the first join's
            // echo read as a drag to the second join's channel, and the
            // detector ping-ponged between them.
            if (voiceMod.isSelfVoiceTarget(newChannelId)) return;
            // The teardown below is internal — a move, not a hang-up — so it
            // leaves the hang-up generation alone (bumping it would cancel
            // this very rejoin). But a hang-up by the USER while it runs
            // means they want out: don't pull them back in.
            const gen = voiceMod.getHangupGeneration();
            // Whoever muted or deafened themself stays it, wherever others
            // put them. (The server forgets both at each join.)
            const muted = voiceMod.isMicMuted();
            const deafened = voiceMod.isDeafened();
            let claimed = false;
            try {
              // silent: a moderator dragging us between channels is a move,
              // not a hangup. The connect chime from the rejoin below marks
              // the transition on its own.
              await voiceMod.disconnectVoice({ silent: true });
              if (voiceMod.getHangupGeneration() !== gen) return;
              // Claim the destination after the teardown (a disconnect-time
              // clear would otherwise wipe it) and before the REST call, so
              // the server's echo of THIS join isn't read as a second drag.
              voiceMod.claimVoiceChannel(newChannelId);
              claimed = true;
              const r = await rest.joinVoice(newChannelId);
              if (r?.token && r.wsUrl) {
                try {
                  await voiceMod.connectToVoice({
                    token: r.token,
                    wsUrl: r.wsUrl,
                    sessionId: r.voiceState.sessionId,
                    channelId: newChannelId,
                    muted,
                    deafened,
                  });
                  const selfMute = voiceMod.getMuteForServer();
                  const selfDeaf = voiceMod.isDeafened();
                  if (selfMute || selfDeaf) await rest.updateVoiceState(newChannelId, { selfMute, selfDeaf });
                } catch (e) {
                  // Hung up mid-rejoin. The hang-up's own leave may have
                  // reached the server before this join did; take the join
                  // back so it can't leave us a silent ghost there.
                  if (voiceMod.isVoiceCancelled(e)) void rest.leaveVoice(newChannelId).catch(() => {});
                }
              }
            } catch {
              // Toasts surfaced by inner calls.
            } finally {
              // connectToVoice releases the claim when it settles; the
              // REST-failed / no-token paths never reach it.
              if (claimed) voiceMod.releaseVoiceChannel(newChannelId);
            }
          })();
        }
      }),
      // READY hydrates voice presence in one shot. Listed under a
      // narrowed shape — the server sends `voice_states` snake_case.
      //
      // We ALSO use this hook to detect reconnects and trigger a full
      // state resync. Background: a zombie WebSocket (mobile suspend,
      // network blip, kernel-buffered writes after a silent TCP drop)
      // can swallow events for up to ~40s before the heartbeat-ack
      // watchdog catches it and force-reconnects. Every event in that
      // window is lost — GUILD_MEMBER_ADD, VOICE_STATE_UPDATE,
      // PRESENCE_UPDATE — and the server's READY frame only ships
      // ids for guilds + DMs + voice states. Without an explicit
      // refetch, the client carries its pre-zombie snapshot forward:
      // members invisible, presence stuck, voice rosters wrong, all
      // until a manual restart. The fix is to treat every READY after
      // the first as "I missed events while I was gone; reload from
      // the source of truth."
      //
      // First READY in a session: the initial-load useEffect above
      // is already running the bootstrap in parallel; doing it twice
      // would just thrash. We skip with the readyOnceRef flag.
      gateway.on<{ user?: ServerBar; voice_states?: VoiceState[] }>('READY', (payload) => {
        if (payload?.voice_states) {
          dispatch({ type: 'VOICE_STATES_SET', voiceStates: payload.voice_states });
        }
        // Capabilities come with every READY (the gateway client has already
        // stored them); a server without Zekk Pets hides the pet UI, and one
        // without pending pokes keeps the old in-memory poke rules. Before
        // the DM list below is reloaded, so it is read under the right ones.
        dispatch({ type: 'ZEKK_PET_FEATURE_SET', enabled: gateway.getFeatures().zekk_pet === true });
        dispatch({ type: 'POKE_FEATURE_SET', enabled: gateway.getFeatures().poke_state === true });
        if (!readyOnceRef.current) {
          readyOnceRef.current = true;
          return;
        }
        const openChannelId = routeChannelId();
        // Closed chats missed everything sent during the gap, and only the
        // open one is resynced below. Drop their caches before anything else
        // lands, so each reopens with a full latest-window load.
        dispatch({ type: 'CLOSED_CACHES_DROP', keep: openChannelId });
        // Reconnect — re-bootstrap. Each call below is idempotent
        // (REPLACE semantics on the reducer side) so refetching is
        // safe even if state hasn't drifted. We fan out in parallel
        // and swallow individual failures so one slow endpoint
        // can't block the others.
        followServerBar(payload?.user);
        void refreshGuilds().catch(() => undefined);
        void loadDMs().catch(() => undefined);
        void loadReadStates().catch(() => undefined);
        void loadNotificationOverrides().catch(() => undefined);
        void loadRelationships().catch(() => undefined);
        void loadDmNicknames().catch(() => undefined);
        void loadSupervision().catch(() => undefined);
        // For guilds the user has already opened (their channel list
        // or member list has been loaded), refresh both. This is what
        // makes the cousin-joined-but-invisible symptom go away: the
        // GUILD_MEMBER_ADD we missed is recovered by re-pulling the
        // full member list. Channel-list refresh covers permission
        // changes that fired CHANNEL_CREATE / CHANNEL_DELETE during
        // the gap. The keys-iteration uses appStore (not state) so
        // we read the live value at call time, not the stale closure
        // value from when this handler was registered.
        const loaded = appStore.current;
        const channelGuildIds = Object.keys(loaded.channelsByGuild);
        for (const gid of channelGuildIds) {
          void loadChannels(gid).catch(() => undefined);
        }
        const memberGuildIds = Object.keys(loaded.membersByGuild);
        for (const gid of memberGuildIds) {
          void loadMembers(gid).catch(() => undefined);
        }
        // Roles have no reconnect heal of their own — GUILD_ROLE_UPDATE is
        // handled live above, but a role edit missed during the drop would
        // otherwise stay stale forever (mount-time loadRoles is guarded on
        // absence). Refetch only guilds whose role list was actually loaded.
        const roleGuildIds = Object.keys(loaded.rolesByGuild);
        for (const gid of roleGuildIds) {
          void loadRoles(gid).catch(() => undefined);
        }
        // Heal the OPEN conversation's message window. Everything above
        // refetches DMs/guilds/read-states/members/roles but NOT the open
        // channel's messages — so any edit / delete / reaction / read-receipt
        // that landed on an ALREADY-LOADED row during the drop stays stale
        // until a page reload. A fresh IDENTIFY replays none of those events,
        // and neither MessageView's refreshChannelLatest (append-merge, dedups
        // by id) nor the after-cursor reconcileChannel can fix a row they
        // already hold — only the around-window REPLACE can. Note this is
        // complementary to, not a duplicate of, the tab-focus/visibility
        // catch-up in MessageView: that path recovers MISSED MESSAGES on
        // focus, this one heals MUTATED ROWS on reconnect, and the two
        // converge on the same server tail if they overlap.
        //
        // Guard on the channel actually being loaded so this only ever
        // REPLACES a window the user is looking at.
        if (openChannelId && loaded.messagesByChannel[openChannelId]?.length) {
          void resyncChannelWindow(openChannelId).catch(() => undefined);
        }
        // A DM_SETTINGS_UPDATE missed during the drop would leave the open
        // DM's disappearing-messages indicator stale.
        if (openChannelId && openChannelId in loaded.dmTimers) {
          void loadDmSettings(openChannelId).catch(() => undefined);
        }
        // Likewise a DM_PET_UPDATE for the open DM's pet, or a first fetch
        // that failed while the API was away (no entry, so nothing else
        // re-reads it).
        if (
          openChannelId &&
          gateway.getFeatures().zekk_pet === true &&
          reloadsPetOnReconnect(loaded, openChannelId)
        ) {
          void loadDmPet(openChannelId).catch(() => undefined);
        }
      }),
    );
    // A READY that landed before this subscription (the gateway connects
    // in AuthProvider) isn't replayed, so take its features now.
    dispatch({ type: 'ZEKK_PET_FEATURE_SET', enabled: gateway.getFeatures().zekk_pet === true });
    dispatch({ type: 'POKE_FEATURE_SET', enabled: gateway.getFeatures().poke_state === true });

      return unsubs;
    },
    [
      bumpDmTimerEpoch,
      loadDmSettings,
      bumpDmPetEpoch,
      loadDmPet,
      bumpPokeEpoch,
      sendPoke,
      user,
      updateUser,
      token,
      loadChannels,
      recheckRights,
      loadMembers,
      loadRoles,
      refreshGuilds,
      loadDMs,
      loadReadStates,
      loadNotificationOverrides,
      loadRelationships,
      loadDmNicknames,
      loadSupervision,
      toasts.push,
      rest,
      resyncChannelWindow,
    ],
  );

  // Gateway: subscribe for the auth session.
  //
  // NOTE: we deliberately do NOT reset readyOnceRef here. This effect re-runs
  // on every `token` refresh (~15 min) and on every self-user object churn
  // (status / custom-status / settings changes replace the `user` object),
  // neither of which is a new session. Resetting the flag here made the NEXT
  // fresh-IDENTIFY READY skip the full resync (it saw readyOnceRef===false,
  // marked it true, and returned early), so any events missed during the drop
  // — member adds, presence, channel create/delete, unread — were never
  // reconciled. React runs cleanup + re-subscribe synchronously in the same
  // commit (no gap that drops WS frames) and gateway.on replays no cached
  // READY, so leaving the flag true across a re-subscribe is correct. The flag
  // is reset only on a genuine login/logout identity flip by the effect below.
  useEffect(() => {
    if (!token || !user) return;
    const unsubs = subscribeGateway(gateway);
    return () => {
      for (const u of unsubs) u();
    };
  }, [gateway, token, user, subscribeGateway]);

  // Reset the first-READY flag ONLY on a genuine login/logout (the stable user
  // id flips), never on token rotation or self-user-object patches. A fresh
  // session must run the full bootstrap on its first READY; a mere reconnect
  // within a session must run the reconnect resync.
  useEffect(() => {
    return () => {
      readyOnceRef.current = false;
    };
  }, [user?.id]);

  const reconcileGuildVoice = useCallback(
    async (guildId: string) => {
      if (!token) return;
      try {
        const { voiceStates } = await rest.listGuildVoiceStates(guildId);
        dispatch({ type: 'VOICE_STATES_MERGE_GUILD', guildId, voiceStates });
      } catch {
        // Best-effort: a failed heal leaves the event-driven roster as it was.
      }
    },
    [rest, token],
  );

  const actions = useMemo<AppActions>(
    () => ({
      pokeDmOpened,
      markPokeSeen,
      sendPoke,
      dismissPoke,
      loadPokeHistory,
      reconcileGuildVoice,
      refreshGuilds,
      loadChannels,
      refreshChannelRights,
      rest,
      applyChannelReorder,
      loadMessages,
      loadMessagesAround,
      isWindowAskCurrent,
      supersedeWindowJump,
      reconcileChannel,
      setChannelOnScreen,
      trimChannelMessages,
      refreshChannelLatest,
      loadOlderMessages,
      loadMembers,
      loadRoles,
      loadGuildEvents,
      loadDMs,
      loadReadStates,
      ackChannel,
      sendMessageOptimistic,
      retrySendMessage,
      discardFailedMessage,
      loadNotificationOverrides,
      setNotificationOverride,
      loadRelationships,
      loadDmNicknames,
      setDmNickname,
      reloadSupervision: loadSupervision,
      applyRelationship,
      replaceUser,
      mergeChannelVoiceStates,
      hangUpCall,
      toggleSavedMessage,
      hydrateSavedMembership,
      setPollLocal,
      loadDmSettings,
      saveDmTimer,
      loadDmPet,
      changeDmPet,
    }),
    [
      loadDmSettings,
      saveDmTimer,
      loadDmPet,
      changeDmPet,
      refreshGuilds,
      loadChannels,
      refreshChannelRights,
      rest,
      applyChannelReorder,
      loadMessages,
      loadMessagesAround,
      isWindowAskCurrent,
      supersedeWindowJump,
      reconcileChannel,
      setChannelOnScreen,
      trimChannelMessages,
      refreshChannelLatest,
      loadOlderMessages,
      loadMembers,
      loadRoles,
      loadGuildEvents,
      loadDMs,
      loadReadStates,
      ackChannel,
      pokeDmOpened,
      markPokeSeen,
      sendPoke,
      dismissPoke,
      loadPokeHistory,
      reconcileGuildVoice,
      sendMessageOptimistic,
      retrySendMessage,
      discardFailedMessage,
      loadNotificationOverrides,
      setNotificationOverride,
      loadRelationships,
      loadDmNicknames,
      setDmNickname,
      applyRelationship,
      replaceUser,
      mergeChannelVoiceStates,
      hangUpCall,
      toggleSavedMessage,
      hydrateSavedMembership,
      setPollLocal,
      loadSupervision,
    ],
  );

  const [source] = useState(() => new AppStateSource(appStore, actions));
  useLayoutEffect(() => source.setActions(actions), [source, actions]);
  return <AppStateContext.Provider value={source}>{children}</AppStateContext.Provider>;
}

function useSource(): AppStateSource {
  const source = useContext(AppStateContext);
  if (!source) throw new Error('useAppState() must be used inside <AppStateProvider>');
  return source;
}

const everything = (v: AppStateValue): AppStateValue => v;

export function useAppState(): AppStateValue {
  return useSelected(useSource(), everything);
}

/**
 * Selector-aware companion to useAppState. The selector function runs
 * against the full AppStateValue (which includes `state` and every
 * loader/mutator callback) and the consuming component only re-renders
 * when the selector's returned value changes by reference equality.
 *
 * Why this exists: useAppState() re-renders its component on every
 * dispatch, whatever changed. For most components this is fine, but for
 * high-volume row components (MessageItem rendered once per visible
 * message; member rows in MemberList) it causes app-wide re-render storms
 * on every typing indicator, presence event, or any other minor state
 * mutation.
 *
 * Selector design notes:
 *  - The selector receives the WHOLE AppStateValue, not just `state`.
 *    Loaders and mutators are also on the value, so consumers can
 *    select { send: v.sendMessageOptimistic, msgs: v.state.messagesByChannel[id] }
 *    in one call if needed.
 *  - Reference equality is the default comparison. If your selector
 *    returns a fresh object each time (e.g. {a: state.x, b: state.y})
 *    the component will still re-render on every state change, which
 *    defeats the optimization. Prefer multiple separate
 *    useAppStateSelector calls — each one tracks its own slice
 *    independently — over one selector that builds a composite.
 *  - The reducer must do immutable updates (it does, mostly) so that
 *    unchanged slices keep the same reference. The PRESENCE_PATCH
 *    and USER_REPLACE bail-early fixes (#11a, #11b) are what make
 *    selector subscriptions actually skip re-renders on no-op events.
 */
export function useAppStateSelector<T>(selector: (v: AppStateValue) => T): T {
  return useSelected(useSource(), selector);
}

/**
 * The viewer's personal DM nickname for a user, or undefined. Apply ONLY in
 * DM contexts — the caller decides it's a DM before substituting the name.
 */
export function useDmNickname(userId: string | null | undefined): string | undefined {
  return useAppStateSelector((v) => (userId ? v.state.dmNicknames[userId] : undefined));
}

/** The full personal DM-nickname map (for sites resolving several ids at once). */
export function useDmNicknames(): Record<string, string> {
  return useAppStateSelector((v) => v.state.dmNicknames);
}

/**
 * True if the given channel has new messages the user hasn't acked yet.
 *
 * Definition: channel.lastMessageId > readState.lastMessageId. A channel
 * with no readState row at all (user has never opened it) is considered
 * unread iff it has any messages — i.e. lastMessageId !== null.
 *
 * Snowflakes are monotonic time-ordered IDs, so a numeric comparison
 * (BigInt) is sufficient — no clock skew or per-host ordering issues.
 */
/**
 * Where a gateway MESSAGE_CREATE of our OWN row moves our local read marker
 * (null = it doesn't): to the row, so a message we sent from here or another
 * device doesn't read unread to us. Not for a Zekk Pet notice: one is posted
 * in a person's name (user A for the sweep's 'asleep' / 'ran_away', caused
 * by no one) but is no read, and the server never moves a marker for one —
 * moving ours would mark the other person's unread messages read here only.
 * The notice doesn't move the DM's lastMessageId either (MESSAGE_APPEND), so
 * it can't read unread against itself; opening the DM acks it as usual.
 */
export function ownEchoReadState(
  m: Pick<Message, 'id' | 'channelId' | 'authorId' | 'type' | 'metadata'>,
  selfId: string,
): ReadState | null {
  if (!selfId || m.authorId !== selfId || !/^\d+$/.test(m.id)) return null;
  if (isPetNotice(m)) return null;
  return { channelId: m.channelId, lastMessageId: m.id, mentionCount: 0 };
}

export function isChannelUnread(
  channel: Channel,
  readStates: Record<string, ReadState>,
): boolean {
  if (!channel.lastMessageId) return false;
  const rs = readStates[channel.id];
  if (!rs || !rs.lastMessageId) return true;
  // Both should be snowflakes (pure digit strings) but guard anyway —
  // a stale optimistic placeholder leaking into either side would
  // crash BigInt(). Treat invalid ids as "not unread" so we don't
  // surface a phantom unread badge on a misbehaving row.
  if (!/^\d+$/.test(channel.lastMessageId) || !/^\d+$/.test(rs.lastMessageId)) {
    return false;
  }
  return BigInt(channel.lastMessageId) > BigInt(rs.lastMessageId);
}

/** Mention count for a channel (0 if no read state row). */
export function channelMentionCount(
  channelId: string,
  readStates: Record<string, ReadState>,
): number {
  return readStates[channelId]?.mentionCount ?? 0;
}

/** Every voice state currently in the given channel. Takes the
 *  `voiceStatesByUser` map directly (not the whole `State`) so callers on
 *  the selector hook can pass just that slice without subscribing to all
 *  of state. */
export function voiceStatesForChannel(
  voiceStatesByUser: Record<string, VoiceState>,
  channelId: string,
): VoiceState[] {
  const out: VoiceState[] = [];
  for (const v of Object.values(voiceStatesByUser)) {
    if (v.channelId === channelId) out.push(v);
  }
  return out;
}

/** This user's current voice state, if any. Takes the `voiceStatesByUser`
 *  map directly (see voiceStatesForChannel). */
export function selfVoiceState(
  voiceStatesByUser: Record<string, VoiceState>,
  selfUserId: string | undefined,
): VoiceState | null {
  if (!selfUserId) return null;
  return voiceStatesByUser[selfUserId] ?? null;
}

/** Pause before hangUpCall's one retry of a failed server leave. */
const HANGUP_RETRY_MS = 750;

/** When hangUpCall tries again a leave it has stopped showing (see the
    failure path in runHangUpCall): about a minute in all. After that READY,
    a reload or a roster refresh puts the call back on screen to leave. */
const HANGUP_BACKGROUND_RETRY_MS: readonly number[] = [5_000, 15_000, 45_000];

/** Is `channelId` a stage room? Stage participants hold no voice row
 *  (joinStage writes stage_participants only), so hangUpCall drops nothing
 *  locally for one and leaves through leaveStage. The same two signals as
 *  Shell's isStageChannel. */
function isStageRoom(
  s: Pick<State, 'stageParticipantsByChannel' | 'channelsByGuild'>,
  channelId: string,
): boolean {
  if (s.stageParticipantsByChannel[channelId]) return true;
  for (const list of Object.values(s.channelsByGuild)) {
    const ch = list.find((c) => c.id === channelId);
    if (ch) return ch.type === 'guild_stage';
  }
  return false;
}

/** hangUpCall's options — see AppStateValue.hangUpCall. */
export type HangUpCallOptions = { stage?: boolean; teardown?: boolean; notifyServer?: boolean };

/**
 * The body of AppStateValue.hangUpCall (see there), outside the provider so
 * it can be tested without React. `teardown` is voice.ts's hangUpVoice;
 * `joinedAgain` asks voice.ts whether this device has started a NEW join of
 * the channel since (claimed after the hang-up, or connected to it again).
 */
export async function runHangUpCall(
  deps: {
    /** The state at the hang-up. */
    state: Pick<
      State,
      'voiceStatesByUser' | 'dmChannels' | 'channelsByGuild' | 'stageParticipantsByChannel'
    >;
    /** The state now, for the steps that run later. */
    getState: () => Pick<State, 'voiceStatesByUser'>;
    selfId: string | null;
    dispatch: (action: Action) => void;
    rest: Pick<RestClient, 'leaveVoice' | 'leaveStage' | 'listVoiceStates'>;
    teardown: () => void;
    joinedAgain: (channelId: string) => boolean;
    toast: (message: string) => void;
    retryDelayMs: number;
    backgroundRetryDelaysMs: readonly number[];
  },
  channelId: string,
  opts: HangUpCallOptions = {},
): Promise<boolean> {
  const { state: s, selfId, dispatch, rest } = deps;
  // Our own row in the channel settles it: stage participants never have one.
  const mine = selfId === null ? undefined : s.voiceStatesByUser[selfId];
  const selfRowHere = mine?.channelId === channelId;
  const stage = opts.stage ?? (!selfRowHere && isStageRoom(s, channelId));
  const dm1to1 = s.dmChannels.some((c) => c.id === channelId && c.type === 'dm');
  // 1. Every call surface derives from voiceStatesByUser, so this is the
  //    hang-up the user sees, now. The reducer re-checks where our row is.
  if (!stage && selfId !== null) {
    dispatch({
      type: 'VOICE_SELF_LEFT',
      userId: selfId,
      channelId,
      purgeChannel: dm1to1,
      evenIfGone: opts.notifyServer !== false,
    });
  }
  // 2. Local teardown, cancelling any join still in flight. Not awaited: the
  //    server leave below runs alongside it.
  if (opts.teardown !== false) deps.teardown();
  if (opts.notifyServer === false) return true;
  // The server's leave is per channel, not per session: sent after the user
  // has joined this channel AGAIN — on this device (voice.ts knows) or on
  // another (our row is back with another session) — it would end that new
  // call. Nor is there anything left for it to do then: the join's upsert
  // replaced the session this hang-up was ending.
  const endedSessionId = mine?.channelId === channelId ? mine.sessionId : null;
  const rejoined = (): boolean => {
    if (deps.joinedAgain(channelId)) return true;
    const live = selfId === null ? undefined : deps.getState().voiceStatesByUser[selfId];
    return live?.channelId === channelId && live.sessionId !== endedSessionId;
  };
  // 3. The server leave, retried once.
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, deps.retryDelayMs));
      if (rejoined()) return true;
    }
    try {
      if (stage) await rest.leaveStage(channelId);
      else await rest.leaveVoice(channelId);
      return true;
    } catch (e) {
      // Already gone server-side: that's what a leave wants.
      if (e instanceof ApiError && e.status === 404) return true;
      lastError = e;
    }
  }
  // Both attempts failed. Ask the server where things stand rather than
  // trust the optimistic leave.
  if (!stage) {
    let roster: VoiceState[] | null = null;
    try {
      roster = (await rest.listVoiceStates(channelId)).voiceStates;
    } catch {
      // Unreachable too: see below.
    }
    if (roster !== null && !roster.some((v) => v.userId === selfId)) {
      // We're out after all: an attempt failed only after its leave had
      // taken (the route can still fail after its echo). Nothing to report.
      // Show the roster, but not a 1:1 partner's row: lingering here, it
      // reads as an incoming call.
      if (!dm1to1) dispatch({ type: 'VOICE_STATES_MERGE_CHANNEL', channelId, voiceStates: roster });
      return true;
    }
    if (roster !== null && !(dm1to1 && roster.every((v) => v.userId === selfId))) {
      // Still in the call: show it (our row comes back), so the user sees
      // the call is still up and can Leave again.
      dispatch({ type: 'VOICE_STATES_MERGE_CHANNEL', channelId, voiceStates: roster });
    } else {
      // Nothing worth putting back on screen. Either the server can't be
      // reached — the optimistic leave would otherwise stand with nothing
      // left to retry it — or all it has is our row alone in a 1:1 DM, which
      // every call surface reads as a fresh ring-out ("Calling…", ringback)
      // for a call that has already ended. Keep the leave going in the
      // background instead: the server's copy of the call must still end (a
      // ghost row keeps the partner's call from ending, and rings them on
      // their next READY).
      void leaveInBackground(deps, channelId, rejoined);
    }
  }
  deps.toast(
    lastError instanceof ApiError
      ? lastError.message
      : stage
        ? 'Failed to leave stage'
        : 'Failed to leave the call',
  );
  return false;
}

/** runHangUpCall's leave, kept going after it stopped showing the call:
    tried again after each of `backgroundRetryDelaysMs` until the server
    takes it (or has nothing to leave), and dropped the moment the user has
    joined the channel again — then it would end THAT call. */
async function leaveInBackground(
  deps: { rest: Pick<RestClient, 'leaveVoice'>; backgroundRetryDelaysMs: readonly number[] },
  channelId: string,
  rejoined: () => boolean,
): Promise<void> {
  for (const delayMs of deps.backgroundRetryDelaysMs) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (rejoined()) return;
    try {
      await deps.rest.leaveVoice(channelId);
      return;
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) return;
    }
  }
}

// ── Notification ping ──────────────────────────────────────────────────────
//
// We use the Web Audio API to synthesize a short two-note chime instead of
// shipping an audio asset. Browsers gate AudioContext creation behind a
// user gesture — first call in a fresh tab may silently fail before the
// user has interacted with the page. That's fine: the mention badge in
// the rail is the authoritative signal; the ping is a redundancy.
//
// We rate-limit to one ping per second so a burst of mentions doesn't
// produce a chord.

let audioCtx: AudioContext | null = null;
let lastPingAt = 0;

function playMentionPing(): void {
  // Delegate to the shared sound library so message + call sounds share
  // one AudioContext and one implementation. Kept as a thin wrapper so
  // the existing call sites don't change.
  void audioCtx;
  void lastPingAt;
  playMessagePing();
}

// ── Aggregate selectors ────────────────────────────────────────────────────

/**
 * Sum of mention counts across every channel the user has access to.
 * Used to drive the document title prefix `(N) Zekktris` so the user
 * sees mention counts in the browser tab even when Zekktris isn't
 * focused. Excludes the currently-active channel since the user is
 * presumably reading it (and the gateway will ack-clear the count
 * imminently anyway).
 */
export function totalMentionCount(
  readStates: Record<string, ReadState>,
  exceptChannelId?: string,
): number {
  let total = 0;
  for (const [channelId, rs] of Object.entries(readStates)) {
    if (channelId === exceptChannelId) continue;
    total += rs.mentionCount;
  }
  return total;
}

// ── Notification override resolution ────────────────────────────────────────

export type NotificationLevel = 'all' | 'mentions' | 'nothing';

/**
 * Resolve the effective notification level for a channel using the
 * client's cached overrides. Mirrors the server-side resolution rule
 * (channel > guild > default 'all'). Used by:
 *   - DMList / ChannelList: skip unread badge increments for muted
 *     channels (level === 'nothing')
 *   - totalMentionCount: optionally skip muted channels
 *   - GuildInfoCard / ChannelEditModal: render the current toggle state
 *
 * The override map is keyed `${type}:${id}` and lives on State; this
 * selector takes the map directly so it's cheap to call from selectors
 * that already have the map in scope.
 */
export function effectiveNotificationLevel(
  overrides: Record<string, NotificationLevel>,
  channelId: string,
  guildId: string | null,
): NotificationLevel {
  const channel = overrides[`channel:${channelId}`];
  if (channel) return channel;
  if (guildId) {
    const guild = overrides[`guild:${guildId}`];
    if (guild) return guild;
  }
  return 'all';
}

/**
 * Convenience predicate — is the channel muted? Equivalent to
 * `effectiveNotificationLevel(...) === 'nothing'` but reads cleaner at
 * call sites that just want a boolean.
 */
export function isChannelMuted(
  overrides: Record<string, NotificationLevel>,
  channelId: string,
  guildId: string | null,
): boolean {
  return effectiveNotificationLevel(overrides, channelId, guildId) === 'nothing';
}

/**
 * Is the given user blocked by the current user? Looked up from the
 * cached relationships list, so this is O(n) but n is tiny in practice
 * (relationships scale with the user's social graph). Used by
 * MessageItem to collapse messages from blocked authors.
 */
export function isUserBlocked(
  relationships: State['relationships'],
  userId: string,
): boolean {
  return relationships.some((r) => r.type === 'blocked' && r.user.id === userId);
}

/**
 * Zekk Pets: the 1:1 DMs with `userId` whose pet is loaded. Whether their
 * pet may be adopted, accepted or renamed (GET's `canAct`, and `eligible`,
 * which needs it) follows a block or unblock between the two of them, and
 * no pet event says so — so applyRelationship re-reads these.
 */
export function petDmIdsWithUser(
  state: Pick<State, 'zekkPetEnabled' | 'dmChannels' | 'dmPets'>,
  userId: string,
): string[] {
  if (!state.zekkPetEnabled) return [];
  return state.dmChannels
    .filter(
      (c) => c.type === 'dm' && c.id in state.dmPets && (c.recipients ?? []).some((r) => r.id === userId),
    )
    .map((c) => c.id);
}

/**
 * Whether a reconnect re-reads the open channel's pet: any 1:1 DM, loaded or
 * not. A loaded pet may have missed a DM_PET_UPDATE during the drop, and a DM
 * whose first fetch failed (the API restarting as it opened) has no entry,
 * which every other refetch needs.
 */
export function reloadsPetOnReconnect(
  state: Pick<State, 'dmChannels' | 'dmPets'>,
  channelId: string,
): boolean {
  return (
    channelId in state.dmPets ||
    state.dmChannels.some((c) => c.id === channelId && c.type === 'dm')
  );
}

/**
 * The channel the route shows. AppState doesn't track the active channel,
 * so it's read from the URL (the router encodes it as the last segment of
 * /channels/<...>/<channelId>).
 */
function routeChannelId(): string | null {
  return typeof window !== 'undefined'
    ? window.location.pathname.match(/\/channels\/[^/]+\/([^/?#]+)/)?.[1] ?? null
    : null;
}


/** `list` with `change` made to each item, or `list` itself when that changes
    none of them. */
function changeEach<T>(list: T[], change: (item: T) => T): T[] {
  let next: T[] | null = null;
  list.forEach((item, i) => {
    const to = change(item);
    if (to !== item) (next ??= [...list])[i] = to;
  });
  return next ?? list;
}

/** The same for each of several lists. */
function changeLists<T>(lists: Record<string, T[]>, change: (item: T) => T): Record<string, T[]> {
  let next: Record<string, T[]> | null = null;
  for (const [key, list] of Object.entries(lists)) {
    const to = changeEach(list, change);
    if (to !== list) (next ??= { ...lists })[key] = to;
  }
  return next ?? lists;
}

/**
 * Return dmChannels with `userId`'s recipient status updated, or the SAME
 * array reference when nothing changed (so memoized consumers skip work).
 * Presence events are the hottest gateway traffic; the identity-preserving
 * fast path matters.
 */
function patchDmRecipientStatus(
  dmChannels: Channel[],
  userId: string,
  status: PublicUser['status'],
): Channel[] {
  let next: Channel[] | null = null;
  for (let i = 0; i < dmChannels.length; i++) {
    const c = dmChannels[i]!;
    const rIdx = c.recipients ? c.recipients.findIndex((r) => r.id === userId) : -1;
    if (rIdx === -1 || c.recipients![rIdx]!.status === status) continue;
    const recipients = c.recipients!.slice();
    recipients[rIdx] = { ...recipients[rIdx]!, status };
    if (!next) next = dmChannels.slice();
    next[i] = { ...c, recipients };
  }
  return next ?? dmChannels;
}
