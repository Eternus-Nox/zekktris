/**
 * Wire-format types
 * -----------------
 * These mirror the JSON shapes the server actually emits. Snowflake ids are
 * always decimal strings on the wire; the server's BigInt-to-string
 * conversion in lib/dto.ts is what produces them. We don't reify them back
 * into BigInt on the client because string equality is fine for keying React
 * lists and we never do arithmetic on them.
 *
 * Subset for v1 UI: only the fields the client actually reads. If a field
 * exists on the server but isn't here, the client just ignores it (extra
 * keys on JSON.parse are harmless). When new UI features need more fields,
 * add them here without coupling to the server's full DTO surface.
 */

import type { PetMood, PetStage, PetStatus, PetTaskKey } from '@zekktris/shared/pets';

export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  /** Cosmetic avatar decoration id (CSS ring/glow). Null = none. */
  avatarDecoration?: string | null;
  /** Whether the current viewer may DM / ring this user under the target's
      privacy policy (friend, or server-member opt-in + a shared guild). Only
      populated by the single-profile fetch (GET /users/:id); undefined on
      list-derived users. The profile card uses it to gate Message + Call. */
  canMessage?: boolean;
  /** Perk tier title (Scout/Guardian/Legend). Only populated by the
      single-profile fetch; null when the user has no tier or opted out of
      showing it. */
  subscriptionTier?: 'scout' | 'guardian' | 'legend' | null;
  /** Optional on PublicUser because most surfaces (member lists,
      message authors) don't carry banners — they're fetched on
      demand when the profile card opens. SelfUser narrows this
      to a required nullable since /users/@me always returns it. */
  bannerUrl?: string | null;
  /** Free-form "about me" bio shown on the profile card. The server sends it
      in the public DTO; optional here because list-derived users omit it
      (fetched on demand when the profile card opens). */
  bio?: string | null;
  status: 'online' | 'idle' | 'dnd' | 'offline' | 'invisible';
  customStatus: string | null;
  /** "Last online" (ISO 8601), for rendering "Last seen 3h ago" under an
      offline friend. ONLY populated by GET /users/@me/relationships, and only
      on rows whose `type` is 'friend' — pending requests, blocked users, and
      every other user lookup (member lists, message authors, GET /users/:id)
      omit it or send null, because last-seen is friends-only by policy.
      null = never observed online, or not visible to you. Meaningless while
      the user is online (the status dot is the live truth); the server
      freezes it while they're invisible, so it can never be used to tell an
      invisible user apart from a genuinely offline one. */
  lastSeenAt?: string | null;
  /** Emoji alongside the custom status text. Independent — text-only,
      emoji-only, or both are all valid combinations. */
  customStatusEmoji?: string | null;
  /** Optional auto-clear time (ISO 8601). The client renders the
      status as cleared once this passes, even before the server
      updates the row. */
  customStatusExpiresAt?: string | null;
  /** E2EE identity public key (X25519, base64-encoded). Null when the
      user has not yet generated a keypair; senders fall back to
      plaintext for users with no key. Optional for back-compat with
      sessions issued before the column existed. */
  publicKey?: string | null;
  /** True for bot accounts. Drives the BOT badge. Optional for
      back-compat with payloads serialized before bots existed;
      treat missing as false. */
  isBot?: boolean;
  /** Custom name tag ("clan tag") rendered IN FRONT of the name —
      label-only (≤4 chars). Renders only when a label is set. tagColor is a
      #rrggbb hex (defaults to accent when null). */
  tagLabel?: string | null;
  tagColor?: string | null;
  /** Instance staff role. Present (and true) only for administrators /
      moderators — regular members omit both. Drives the subtle staff badge
      next to the name. Admin takes precedence when both are somehow set. */
  isAdmin?: boolean;
  isModerator?: boolean;
  /** Staff "shimmer" color (#rrggbb). Present only for instance staff who set
      one; makes the display name shimmer in this color, overriding role colors.
      On SelfUser it's always present (null = off) so the settings toggle
      pre-fills. */
  staffColor?: string | null;
  /** Optional soft glow layered on the staff shimmer. Present (with staffColor)
      only for staff; on SelfUser it's always present so the toggle pre-fills. */
  staffGlow?: boolean;
}

/** A single entry in a DM's poke history (newest-first, capped at 6),
    returned by GET /channels/:id/pokes. */
export interface PokeHistoryEntry {
  id: string;
  /** poke | heart | wave | like | fire. */
  pokeType: string;
  /** The poker's user id (stringified BigInt). */
  initiatorId: string;
  /** Who was poked (the current user, for received-poke history). */
  recipientId: string;
  /** ISO 8601 timestamp. */
  createdAt: string;
  /** Whether it had already been looked at BEFORE this listing (the listing
   *  itself marks them seen). Absent from servers older than the badge
   *  (migration 0120). */
  seen?: boolean;
  /** The poker's display name (username fallback). */
  initiatorName: string;
}

/**
 * A 1:1 DM's PENDING poke (servers with READY features.poke_state): the
 * newest poke the current user got in that DM in the last 72 hours that they
 * haven't answered — by poking back, sending a message there, or dismissing
 * it (rest.dismissPoke). Opening the DM doesn't answer it; looking at its
 * pokes (rest.listPokes) only marks it `seen`.
 */
export interface PendingPoke {
  /** The newest pending poke's id (stringified BigInt) — the POKE event's id. */
  id: string;
  /** poke | heart | wave | like | fire. */
  pokeType: string;
  emoji: string;
  /** Who poked (stringified BigInt): the other person in the DM. */
  initiatorId: string;
  /** ISO 8601. */
  createdAt: string;
  /** Unanswered pokes in this DM (1..6). */
  count: number;
  /** Every one of them has been looked at. */
  seen: boolean;
}

/** POKE gateway payload (snake_case). `id` / `created_at` are absent from
 *  servers older than features.poke_state. */
export interface PokeEventPayload {
  channel_id: string;
  poke_type: string;
  emoji: string;
  initiator_id: string;
  initiator_name: string;
  id?: string;
  created_at?: string;
}

/** POKE_STATE gateway payload (snake_case like POKE): the current user's
 *  pending poke on one DM now — sent to their own devices only, when it is
 *  seen (pending.seen true), answered or dismissed (null). A NEW poke arrives
 *  as POKE instead. */
export interface PokeStatePayload {
  channel_id: string;
  pending: {
    id: string;
    poke_type: string;
    emoji: string;
    initiator_id: string;
    created_at: string;
    count: number;
    seen: boolean;
  } | null;
}

/** A bot account owned by the current user. Like a PublicUser but with
    the owner id. Bots authenticate via a static token (returned only at
    create/regenerate, never on this DTO). */
export interface Bot extends PublicUser {
  botOwnerId: string | null;
  /** Configured event callback URL, or null if the bot has no event
      subscription. The signing secret is never included here. */
  botEventUrl?: string | null;
}

/** A slash-command registered on a bot (owner view). */
export interface BotCommand {
  id: string;
  botId: string;
  /** null = global; otherwise scoped to this guild. */
  guildId: string | null;
  name: string;
  description: string;
  createdAt: string;
}

/** A command available in a guild (composer slash-picker view). */
export interface GuildCommand {
  id: string;
  botId: string;
  botName: string;
  name: string;
  description: string;
}

export interface SelfUser extends PublicUser {
  email: string;
  /** On the self user this is the status the user PICKED — the same value
      as `chosenStatus` (never 'offline'), except during a pre-update
      client's automatic away, when this reads 'idle' and `chosenStatus`
      'online' — NOT the effective presence that PublicUser.status carries:
      older native builds read their own `status` as their pick, so the
      server keeps that meaning here. Servers that predate multi-device
      presence send their single status column, which can read 'offline'
      before the gateway identifies. */
  status: PublicUser['status'];
  /** The status the user PICKED (online / idle = "Away" / dnd / invisible) —
      what the status picker shows and edits via `patchMe({ status })`
      (which marks the PATCH as a manual pick). Status picker:
      `chosenStatus ?? status`. The guild_id=null PRESENCE_UPDATE frame for
      the user's own id carries `chosen_status`, which keeps this in sync
      when the pick is made on another device. Absent from servers that
      predate multi-device presence (READY features.presence_activity). */
  chosenStatus?: 'online' | 'idle' | 'dnd' | 'invisible';
  /** The EFFECTIVE presence everyone sees (unmasked: 'invisible' here reads
      'offline' to others), derived by the server from chosenStatus and the
      activity of each connected device. A snapshot as of this response:
      the user's own dot is kept current by PRESENCE_UPDATE frames for their
      own id; before the first one, show `effectiveStatus ?? status`. Absent
      from servers that predate it (older multi-device servers sent the
      effective value in `status`; pre-multi-device servers have one value). */
  effectiveStatus?: 'online' | 'idle' | 'dnd' | 'offline' | 'invisible';
  /** Whether the account's email has been confirmed. Drives the
      verify-email gate when the deployment requires verification. */
  emailVerified: boolean;
  bio: string | null;
  bannerUrl: string | null;
  locale: string;
  /** Instance-level admin flag (server operator). When true the
      client surfaces the /admin route; when false /admin renders an
      "access denied" message because the API will reject the
      requests anyway. */
  isAdmin?: boolean;
  /** Instance moderator — restricted staff subset of the admin panel
      (security log, ban/unban, sign-out, capped gifting, DOB reset,
      server observe). */
  isModerator?: boolean;
  /** Whether the user's achievements shelf is visible to others. */
  achievementsPublic?: boolean;
  /** Account-level toggle for achievement-unlock notifications (push + in-app). */
  notifyAchievements?: boolean;
  /** Account-level toggle for reaction notifications (push when someone reacts
      to your message). */
  notifyReactions?: boolean;
  /** Per-user guild rail ordering. Null = no preference; client falls
      back to the natural order returned by `listGuilds`. Authoritative
      across devices — written by `setGuildOrder`. Optional in the
      type for back-compat with stored sessions from older builds. */
  guildOrder?: string[] | null;
  /** Per-user rail folders. Each folder is a named, optionally colored
      container that bundles some of the user's guilds. The folder's
      position in the rail is derived from its first contained guild's
      position. Optional in the type for back-compat with sessions
      issued before the column existed (server defaults to []). */
  guildFolders?: GuildFolder[];
  /** DM read-receipts opt-out. When false, the server suppresses
      delivered_at/viewed_at stamping for messages this user receives,
      and the sender's UI shows "Sent" forever on those DMs. Default
      true. Toggle via `updateMe({ dmReadReceiptsEnabled })`. Optional
      for back-compat with sessions issued before the column existed. */
  dmReadReceiptsEnabled?: boolean;
  /** Privacy: when true, anyone who shares a guild with this user can
      DM and 1:1 call this user. When false (default), only friends can.
      Toggle via `updateMe({ allowDmsFromServerMembers })`. Optional for
      back-compat with sessions from before the column existed. */
  allowDmsFromServerMembers?: boolean;
  /** The account's date of birth (YYYY-MM-DD), or null for a legacy account
      that never set one. Self-only. */
  dateOfBirth?: string | null;
  /** True while the user may still change their own DOB (unlocked). Drives the
      one-time "confirm your date of birth" prompt. Locked (false) at signup and
      after the one self-change; an admin can reopen it. */
  canChangeDob?: boolean;
  /** Whether the perk tier title shows on the profile popup. */
  showSubscriptionTier?: boolean;
  /** Effective perk tier (own or inherited from a supervising parent).
      Null/undefined = none → base perks. */
  subscriptionTier?: 'scout' | 'guardian' | 'legend' | null;
  /** Membership expiry (ISO); null = unlimited/forever. */
  subscriptionExpiresAt?: string | null;
  /** True when the membership is inherited from a supervising parent. */
  subscriptionInherited?: boolean;
  /** Whether the tier TITLE applies. False for founder (grandfathered)
      memberships — perks without a title until a tier is chosen. */
  subscriptionTitled?: boolean;
  /** 'gift' (admin-given) | 'founder' (grandfathered). */
  subscriptionSource?: string | null;
  createdAt: string;
}

/** A single rail folder definition. Stored server-side as JSONB on
    the user record; written via `updateGuildFolders` (replaces the
    full list). Ids are client-generated with the `fldr_` prefix so
    the client can build the UI without a round-trip on creation. */
export interface GuildFolder {
  id: string;
  name: string;
  /** 6-digit hex with leading `#`, or null for the default tint. */
  color: string | null;
  /** Ordered list of guild ids contained in this folder. A guild can
      belong to at most one folder server-side (later writes win). */
  guildIds: string[];
}

export interface Guild {
  id: string;
  name: string;
  description: string | null;
  iconUrl: string | null;
  bannerUrl: string | null;
  ownerId: string;
  systemChannelId: string | null;
  /** Opt-in to the public /discover directory. */
  discoverable?: boolean;
  /** Long-form pitch shown on the directory. Falls back to
      `description` when null. Optional because older API responses
      may not include the field; the discovery view treats undefined
      and null identically. */
  discoveryDescription?: string | null;
  /** Category tag shown on the discovery card and used by the
      left-rail filter. One of `DISCOVERY_CATEGORIES`. */
  discoveryCategory?: DiscoveryCategory | null;
  /** AFK voice channel — users joining this channel are auto-muted
      at the SFU level (canPublish=false on the LiveKit grant). Null
      means no AFK channel is configured. Optional for back-compat. */
  afkChannelId?: string | null;
  /** Idle threshold in seconds before the (v1.x) auto-move sweep
      relocates a user to the AFK channel. Bounded 60–3600 server-side. */
  afkTimeoutSeconds?: number;
  /** Welcome message: channel + enabled toggle + template. Empty
      template renders the default "Welcome to the server, {user}!"
      greeting on the server side. {user} substitutes to a mention
      of the joining member. */
  welcomeChannelId?: string | null;
  welcomeMessageEnabled?: boolean;
  welcomeMessageTemplate?: string | null;
  /** Markdown rules shown during onboarding. Non-null gates new
   *  members behind a 'pending' membershipState until they
   *  acknowledge. Null = no onboarding gate. */
  rulesContent?: string | null;
  /** ISO timestamp of the last rules edit. Null when rulesContent
   *  is null. */
  rulesUpdatedAt?: string | null;
}

/** Canonical category list. Stored as text in the database, validated
    against this exact array in the patchGuild route, and rendered in
    the discovery left-rail in this order. Adding a new category
    requires NO migration — just append to this array.

    "Other" is the fallback bucket for any guild whose category is
    null or unrecognized; we render it explicitly in the rail so
    those guilds remain discoverable even if their category was set
    by a previous deploy with a now-removed tag. */
export const DISCOVERY_CATEGORIES = [
  'Gaming',
  'Music',
  'Entertainment',
  'Education',
  'Science & Technology',
  'Content Creator',
  'Anime & Manga',
  'Movies & TV',
  'Other',
] as const;

export type DiscoveryCategory = (typeof DISCOVERY_CATEGORIES)[number];

export interface DiscoverableGuild {
  id: string;
  name: string;
  description: string | null;
  discoveryDescription: string | null;
  discoveryCategory: DiscoveryCategory | null;
  iconUrl: string | null;
  bannerUrl: string | null;
  memberCount: number;
  vanityUrlCode: string | null;
}

export interface Channel {
  id: string;
  type:
    | 'guild_text'
    | 'guild_category'
    | 'guild_voice'
    | 'guild_stage'
    | 'guild_forum'
    | 'guild_link'
    | 'dm'
    | 'group_dm'
    | 'public_thread';
  guildId: string | null;
  parentId: string | null;
  name: string | null;
  topic: string | null;
  position: number;
  nsfw: boolean;
  rateLimitPerUser: number;
  /** Voice channels only: when true, voice is disabled in the channel — no
      one can talk (participants join muted at the SFU). Optional for
      back-compat with older API responses; treat undefined as false. */
  voiceDisabled?: boolean;
  /** 1:1 DMs only: current messaging-streak day count (both parties
      messaged on consecutive UTC days). Present only when > 0. */
  streak?: number;
  /** 1:1 DMs only, on the DM list (GET /users/@me/channels): the newest
      unanswered poke the current user got here. Present only while one is
      pending, and only from servers with READY features.poke_state. */
  pendingPoke?: PendingPoke;
  lastMessageId: string | null;
  /** For threads: id of the parent-channel message that started this thread. */
  parentMessageId?: string | null;
  /** ISO timestamp when this thread was archived; null for active threads
      and non-thread channels. */
  threadArchivedAt?: string | null;
  threadResolvedAt?: string | null;
  /** For threads: ISO timestamp of the most recent message posted in
      this thread. Drives the auto-archive countdown. Null for non-thread
      channels. */
  threadLastActivityAt?: string | null;
  /** For threads: idle duration in minutes before auto-archive. One of
      60 / 1440 / 4320 / 10080. Null for non-thread channels. */
  threadAutoArchiveMinutes?: number | null;
  /** For guild_link channels: the bookmark target URL. NULL for every
      other channel type. The sidebar's LinkChannelRow uses this both
      for the confirm-leave dialog (showing the destination host) and
      for the actual window.open call on confirm. Optional in the
      type for back-compat with older API responses. */
  linkUrl?: string | null;
  createdAt?: string;
  /** True if this channel has any permission overrides. Drives the
      lock glyph next to restricted channels in the rail. Optional
      since older API responses may not include the field. */
  restricted?: boolean;
  /** What the current user may do in this channel, as a decimal bitfield.
      Like `restricted` only in the answer of listGuildChannels. */
  permissions?: string;
  /** DM/group-DM channels only. The OTHER recipients (excludes the
      requesting user). Used to render "DM with X" headers without a
      separate user-fetch round-trip. */
  recipients?: PublicUser[];
  /**
   * Shared-key E2EE state for 1:1 DMs. Same value seen by both
   * recipients (vs the previous per-user keys map).
   *
   *   e2eeEnabled  — true iff E2EE is on for this DM.
   *   e2eeSalt     — 16-byte base64 PBKDF2 salt. Public; used by
   *                  both participants to rederive the same key
   *                  from their shared password.
   *   e2eeVerifier — base64 SHA-256 of the derived key. Lets the
   *                  client confirm the user typed the right
   *                  password without exposing the key.
   *   e2eePurgeProofSet — whether the server holds a purge-proof
   *                  hash for this DM (the hash is never sent).
   *                  `false` on an encrypted DM: a client holding
   *                  the key should register one
   *                  (`registerDmE2eePurgeProof`). Absent on older
   *                  servers.
   *
   * When enabled is false, salt + verifier are null. Disabling
   * purges all encrypted messages in the conversation.
   */
  e2eeEnabled?: boolean;
  e2eeSalt?: string | null;
  e2eeVerifier?: string | null;
  e2eePurgeProofSet?: boolean;
}

export interface Attachment {
  id: string;
  filename: string;
  contentType: string;
  size: number;
  url: string;
  width: number | null;
  height: number | null;
  /** True for voice messages — replace the generic file chip with a
      custom playback control. */
  isVoiceMessage: boolean;
  /** Duration in seconds. Only set for voice messages. */
  durationSeconds: number | null;
  /** Base64-encoded waveform bytes (typically 32-64 samples). Only
      set for voice messages. */
  waveform: string | null;
  /** Inline preview thumbnail URL, or null. Non-E2EE: a server-made ~480px
      webp; E2EE: the .zke URL of a client-made, channel-key-encrypted
      thumbnail. Null = load the full image (`url`) inline. */
  thumbnailUrl: string | null;
  /** ISO timestamp of when media retention aged out the FULL-SIZE original,
      or null while it is still stored (the normal case, and what every
      locally-synthesized attachment should use).

      Non-null means the original is GONE: `url` will not resolve, so don't
      fetch it, don't offer "open original"/download, and render the kept
      `thumbnailUrl` with an "original expired" affordance instead of a broken
      image. The message, its text, the filename and the dimensions are all
      still intact — only the full-size bytes were reclaimed.

      Optional so optimistic/placeholder attachments can omit it; the server
      always sends it. */
  blobExpiredAt?: string | null;
}

export interface ReactionAggregate {
  emoji: string;
  count: number;
  me: boolean;
}

/**
 * Structured payload attached to special message types. Discriminated
 * on `kind`. Currently:
 *
 *   - 'call': for `type === 'system_call'`. Carries enough info to
 *     render "Call ended · 5m 23s" (when missed=false) or "Missed call
 *     from <user>" (when missed=true).
 *
 * Future system message types should add a new union variant here
 * rather than introducing a new typed field on Message.
 */
export type MessageMetadata =
  | {
      kind: 'call';
      /** True when the caller hung up before the callee answered. The
       *  message renders as a missed call in that case. */
      missed: boolean;
      /** Answered-to-ended span in milliseconds. 0 when missed=true. */
      durationMs: number;
      /** Caller's user id (stringified BigInt). */
      initiatorId: string;
    }
  | {
      /** A "your DM streak expires soon" warning. The row is type 'default'
       *  but renders as a quiet notice (not a bubble) when this is present. */
      kind: 'streak_warning';
      /** Streak day count at warning time. */
      streak: number;
    }
  | {
      /** A poke / nudge. Row is type 'default'; rendered as a centered notice
       *  ("👉 poked you") + a buzz on the recipient. */
      kind: 'poke';
      /** Variant — drives the emoji + verb shown:
       *  poke | heart | wave | like | fire. */
      pokeType: string;
      /** The poker's user id (stringified BigInt). */
      initiatorId: string;
    }
  | {
      /** The disappearing-messages timer of the DM changed. The row is type
       *  'system_disappearing'; its `content` is a readable third-person
       *  fallback for clients that don't know the type ("Alex set
       *  disappearing messages to 1 day."), and new clients render "You…" /
       *  "<name>…" from this metadata instead. */
      kind: 'disappearing_timer';
      /** The new timer in seconds; 0 = turned off. */
      timerSeconds: number;
      /** Who changed it (stringified BigInt). */
      initiatorId: string;
    }
  | {
      /** Something happened to the DM's Zekk Pet. The row is type
       *  'system_pet'; its `content` is a readable third-person fallback for
       *  clients that don't know the type, and new clients build "You…" /
       *  "<name>…" from this metadata instead. */
      kind: 'pet';
      event: PetNoticeEvent;
      /** The pet's name at the time of the notice. */
      petName: string;
      stage: PetStage;
      /** Who caused it (stringified BigInt); null for events the server's
       *  daily check caused (asleep, ran_away). */
      actorId: string | null;
      /** The pet's colour when the notice was posted, from servers of
       *  Nov 13 – Dec 8 2026 (pets had colours of their own then). Not
       *  drawn: a pet wears each viewer's own Appearance theme. */
      petColor?: string;
    };

/** What a 'system_pet' notice reports. */
export type PetNoticeEvent =
  | 'invited'
  | 'adopted'
  | 'hatched'
  | 'evolved'
  | 'asleep'
  | 'awake'
  | 'ran_away'
  | 'renamed';

export interface Message {
  id: string;
  channelId: string;
  authorId: string | null;
  author: PublicUser | null;
  type: string;
  content: string;
  replyToId: string | null;
  pinned: boolean;
  editedAt: string | null;
  mentionsEveryone: boolean;
  mentionedUserIds: string[];
  mentionedRoleIds: string[];
  attachments: Attachment[];
  reactions: ReactionAggregate[];
  /** Resolved link previews. Empty array means "scanned, nothing
      previewable"; null means "not resolved yet" (transient state
      during the ~1s between send and background fetch completing). */
  embeds: MessageEmbed[] | null;
  /** Set when this message has an attached poll. Null otherwise. */
  poll: Poll | null;
  /** Set when this message has an attached sticker. The id stays
      constant even if the sticker is later deleted; `sticker` carries
      the rendering snapshot (null if the sticker is gone). */
  stickerId: string | null;
  sticker: Sticker | null;
  /** Set when this message is a forward. The id of the SOURCE message
      (preserved across deletion of the source row). Null for non-
      forwarded messages. */
  forwardedFromMessageId: string | null;
  /** Source content snapshot — present whenever forwardedFromMessageId
      is set. Renderers show this in a quoted block under any
      forwarder-supplied content. */
  forwardedFrom: ForwardSource | null;
  /** When set, this message was posted by a webhook. Renderers use this
      as a signal to swap in `authorOverrideName` / `authorOverrideAvatar`
      in place of the embedded author's user record. */
  webhookId: string | null;
  authorOverrideName: string | null;
  authorOverrideAvatar: string | null;
  /** DM read-receipt timestamps. Both NULL on guild messages and on
      DM messages where the recipient has receipts off. Drive the
      Sent / Delivered / Read indicator under the sender's last own
      message in a 1:1 DM. Optional for back-compat with older
      server builds that don't ship the columns. */
  deliveredAt?: string | null;
  viewedAt?: string | null;
  /** Disappearing messages: the timer (seconds) this message was SENT with,
      or null/absent when it never disappears. Fixed at send time, so
      changing the DM's setting only affects later messages. */
  expireAfterSeconds?: number | null;
  /** Disappearing messages: when this message disappears (ISO server time),
      once a recipient has read it. Null until then. Only present on REST
      responses, and hidden from the author when the reader has read
      receipts off; the live value arrives in MESSAGE_EXPIRY. Convert with
      the server-time offset before comparing to the device clock. */
  expiresAt?: string | null;
  /**
   * Structured metadata for special message types. NULL for ordinary
   * messages. Currently populated for `type === 'system_call'` with
   * `{ kind: 'call', missed, durationMs, initiatorId }` — clients
   * use this to render "Call ended · 5m 23s" vs "Missed call from X".
   */
  metadata?: MessageMetadata | null;
  createdAt: string;
  /**
   * Client-only flag set on optimistic placeholder messages — the bubble
   * is rendered at half opacity until the server response arrives and
   * the placeholder is replaced with the real row. The server never
   * sets this field.
   */
  pending?: boolean;
  /**
   * Client-only flag set when the optimistic send failed (network down,
   * 4xx, etc). The bubble shows a retry affordance instead of fading
   * silently. The server never sets this field.
   */
  failed?: boolean;
  /**
   * The sender's send token, on the send's 201 and on its MESSAGE_CREATE —
   * which goes to every member of the channel, so act on it only for a
   * message whose author is you. The sender's client matches it against the
   * optimistic placeholder's local id to replace the placeholder in place
   * (no duplicate "ghost" bubble when the gateway echo beats the REST
   * response). For a person (not a bot) it is also the send's idempotency
   * key, stored since migration 0139 (messages.client_nonce): a repeat is
   * answered with the message the first try stored. A channel's pages and the
   * single GET have it on your own messages (servers from before 2026-12-26
   * never do), search, pins and the other lists on none: a row that has it
   * need not have been sent just now.
   */
  nonce?: string | null;
  /**
   * The try that stored it (the `attemptId` the send carried), on its
   * MESSAGE_CREATE only, from servers with READY features.send_attempts.
   * Like the nonce, every member gets it; it means something only to the
   * author's client (a cancelled try's own message).
   */
  attemptId?: string | null;
  /**
   * On a send's 201 only: the answer is the message an earlier try of the
   * same send (same nonce) stored, not one this request stored.
   */
  repeated?: boolean;
}

/** MESSAGE_EXPIRY payload (snake_case, see packages/shared events.ts): a
 *  read started these disappearing messages' countdowns. `expires_at` and
 *  `server_now` are ISO server times; compare `expires_at` against the
 *  device clock shifted by (server_now − the device time it arrived). */
export interface MessageExpiryPayload {
  channel_id: string;
  expiries: Array<{ id: string; expires_at: string }>;
  server_now: string;
}

/** DM_SETTINGS_UPDATE payload. camelCase (it predates the snake_case
 *  events); `ttlSecondsAfterRead` is the DM's disappearing-messages timer
 *  for NEW messages, or null for off. */
export interface DmSettingsUpdatePayload {
  channelId: string;
  ttlSecondsAfterRead: number | null;
}

/** One of today's care tasks on a Zekk Pet. */
export interface PetTask {
  key: PetTaskKey;
  /** Completed in the current UTC day. */
  done: boolean;
  /** Points the task awards (once per day). */
  points: number;
  /** `chatty` only: each person's message count today, capped at `goal`. */
  progress?: {
    a?: { userId: string; count: number };
    b?: { userId: string; count: number };
    goal: number;
  };
}

/**
 * The Zekk Pet of a 1:1 DM (camelCase). Server-authoritative: clients show
 * these values and never compute points, level, status or mood themselves.
 * An `invited` pet is an egg with level 0 and no tasks.
 */
export interface PetDTO {
  channelId: string;
  status: PetStatus;
  /** Who sent the adoption invite (stringified BigInt). */
  invitedBy: string | null;
  name: string;
  /** A colour the server still keeps for the pet (pets had colours of their
   *  own from Nov 13 to Dec 8 2026). Not drawn: the owner moved pets back to
   *  each viewer's own Appearance theme, so the same pet can look different
   *  to the two people, and it recolours when the viewer switches theme. */
  color?: string;
  level: number;
  stage: PetStage;
  /** Total points earned. */
  points: number;
  /** Total points at which the current level started. */
  levelFloor: number;
  /** Total points at which the next level starts. */
  nextLevelAt: number;
  mood: PetMood;
  tasks: PetTask[];
  /** Both people messaged today (UTC), i.e. the pet was fed. */
  fedToday: boolean;
  /** Last UTC day (YYYY-MM-DD) the pet was fed. */
  lastFedDay: string | null;
  /** Asleep only: the last UTC day (YYYY-MM-DD) on which feeding still wakes
   *  it; after that day it runs away. */
  wakeBy: string | null;
  adoptedAt: string | null;
  /** The server's current UTC day (YYYY-MM-DD). */
  today: string;
  /** ISO time the current UTC day ends (the next midnight UTC). */
  dayEndsAt: string;
}

/** GET /users/@me/channels/:id/pet. */
export interface DmPetState {
  pet: PetDTO | null;
  /** The streak is alive and at least `minStreak` days, so either person may
   *  invite (only meaningful while `pet` is null). False while `canAct` is. */
  eligible: boolean;
  streak: number;
  minStreak: number;
  /** The viewer may invite, accept or rename right now. False while either
   *  person blocks the other, the viewer is muted or supervision-restricted,
   *  or the other person has left the DM: those writes would only fail, so
   *  hide Adopt / Accept (decline and cancel stay allowed). Absent from older
   *  servers: treat as true. */
  canAct?: boolean;
}

/** DM_PET_UPDATE payload (camelCase). `pet` null = no pet any more (invite
 *  declined / cancelled / expired, or the pet ran away). */
export interface DmPetUpdatePayload {
  channelId: string;
  pet: PetDTO | null;
}

export interface GuildMember {
  guildId: string;
  userId: string;
  user: PublicUser;
  roleIds: string[];
  joinedAt: string;
  /**
   * ISO-8601 timestamp of when the member's timeout ends, or null
   * if they're not timed out. Compare to now() before showing UI
   * indicators — past values mean the timeout expired but the row
   * column hasn't been cleared yet (the message-send route already
   * does the comparison correctly).
   */
  communicationDisabledUntil: string | null;
  /** Onboarding state. 'pending' = the member needs to acknowledge
   *  the guild's rules before they can send / react / join voice.
   *  'active' = full member. Optional for back-compat with older
   *  API responses — undefined is treated as 'active'. */
  membershipState?: 'pending' | 'active';
  /** Timestamp of the member's most recent rules acknowledgment, or
   *  null if they've never acknowledged. The client compares this
   *  against `guild.rulesUpdatedAt` to re-show the OnboardingModal
   *  after an admin updates the rules (re-prompt flow). Optional
   *  for back-compat. */
  rulesAcknowledgedAt?: string | null;
}

/**
 * A persistent invite link to a guild. The `code` is the public token used
 * in `/invite/:code` URLs. Invites optionally have an expiry and a use
 * cap; both null means "permanent, unlimited."
 */
export interface Invite {
  code: string;
  channelId: string;
  guildId: string;
  inviterId: string;
  uses: number;
  maxUses: number | null;
  expiresAt: string | null;
  createdAt: string;
}

/** Public preview shape returned by GET /invites/:code. Surfaces just
    enough information for the /invite/:code landing page to render
    a "join this server" call to action — no auth required to fetch.
    Distinct from `Invite` (which is the owner-side view with usage
    metrics and the inviter id). */
export interface InvitePreview {
  code: string;
  guild: {
    id: string;
    name: string;
    iconUrl: string | null;
    bannerUrl: string | null;
    description: string | null;
    memberCount: number;
  };
  channel: { id: string };
  uses: number;
  maxUses: number | null;
  expiresAt: string | null;
}

/**
 * A guild role. Permissions are an opaque decimal-string bitfield over
 * the 30 known permission bits defined in @zekktris/shared/permissions.
 * Role positions establish the role hierarchy — higher position outranks
 * lower. The `@everyone` role is special: its `id === guildId` and its
 * `position === 0`. It cannot be deleted, and `managed` for it is true.
 */
export interface Role {
  id: string;
  guildId: string;
  name: string;
  color: number;
  position: number;
  permissions: string;
  hoist: boolean;
  mentionable: boolean;
  managed: boolean;
  /** When true, any guild member can grant/revoke this role for
   *  themselves via the self-assign endpoints. Default false. */
  selfAssignable?: boolean;
  /** Admin-set blurb shown beside the role in the Browse Roles UI. */
  description?: string | null;
}

/**
 * A per-channel permission override targeting either a role or an
 * individual member. `allow` and `deny` are decimal-string bitfields;
 * the resolver applies @everyone first, then role overrides in
 * ascending position order, then any matching member override.
 */
export interface PermissionOverride {
  channelId: string;
  targetType: 'role' | 'member';
  targetId: string;
  allow: string;
  deny: string;
}

/**
 * One row per user currently in a voice channel. The gateway emits
 * VOICE_STATE_UPDATE on join/leave/mute changes; channelId is null on the
 * "this user just left voice" variant so clients can drop the entry from
 * their presence map.
 */
export interface VoiceState {
  userId: string;
  channelId: string | null;
  /** Null for DM voice (1-on-1 calls); string for guild voice. */
  guildId: string | null;
  sessionId: string | null;
  selfMute: boolean;
  selfDeaf: boolean;
  /** Only on the broadcast of a server-side move (POST /voice/move, the AFK
   *  sweep). Lets this user's clients tell a real move from another of their
   *  own devices joining that channel, which only that device should follow. */
  moved?: true;
}

export interface ReadState {
  channelId: string;
  /** Most recently acked message in this channel; null = no acks yet. */
  lastMessageId: string | null;
  /** Direct mentions targeting the user since the last ack. */
  mentionCount: number;
}

export interface AuthSession {
  user: SelfUser;
  accessToken: string;
}

/** A short-lived, single-use quick-login code for logging in on another
    device (shown as digits + encoded in a QR). `expiresIn` is seconds.
    @deprecated the logged-in→logged-out direction is being replaced by the
    device-approval flow below (DeviceLoginStart & co). Delete with the
    /auth/quick-login/* routes. */
export interface QuickLoginCode {
  code: string;
  expiresIn: number;
}

// ── Device-approval login ("approve this login on your phone") ──────────────
// The LOGGED-OUT device starts a request and shows `userCode`; the already
// logged-in phone scans/types it, reviews the device metadata, and approves.
//
// TWO SECRETS, NOT INTERCHANGEABLE:
//   userCode   — short, shown on screen + in the QR. Public by construction.
//                Only ever used by an AUTHENTICATED caller to look up and
//                decide the request. Never yields a session.
//   deviceCode — 256-bit, returned once to the starting device. Never render
//                it, never put it in a QR, never log it, never persist it
//                anywhere durable. It alone collects the tokens.
// See apps/api/src/auth/device-login-store.ts for why, and for the phishing
// attack the approval screen exists to defeat.

/** Result of POST /auth/device-login/start. `expiresIn` and `interval` are
    seconds; poll no faster than `interval` or the server will slow you down. */
export interface DeviceLoginStart {
  /** Display + QR this, formatted `ABCD-EFGH`. */
  userCode: string;
  /** SECRET. Hold in memory only. */
  deviceCode: string;
  expiresIn: number;
  interval: number;
}

export type DeviceLoginPlatform = 'ios' | 'android' | 'web' | 'desktop' | 'unknown';

/**
 * The device that is asking to be logged in, as shown on the approval screen.
 *
 * THE SPLIT BELOW IS THE WHOLE POINT — render it. `ipAddress` / `sameNetwork` /
 * `requestedAt` are observed by the server and cannot be forged by a remote
 * phisher. `declaredName` / `userAgent` / `platform` / `locale` are whatever
 * the requesting device claimed about itself; an attacker will call themselves
 * "Your iPhone". Present the claimed fields as claims.
 */
export interface DeviceLoginDeviceInfo {
  /** UNTRUSTED, device-supplied label. May be null. */
  declaredName: string | null;
  /** UNTRUSTED, device-supplied User-Agent. */
  userAgent: string | null;
  /** UNTRUSTED — derived from the User-Agent. */
  platform: DeviceLoginPlatform;
  /** UNTRUSTED — from Accept-Language. A locale, NOT a location. */
  locale: string | null;
  /** Server-observed source IP of the requesting device. */
  ipAddress: string | null;
  /** Server-observed: the requester shares the approver's /24 (or IPv6 /48).
      A hint, not proof — but a remote attacker can never make it true. Show a
      prominent warning when false. */
  sameNetwork: boolean;
  /** ISO-8601. */
  requestedAt: string;
  /** Always null today — the server does not do GeoIP and will not guess. */
  approxLocation: string | null;
}

/** Result of POST /auth/device-login/lookup. */
export interface DeviceLoginRequestInfo {
  userCode: string;
  /** Seconds left before the request expires. */
  expiresIn: number;
  device: DeviceLoginDeviceInfo;
}

/**
 * Result of POST /auth/device-login/poll. Every variant is an HTTP 200 — these
 * are states of a polling loop, not errors.
 *   pending    keep polling at `interval`.
 *   slow_down  you polled too fast; adopt the (larger) `interval`.
 *   approved   done — tokens included, delivered exactly once.
 *   denied     the user refused. Stop.
 *   expired    unknown/consumed/timed-out code. Stop and start over.
 */
export type DeviceLoginPollResult =
  | { status: 'pending'; interval: number }
  | { status: 'slow_down'; interval: number }
  | { status: 'denied' }
  | { status: 'expired' }
  | ({ status: 'approved'; expiresIn: number } & AuthSession);

/**
 * A guild ban — server-side this is a row in the `bans` table; the
 * matching guildMember row was deleted as part of the ban transaction.
 * Re-bans on top of an existing ban refresh the moderator/reason.
 */
export interface GuildBan {
  guildId: string;
  user: PublicUser;
  /** User id of the moderator who issued the ban. Null only for legacy
      rows from before audit attribution; new bans always carry this. */
  moderatorId: string | null;
  /** Optional human-readable reason. UI surfaces it in the bans list. */
  reason: string | null;
  /** ISO timestamp the ban was created. Re-banning resets this. */
  createdAt: string;
}

/**
 * Per-guild automoderation rule. Configured by admins (MANAGE_GUILD)
 * via the guild settings UI; the message-send path checks each
 * enabled rule against incoming content and blocks the message, blocks it
 * and times the sender out, or only logs it (`action` below).
 *
 *   - word_blocklist: messages containing any listed phrase
 *     (case-insensitive, word-boundary matched).
 *   - link_filter: links to a listed domain, or Zekktris invites.
 *   - repeat_message: the same user sending N identical messages
 *     within windowSeconds.
 *   - mention_spam: a single message with too many user/role mentions.
 *   - regex_pattern: not available yet.
 */
export interface AutomodRule {
  id: string;
  guildId: string;
  name: string;
  ruleType:
    | 'word_blocklist'
    | 'regex_pattern'
    | 'link_filter'
    | 'repeat_message'
    | 'mention_spam';
  enabled: boolean;
  /** Strings to match against message content. Interpretation
      depends on ruleType:
       - word_blocklist: word-boundary, case-insensitive substring
       - regex_pattern:  not available yet: the server refuses it
       - link_filter:    domain blocklist; the special token
                         'zk:invite' blocks Zekktris invite links
      Cap of 100 patterns per rule, 200 chars per pattern. */
  patterns: string[];
  /** repeat_message: identical-send count threshold.
      mention_spam: mentions-per-message threshold. Null otherwise. */
  threshold: number | null;
  /** repeat_message: rolling window in seconds. Null for other rule
      types. */
  windowSeconds: number | null;
  /** What happens when the rule fires.
       - block:             reject the message
       - block_and_timeout: reject + apply a timeout
       - log_only:          write audit entry but let the message
                            through (observation mode) */
  action: 'block' | 'block_and_timeout' | 'log_only';
  /** Duration of the auto-applied timeout. Null when action is
      plain `block` or `log_only`. Server caps at 28 days to match
      manual moderator-issued timeouts. */
  timeoutSeconds: number | null;
  /** Role IDs whose holders bypass this rule entirely. Any overlap
      with the sender's role set is sufficient. */
  exemptRoleIds: string[];
  /** Channel IDs where this rule does NOT apply. Empty array means
      it applies in every channel. */
  exemptChannelIds: string[];
  createdAt: string;
  updatedAt: string;
}

/**
 * A custom guild emoji — uploaded as a PNG/GIF/WebP file, referenced
 * from messages and reactions as `:name:` tokens. Visibility scoped
 * to members of the owning guild; non-members never see them.
 */
export interface GuildEmoji {
  id: string;
  guildId: string;
  /** :name: token. Lowercase letters, digits, underscores; 2–32 chars. */
  name: string;
  /** Public CDN path. Members of the guild can fetch via this URL. */
  url: string;
  /** True for animated GIFs. UI may opt to pause them based on user prefs. */
  animated: boolean;
  /** Uploader id. Null only if that user got hard-deleted. */
  uploadedBy: string | null;
  /** ISO timestamp the emoji was uploaded. */
  createdAt: string;
}

// ── Gateway frame types (shared with server via @zekktris/shared) ───────────
//
// Re-exported for the client's convenience so consumers don't need to know
// about @zekktris/shared.
export type {
  GatewayFrame,
  GatewayEventName,
  PresenceActivity,
  ReadyFeatures,
} from '@zekktris/shared/events';
export type { PetMood, PetStage, PetStatus, PetTaskKey } from '@zekktris/shared/pets';
export { GatewayOp, GatewayEvent } from '@zekktris/shared/events';
// The Zekk Pet rules and strings, so the web client shows exactly the
// server's numbers and words without depending on @zekktris/shared itself.
export {
  PET_ALL_TASKS_MASK,
  PET_CHATTY_GOAL,
  PET_DEFAULT_NAME,
  PET_INVITE_TTL_DAYS,
  PET_MIN_STREAK,
  PET_MOODS,
  PET_NAME_MAX_LENGTH,
  PET_STAGES,
  PET_TASKS,
  normalizePetName,
  petLevelFloor,
  petLevelForPoints,
  petPointsForNextLevel,
  petStageForLevel,
  petStageLabel,
} from '@zekktris/shared/pets';

// ── Webhooks ─────────────────────────────────────────────────────────────

export interface Webhook {
  id: string;
  channelId: string;
  guildId: string;
  name: string;
  /** The URL as configured — what the settings form edits. */
  avatarUrl: string | null;
  /** The URL to load the avatar from (third-party hosts go through the
      server's media proxy). */
  avatarDisplayUrl: string | null;
  /**
   * The secret token. The full URL is `${origin}/api/webhooks/${id}/${token}`.
   * Treat as a secret — anyone with the URL can post messages to the
   * channel as this webhook.
   */
  token: string;
  createdBy: string | null;
  createdAt: string;
}

// ── Polls ────────────────────────────────────────────────────────────────

export interface PollOption {
  id: string;
  text: string;
  position: number;
  /** Live vote count. Refreshed on every MESSAGE_UPDATE. */
  voteCount: number;
}

export interface Poll {
  id: string;
  question: string;
  multipleChoice: boolean;
  options: PollOption[];
  /** Distinct voters across all options. */
  totalVoters: number;
  /** Option ids the requesting user voted for. */
  myVotes: string[];
  /** Hard end timestamp. Null = no end (admin closes manually). */
  expiresAt: string | null;
  /** Set when the poll has been closed. Final results after this. */
  closedAt: string | null;
}

// ── Forward source snapshot ──────────────────────────────────────────────

export interface ForwardSource {
  /** The source message id. Stable across the forward's lifetime, even
      if the source is deleted. Used as a "Jump to original" affordance
      when the source is still accessible. */
  messageId: string;
  /** Source channel — null only if the channel was deleted. */
  channel: { id: string; name: string | null; type: string } | null;
  /** Source author — null if hard-deleted. */
  author: PublicUser | null;
  /** Verbatim source content. */
  content: string;
  attachments: Attachment[];
  createdAt: string;
  /** True when the source has been soft-deleted; renderer should grey
      the content out / show "[deleted]". */
  deleted: boolean;
}

// ── Link preview embeds ──────────────────────────────────────────────────

export interface MessageEmbedField {
  name: string;
  value: string;
  inline: boolean;
}

export interface MessageEmbed {
  /** Originally-extracted URL (empty for a rich webhook embed with no url). */
  url: string;
  kind: 'link' | 'image' | 'video' | 'rich';
  title: string | null;
  description: string | null;
  imageUrl: string | null;
  siteName: string | null;
  faviconUrl: string | null;
  // Rich (webhook) embed fields — null for auto-resolved link/image previews.
  color: number | null;
  authorName: string | null;
  authorIconUrl: string | null;
  thumbnailUrl: string | null;
  fields: MessageEmbedField[] | null;
  footerText: string | null;
  footerIconUrl: string | null;
  timestamp: string | null;
}

// ── Stickers ─────────────────────────────────────────────────────────────

export interface Sticker {
  id: string;
  guildId: string;
  name: string;
  /** Optional description / alt-text. ≤100 chars. */
  description: string | null;
  url: string;
  animated: boolean;
  /** Uploader id; null if hard-deleted. */
  uploadedBy: string | null;
  createdAt: string;
}

// ── Scheduled events ──────────────────────────────────────────────────────

/**
 * Scheduled event. Time-bounded happenings members RSVP to.
 *
 * Status lifecycle (driven by the server's sweep + admin manual):
 *   scheduled → active    : at start_at
 *   active    → completed : at end_at (open-ended events never auto-complete)
 *   any       → canceled  : admin manual; terminal
 */
export interface ScheduledEvent {
  id: string;
  guildId: string;
  /** Creator user. Null when the creator was deleted. */
  creator: PublicUser | null;
  name: string;
  description: string | null;
  startAt: string;
  endAt: string | null;
  locationKind: 'voice_channel' | 'external';
  locationChannelId: string | null;
  locationText: string | null;
  status: 'scheduled' | 'active' | 'completed' | 'canceled';
  imageUrl: string | null;
  /** Optional. Server includes on list/detail GETs; omits on
   *  realtime broadcast deltas. */
  rsvpCounts?: { going: number; maybe: number; declined: number };
  /** Optional. Caller's own RSVP, null if they haven't responded.
   *  Server-resolved server-side so the client doesn't need a
   *  separate roundtrip to highlight the active button. */
  myRsvp?: 'going' | 'maybe' | 'declined' | null;
  createdAt: string;
  updatedAt: string;
}

/** One member's RSVP to an event. */
export interface EventRsvp {
  eventId: string;
  user: PublicUser;
  status: 'going' | 'maybe' | 'declined';
  createdAt: string;
  updatedAt: string;
}

// ── Stage participants ───────────────────────────────────────────────────

export interface StageParticipant {
  channelId: string;
  userId: string;
  /** True = speaker (publish-allowed); false = audience (subscribe-only). */
  isSpeaker: boolean;
  /** Audience-only "request to speak" flag. */
  handRaised: boolean;
  joinedAt: string;
}

/** Reaction-role mapping. One per (messageId, emoji); reacting
    with the emoji on the message auto-grants the role. */
export interface ReactionRoleMapping {
  messageId: string;
  emoji: string;
  channelId: string;
  roleId: string;
}

// ── Audit log ─────────────────────────────────────────────────────────────

/**
 * One audit-log entry. Written by the server on every moderator-
 * relevant action (kicks, bans, role changes, timeouts, rule
 * triggers, etc.). Admins with VIEW_AUDIT_LOG can list these via
 * `GET /guilds/:id/audit-log`.
 */
export interface AuditLogEntry {
  id: string;
  guildId: string;
  /** The user who performed the action, or null when the moderator
   *  was deleted (the row survives via ON DELETE SET NULL). */
  actor: PublicUser | null;
  /** Dot.case action name. Stable strings — clients can switch on
   *  these to render specific entry templates. */
  action: string;
  targetType:
    | 'guild'
    | 'channel'
    | 'role'
    | 'member'
    | 'message'
    | 'invite'
    | 'webhook'
    | 'emoji'
    | 'sticker'
    | 'automod_rule'
    | 'scheduled_event';
  targetId: string | null;
  /** Optional structured before/after diff or context. Shape varies
   *  by action — the client switches on `action` to interpret. */
  changes: Record<string, unknown> | null;
  reason: string | null;
  createdAt: string;
}

// ── Automod ───────────────────────────────────────────────────────────────

/**
 * Per-guild moderation rule. Configured by admins (MANAGE_GUILD) and
 * enforced server-side on every message send in the guild. Three
 * rule kinds reserved by the schema:
 *   - word_blocklist : reject if message contains any listed phrase
 *   - repeat_message : reserved — N identical sends in window_seconds
 *   - mention_spam   : reserved — too many mentions in one message
 *
 * v1 enforces word_blocklist. The others store fine but the server
 * treats them as no-ops at check time; future ships will wire the
 * matching algorithms.
 */


// ── Achievements ─────────────────────────────────────────────────────────────

export interface Achievement {
  id: string;
  name: string;
  description: string;
  /** Marker shown in the badge (year number, tier threshold…). */
  marker: string;
  /** Current raw progress value behind the badge. */
  value: number;
  /** Whether the user has unlocked it. Locked entries carry progress
      (own shelf only — other users' shelves are earned-only). */
  earned?: boolean;
  /** Threshold to unlock, when the badge has a fixed goal. */
  goal?: number;
}

export interface AchievementsResponse {
  achievements: Achievement[];
  /** Present on the @me variant: current visibility toggle. */
  public?: boolean;
}

// ── Active sessions (Settings → Security) ───────────────────────────────────

/**
 * One logged-in auth session. Mirrors the server's SessionDTO
 * (apps/api/src/lib/dto.ts → toSession).
 *
 * `userAgent` / `ipAddress` are personal data: render them for the user's own
 * review, but never log them or ship them anywhere else.
 */
export interface SessionInfo {
  id: string;
  userAgent: string | null;
  /** What the app calls itself ("iphone/6.0.18"). Not there from an older
      server, null for an app that doesn't say it. */
  app?: string | null;
  ipAddress: string | null;
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
  /**
   * True if this is the session making the request. Server-stamped — never
   * infer it client-side, and never offer to revoke the session it marks.
   */
  current: boolean;
}

// ── Instance security (Admin → Security) ────────────────────────────────────

export interface SecurityConfig {
  spamEnabled: boolean;
  spamMaxMessages: number;
  spamWindowSeconds: number;
  spamCooldownSeconds: number;
  wordFilterEnabled: boolean;
}

/** A banned/watched word in the instance moderation lists. 'blocked' hard-
    blocks messages + identity fields; 'watch' logs usage without blocking. */
export interface SecurityWord {
  word: string;
  severity: 'blocked' | 'watch';
}

export interface SecurityEvent {
  id: string;
  /** Automated detections ('spam_limited' | 'banned_word') plus staff-action
      audit kinds ('staff_ban', 'staff_gift', …). */
  kind: string;
  /** The TARGET of the event (message author / actioned user). */
  userId: string | null;
  username: string | null;
  displayName: string | null;
  /** WHO performed a staff action (null for automated detections). */
  actorId: string | null;
  actorUsername: string | null;
  actorDisplayName: string | null;
  guildId: string | null;
  channelId: string | null;
  detail: string;
  contentSnapshot: string | null;
  createdAt: string;
}

// ── Instance perks (Admin → Perks; API route still says "monetization") ────

/** MINIMUM perk tier a feature requires; 'none' = free for everyone. */
export type MonetizationTier = 'none' | 'scout' | 'guardian' | 'legend';

/** Per-resolution tier requirements for one video surface (screen share or
    webcam). 720p is always free and therefore not part of the matrix. */
export interface MonetizationMatrix {
  p1080: MonetizationTier;
  k2: MonetizationTier;
  k4: MonetizationTier;
}

/** Screen share adds a frame-rate rung: 60fps at any resolution. */
export interface StreamMatrix extends MonetizationMatrix {
  fps60: MonetizationTier;
}

/** What each perk tier unlocks. Fetched by every client at login
    (GET /instance/monetization); written by admins (PUT /admin/monetization). */
export interface MonetizationConfig {
  /** Screen-share gates. Defaults: 1080p + 60fps Scout, 2K Guardian, 4K Legend;
      everyone streams 720p30. */
  stream: StreamMatrix;
  /** Webcam resolution gates. Defaults: 1080p free, 2K Guardian, 4K Legend. */
  camera: MonetizationMatrix;
  /** Always 'none' — cosmetics are free. Kept for older apps. */
  appearance: 'none';
  /** Per-tier upload caps in MB; null = the server's env default
      (MAX_UPLOAD_SIZE_MB). The env cap stays the hard ceiling either way. */
  uploadCapsMb: {
    free: number | null;
    scout: number | null;
    guardian: number | null;
    legend: number | null;
  };
}

/** PUT /admin/monetization accepts a full config or any subset of it. */
export interface MonetizationConfigPatch {
  stream?: Partial<StreamMatrix>;
  camera?: Partial<MonetizationMatrix>;
  uploadCapsMb?: Partial<MonetizationConfig['uploadCapsMb']>;
}

/** When the upload folder was last measured, and whether it is being measured now. */
export interface StorageMeasurement {
  /** Null: never yet. */
  measuredAt: string | null;
  measuring: boolean;
}

/** `quiet`: longest without activity first. */
export type StorageWeightSort = 'largest' | 'smallest' | 'active' | 'quiet';

/** One server or person in Admin > Storage. */
export interface StorageWeight {
  id: string;
  name: string;
  /** People only. */
  handle: string | null;
  imageUrl: string | null;
  /** Servers only. */
  members: number | null;
  /** People only. */
  isBot?: boolean;
  bytes: number;
  files: number;
  lastActiveAt: string | null;
  /** Messages of the last 30 days. */
  messages30d: number;
  /** Deleted, but files are still on the disk. */
  gone: boolean;
}

export interface StorageWeights extends StorageMeasurement {
  of: 'servers' | 'users';
  sort: StorageWeightSort;
  page: number;
  pageSize: number;
  /** Rows, bytes and files of all that fits the search. */
  total: number;
  bytes: number;
  files: number;
  /** The heaviest row of the section, whatever is searched for. */
  largestBytes: number;
  rows: StorageWeight[];
}
