/**
 * Voice service
 * -------------
 * Per-channel voice presence — who's currently in which voice channel,
 * what their mute/deafen state looks like. Backs the `VOICE_STATE_UPDATE`
 * gateway event and the audio layer's join handshake.
 *
 * Single-row-per-user invariant: a user can only be in ONE voice channel
 * at a time. Joining a different channel atomically deletes any existing
 * row before inserting the new one. The PRIMARY KEY on user_id enforces
 * this at the database level — concurrent joins resolve via INSERT
 * ... ON CONFLICT DO UPDATE.
 *
 * Audio plumbing: this module does NOT speak WebRTC. It owns the database
 * row + dispatches gateway events; a future round adds a LiveKit room per
 * voice channel and mints participant tokens here. For now the `token`
 * field returned from `joinVoice` is null with a note — clients can see
 * the participant count update, but no audio flows.
 */
import { asc, eq, and, or, inArray, isNull, isNotNull, lt, ne, sql } from 'drizzle-orm';
import { db, schema } from '../db';
import { env } from '../env';
import { errors } from '../errors';
import { runBounded } from '../lib/concurrency';
import { accessToken, RoomServiceClient, TrackSource, type ParticipantInfo } from '../lib/livekit';
import { log } from '../log';
import { nextSnowflake } from '../snowflake';
import { ensureMember, hasPermission, computeMemberChannelPermissions, Permissions, rightsWhereTheyAre } from './permissions';
import * as channels from './channels';
import * as dms from './dms';
import { lookAfter, type Seat } from './oldPasses';
import * as supervision from './supervision';

/**
 * Move (or join) the given user into a voice channel. Verifies they're
 * a guild member and have CONNECT permission on the channel — or for
 * DM calls, that they're a recipient of the DM.
 *
 * Returns the new voice_state row, the prior row (if the user was in
 * a different channel), and a LiveKit auth token. The row is upserted
 * so repeated joins of the same channel are idempotent (priorVoiceState
 * is then null because the channel didn't actually change).
 */
export interface JoinResult {
  voiceState: schema.VoiceState;
  /**
   * The user's prior voice state if they were already in a different
   * channel. The route layer uses this to dispatch a "left" event to
   * the previous channel's audience so its viewers don't see the
   * switching user as still in their channel.
   */
  priorVoiceState: schema.VoiceState | null;
  /** If the user MOVED OUT of a 1:1 DM call into this channel, the
   *  system_call message finalizing that prior DM's call (so the route can
   *  dispatch it). Null otherwise. */
  priorCallSystemMessage: schema.Message | null;
  priorCallSystemChannelId: bigint | null;
  token: string | null;
  wsUrl: string | null;
}

/** What a guild's voice channel asks of whoever comes in. Returns their
 *  permissions there. */
export async function assertMayEnter(guildId: bigint, channelId: bigint, userId: bigint): Promise<bigint> {
  await ensureMember(guildId, userId);
  const perms = await computeMemberChannelPermissions(channelId, userId);
  if (!hasPermission(perms, Permissions.VIEW_CHANNEL)) throw errors.notFound('Voice channel');
  if (!hasPermission(perms, Permissions.CONNECT)) throw errors.forbidden('Cannot join this voice channel');
  // Onboarding gate — pending members can't join voice channels
  // either. Same dynamic-import pattern as the timeout check.
  const { getMemberState, getActiveTimeout } = await import('./members');
  const state = await getMemberState(guildId, userId);
  if (state === 'pending') throw errors.pendingAcknowledgment();
  // Timeout enforcement — a timed-out member can't join guild voice.
  // Same enforcement semantic as the message-send and add-reaction
  // routes: timeouts block all forms of participation, not just
  // text. DM voice has no guild scope, so no guild-membership timeout
  // applies to it.
  const until = await getActiveTimeout(guildId, userId);
  if (until !== null) throw errors.timedOut(until);
  return perms;
}

/** What a DM asks of whoever comes into its call. */
export async function assertMayCall(channelId: bigint, userId: bigint): Promise<void> {
  const type = (await channels.getChannel(channelId))?.type;
  // DM voice: verify the caller is a recipient. ensureRecipient throws
  // NOT_FOUND if not, which surfaces the same "channel doesn't exist
  // to you" semantics as a permission failure on guild voice.
  await dms.ensureRecipient(channelId, userId);
  // For 1:1 DMs, enforce the full privacy policy: blocks always
  // deny, friends always allow, server-share allowed only if the
  // recipient has opted in. Mirrors the dms.getOrCreateDM gate so
  // the policy is consistent between "open the DM" and "ring inside
  // the DM." Group DMs (group_dm) are skipped — multi-recipient
  // privacy semantics are ambiguous and we'd be punishing the
  // initiator for the toggle state of any one participant.
  if (type === 'dm') {
    const other = await dms.getOtherRecipient(channelId, userId);
    if (other !== null) {
      const { isBlockedEitherWay, canReachByDmOrCall } = await import('./relationships');
      // ALWAYS-ENFORCED gates (both ring and answer):
      //  1. A block in EITHER direction always denies. This must not be
      //     skipped on the answer path — a block placed DURING the ring
      //     window (after the caller joined, before the callee answers)
      //     would otherwise slip through and connect a blocked pair.
      //  2. Supervision contact policy. dmBlockedBySupervision is symmetric;
      //     a ring does not satisfy a guardian's dmPolicy the way tapping
      //     Answer satisfies reachability consent, so it applies to the
      //     answerer too. Mirrors the text-send + getOrCreateDM gates.
      if (await isBlockedEitherWay(userId, other)) {
        throw errors.notFound('Voice channel');
      }
      if (await supervision.dmBlockedBySupervision(userId, other)) {
        throw errors.notFound('Voice channel');
      }
      // DIRECTIONAL reachability (server-member "allow DMs" toggle) is gated
      // to the INITIATOR only. Re-running canReachByDmOrCall when ANSWERING
      // checks whether the callee can reach the CALLER, which fails whenever
      // the caller hasn't opened up to server members (the default) — that
      // surfaced as "Voice channel not found" on answer. If the other party
      // is already in this DM's voice channel, this user is answering a ring
      // they consented to by tapping Answer, so skip the reachability gate.
      // (Blocks + supervision are already enforced unconditionally above.)
      const [otherPresent] = await db
        .select({ userId: schema.voiceStates.userId })
        .from(schema.voiceStates)
        .where(
          and(
            eq(schema.voiceStates.channelId, channelId),
            ne(schema.voiceStates.userId, userId),
          ),
        )
        .limit(1);
      if (!otherPresent) {
        if (!(await canReachByDmOrCall(userId, other))) {
          throw errors.notFound('Voice channel');
        }
      }
    }
  }
}

export async function joinVoice(userId: bigint, channelId: bigint): Promise<JoinResult> {
  const channel = await channels.getChannel(channelId);
  if (!channel) {
    throw errors.notFound('Voice channel');
  }
  // DM voice (1-on-1 calls) is allowed too — same voice_states table,
  // same LiveKit pipeline, just no guild context and a different
  // permission gate (membership in the DM rather than CONNECT on a
  // guild channel).
  const isDmVoice = channel.type === 'dm' || channel.type === 'group_dm';
  if (!isDmVoice && channel.type !== 'guild_voice') {
    throw errors.notFound('Voice channel');
  }
  // Resolved channel permissions for the GUILD path, hoisted so the LiveKit
  // grant below can gate publishing on SPEAK / STREAM. Stays null for DM
  // voice, which has no guild permission scope.
  let guildPerms: bigint | null = null;

  if (isDmVoice) {
    await assertMayCall(channelId, userId);
  } else {
    if (!channel.guildId) {
      throw errors.internal('Voice channel without guild');
    }
    guildPerms = await assertMayEnter(channel.guildId, channelId, userId);
  }

  // Parental controls: a supervised child can be barred from voice
  // entirely. This gate is user-scoped (not channel-scoped), so it applies
  // to both DM and guild paths, and it MUST run BEFORE any state is written
  // (voice_states upsert + dmActiveCall* stamping). Because joinVoice has no
  // enclosing transaction, every statement autocommits — throwing after the
  // upsert would strand a ghost voice_states row and poison the DM call
  // record. Mirrors joinStage's ordering (resolve + throw before the insert).
  // The publishSources derivation from these same restrictions happens later,
  // once canPublish is known.
  const childRestr = await supervision.getEffectiveRestrictions(userId);
  if (childRestr?.allowVoice === false) {
    throw errors.forbidden('Voice calls are restricted by your parent');
  }

  // Read the prior row (if any) so the route layer can dispatch a
  // leave event to the OLD channel's audience. We can't reuse the
  // upsert RETURNING for this because Postgres only returns the
  // post-update row; we'd lose the pre-update channel id we need
  // for the leave dispatch. One extra PK select.
  const [priorRow] = await db
    .select()
    .from(schema.voiceStates)
    .where(eq(schema.voiceStates.userId, userId))
    .limit(1);
  // Joining the same one again leaves nothing: nothing to tell anyone about.
  const left = priorRow && priorRow.channelId !== channelId ? priorRow : null;

  // Voice participation stats (achievements: first_contact/event_horizon).
  // A fresh join bumps the join counter; a channel SWITCH banks the elapsed
  // seconds of the previous segment instead (it's one continuing session).
  // Best-effort — stats must never fail the join. Only then the badges: this
  // may unlock first_contact / event_horizon. Throttled.
  void recordVoiceJoinStats(userId, priorRow ?? null)
    .catch(() => undefined)
    .then(() => import('./achievements'))
    .then((m) => m.syncAndNotifyAchievementsThrottled(userId))
    .catch(() => {});

  // The session ID is what an SFU webhook will reference when reporting
  // a participant left/joined. Generate it locally so we can correlate
  // events back to this row even before the SFU is wired up.
  const sessionId = `vc-${nextSnowflake().toString(36)}`;

  const [row] = await db
    .insert(schema.voiceStates)
    .values({
      userId,
      channelId,
      guildId: isDmVoice ? null : channel.guildId,
      sessionId,
      selfMute: false,
      selfDeaf: false,
      movedFromChannelId: null,
    })
    .onConflictDoUpdate({
      target: schema.voiceStates.userId,
      set: {
        channelId,
        guildId: isDmVoice ? null : channel.guildId,
        sessionId,
        selfMute: false,
        selfDeaf: false,
        joinedAt: new Date(),
        // The user's own join: their client is in THIS channel now, so a
        // hang-up naming the channel a move took them out of is stale.
        movedFromChannelId: null,
      },
    })
    .returning();
  if (left) lookAfter([left]);

  // ── 1:1 DM call tracking ────────────────────────────────────────────────
  //
  // For 1:1 DM voice, we maintain three columns on the channel row
  // describing the active call. The columns advance through up to
  // three states across a call's lifetime:
  //
  //   1. (null, null, null)            — no call active
  //   2. (startedAt, null, callerId)   — caller has rung; awaiting answer
  //   3. (startedAt, answeredAt, ...)  — both parties in voice; talking
  //   4. (null, null, null)            — last participant left; call ended
  //
  // The leaveVoice path clears these and writes a `system_call`
  // message summarizing the call (duration if answered, "missed"
  // otherwise). See leaveVoice below for the corresponding read side.
  if (channel.type === 'dm') {
    // One atomic statement, with the channel row's OWN columns as the
    // caller-vs-answerer discriminator (every SET expression sees the
    // pre-update values, and the row lock serializes concurrent joins):
    //   - SOLO join (I'm the only voice participant) → fresh call: HARD-reset
    //     startedAt=NOW, initiator=me, answeredAt=NULL. My own voice_state was
    //     already inserted above, so "count(voice_states) <= 1" means nobody
    //     else is here — you can't be mid-call alone in a 1:1 DM, so any call
    //     columns still set are STRANDED from a prior call that failed to
    //     clear. Inheriting them via COALESCE is what produced the "Call ended
    //     · 113h 16m" bug (duration measured against a days-old answeredAt).
    //   - started by someone else, not yet answered → I'm answering: stamp
    //     answeredAt.
    //   - otherwise (rejoin/echo) → no change.
    // The solo test is a subquery INSIDE this single atomic UPDATE (evaluated
    // under the channel row lock), so it can't race the way a separate
    // read-then-clear would: the caller rings alone first (count 1 → reset),
    // the answerer joins after (count 2 → answers). The prior
    // SELECT-then-branch version raced two near-simultaneous joins into a
    // missed/stranded classification, which is exactly what this avoids.
    const soloCall = sql`(SELECT count(*) FROM ${schema.voiceStates} WHERE ${schema.voiceStates.channelId} = ${channelId}) <= 1`;
    await db
      .update(schema.channels)
      .set({
        dmActiveCallStartedAt: sql`CASE WHEN ${soloCall} THEN NOW() ELSE COALESCE(${schema.channels.dmActiveCallStartedAt}, NOW()) END`,
        dmActiveCallInitiatorId: sql`CASE WHEN ${soloCall} THEN ${userId} ELSE COALESCE(${schema.channels.dmActiveCallInitiatorId}, ${userId}) END`,
        dmActiveCallAnsweredAt: sql`CASE
          WHEN ${soloCall} THEN NULL
          WHEN ${schema.channels.dmActiveCallStartedAt} IS NOT NULL
           AND ${schema.channels.dmActiveCallInitiatorId} IS DISTINCT FROM ${userId}
           AND ${schema.channels.dmActiveCallAnsweredAt} IS NULL
          THEN NOW()
          ELSE ${schema.channels.dmActiveCallAnsweredAt}
        END`,
      })
      .where(eq(schema.channels.id, channelId));
  }

  // childRestr was looked up, and allowVoice enforced, above: before anything
  // was written.
  const quiet = !isDmVoice && (await quietOnes([channelId])).has(channelId);
  const sources = await maySend(userId, allowedToSend(guildPerms, quiet), childRestr);

  // If the user MOVED OUT of a 1:1 DM call into this channel, finalize the
  // prior DM's call record. The upsert above already moved their
  // voice_states row off the prior channel, so endDmCallBookkeeping sees the
  // correct remaining-participant count. Without this, navigating away from a
  // ringing/active DM call stranded its dmActiveCall* columns.
  let priorCall: {
    systemCallMessage: schema.Message | null;
    systemCallChannelId: bigint | null;
  } = { systemCallMessage: null, systemCallChannelId: null };
  if (left?.guildId === null) priorCall = await endDmCallBookkeeping(left.channelId, userId);

  return {
    voiceState: row!,
    priorVoiceState: left,
    priorCallSystemMessage: priorCall.systemCallMessage,
    priorCallSystemChannelId: priorCall.systemCallChannelId,
    ...(await mintLivekitToken(
      userId,
      channelId,
      isDmVoice ? null : channel.guildId,
      sources,
    )),
  };
}

// ── Who may speak ───────────────────────────────────────────────────────────

export const EVERY_SOURCE = Object.values(TrackSource);

/** What someone may send who has these rights in a server's voice channel
 *  (null: in a DM). In a `quiet` channel nobody may. */
export function allowedToSend(perms: bigint | null, quiet: boolean): TrackSource[] {
  if (quiet || (perms !== null && !hasPermission(perms, Permissions.SPEAK))) return [];
  // STREAM is for the camera as well as for the screen.
  return perms === null || hasPermission(perms, Permissions.STREAM) ? EVERY_SOURCE : [TrackSource.MICROPHONE];
}

/** Which of these channels nobody speaks in: it was switched off there, or
 *  people are put there while they are away. One can be in them all the same. */
export async function quietOnes(channelIds: bigint[]): Promise<Set<bigint>> {
  const { channels: ch, guilds } = schema;
  const rows = await db
    .select({ id: ch.id })
    .from(ch)
    .innerJoin(guilds, eq(guilds.id, ch.guildId))
    .where(and(inArray(ch.id, channelIds), or(ch.voiceDisabled, eq(guilds.afkChannelId, ch.id))));
  return new Set(rows.map((row) => row.id));
}

/** Of these, what is left to them by whoever runs this (someone muted may still
 *  listen) and by their guardian. */
export async function maySend(
  userId: bigint,
  sources: TrackSource[],
  child: Awaited<ReturnType<typeof supervision.getEffectiveRestrictions>>,
): Promise<TrackSource[]> {
  const { getInstanceMute } = await import('./instanceMutes');
  if (sources.length === 0 || (await getInstanceMute(userId))) return [];
  return sources.filter((source) =>
    source === TrackSource.CAMERA ? child?.allowVideo !== false : source === TrackSource.MICROPHONE || child?.allowStream !== false,
  );
}

export const asPermission = (sources: TrackSource[]): { canPublish: boolean; canPublishSources?: TrackSource[] } =>
  sources.length > 0 && sources.length < EVERY_SOURCE.length
    ? { canPublish: true, canPublishSources: sources }
    : { canPublish: sources.length > 0 };

/** What LiveKit lets somebody send who is in a room. */
export const sendsNow = ({ permission }: ParticipantInfo): TrackSource[] => {
  if (!permission?.canPublish) return [];
  return permission.canPublishSources.length > 0 ? (permission.canPublishSources as TrackSource[]) : EVERY_SOURCE;
};

/** The servers whose calls are being looked at, and whether something has
 *  changed there meanwhile. */
const lookingAt = new Map<bigint, boolean>();

/**
 * LiveKit goes by the pass that someone came in with. Whoever has lost the
 * right to speak since, or got it back, has to be told to it. Nobody waits for
 * this, and one look at a server follows the other, so that the last one goes
 * by what is so in the end.
 */
export function speakByRights(guildId: bigint): void {
  const svc = sfuAdmin();
  if (!svc) return;
  const isLooking = lookingAt.has(guildId);
  lookingAt.set(guildId, true);
  if (!isLooking) void keepLooking(svc, guildId);
}

async function keepLooking(svc: RoomServiceClient, guildId: bigint): Promise<void> {
  while (lookingAt.get(guildId)) {
    lookingAt.set(guildId, false);
    await tellWhoMaySpeak(svc, guildId).catch(notTold(guildId));
  }
  lookingAt.delete(guildId);
}

const notTold = (guildId: bigint) => (err: unknown) =>
  log.warn('telling LiveKit who may speak failed', { guildId: guildId.toString(), err: (err as Error).message });

async function tellWhoMaySpeak(svc: RoomServiceClient, guildId: bigint): Promise<void> {
  const { userId, channelId } = schema.voiceStates;
  const seats = await db.select({ userId, channelId }).from(schema.voiceStates).where(eq(schema.voiceStates.guildId, guildId));
  if (seats.length === 0) return;
  const channelIds = [...new Set(seats.map((seat) => seat.channelId))];
  const [rights, quiet] = await Promise.all([rightsWhereTheyAre(guildId, seats), quietOnes(channelIds)]);
  const seatOf = new Map(rights.map((seat) => [`${seat.channelId}:${seat.userId}`, seat]));
  const told: Array<() => Promise<void>> = [];
  await runBounded(
    channelIds.map((id) => async () => {
      const room = roomNameForRow({ guildId, channelId: id });
      const inThere = await svc.listParticipants(room).catch(notTold(guildId));
      for (const person of inThere ?? []) {
        const { identity } = person;
        const seat = seatOf.get(`${id}:${identity}`);
        if (!seat) continue;
        seatOf.delete(`${id}:${identity}`);
        const now = sendsNow(person);
        const isSo = (sources: TrackSource[]) => now.length === sources.length && sources.every((source) => now.includes(source));
        const allowed = allowedToSend(seat.perms, quiet.has(id));
        if (isSo(allowed)) continue;
        const tell = async () => {
          const sources = await maySend(seat.userId, allowed, await supervision.getEffectiveRestrictions(seat.userId));
          if (isSo(sources)) return;
          if (now.some((source) => !sources.includes(source))) lookAfter([{ ...seat, guildId }]);
          await svc.updateParticipant(room, identity, { canSubscribe: true, canPublishData: false, ...asPermission(sources) });
        };
        told.push(() => tell().catch(notTold(guildId)));
      }
    }),
    8,
  );
  await runBounded(told, 8);
  // Perhaps they are just coming in, with a pass from before.
  const onTheWay = [...seatOf.values()].filter((seat) => allowedToSend(seat.perms, quiet.has(seat.channelId)).length < EVERY_SOURCE.length);
  lookAfter(onTheWay.map((seat) => ({ ...seat, guildId })));
}

/**
 * Resolve the browser-facing LiveKit WebSocket URL.
 *
 * Resolution order:
 *  1. `LIVEKIT_WS_URL` if explicitly set — used for LiveKit Cloud or any
 *     deployment that points voice at an external SFU.
 *  2. Otherwise, when the bundled self-hosted LiveKit is in play (keys are
 *     configured but no explicit URL), derive a SAME-ORIGIN URL from
 *     `PUBLIC_URL`: `wss://<host>/livekit` (or `ws://…` on plain HTTP).
 *     Caddy reverse-proxies `/livekit` to the LiveKit container (see
 *     ops/Caddyfile), so signaling rides the app's own host + TLS cert —
 *     no extra public port, no separate certificate, no mixed-content
 *     errors on an https deployment.
 *
 * Media (RTP/UDP) still flows directly between the browser and the SFU's
 * UDP port; only the WebSocket signaling is proxied here.
 *
 * Returns null when nothing usable can be derived (no explicit URL and no
 * PUBLIC_URL to build from), which keeps voice in presence-only mode.
 */
export function browserLivekitWsUrl(): string | null {
  if (env.LIVEKIT_WS_URL) return env.LIVEKIT_WS_URL;
  if (!env.PUBLIC_URL) return null;
  try {
    const u = new URL(env.PUBLIC_URL);
    const wsScheme = u.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${wsScheme}//${u.host}/livekit`;
  } catch {
    return null;
  }
}

/**
 * Mint a LiveKit access token for the user to join the room representing
 * this voice channel. Room name is derived from the channel id so the
 * mapping is unambiguous. Returns { token: null, wsUrl: null } if any
 * LiveKit env var is unset — the api keeps working as a presence-only
 * voice layer in that case so text chat doesn't depend on voice config.
 *
 * `sources` is what they may send: all of it, none (the audience of a stage,
 * who hear the speakers all the same), or some.
 */
export async function mintLivekitToken(
  userId: bigint,
  channelId: bigint,
  guildId: bigint | null,
  sources: TrackSource[] = EVERY_SOURCE,
): Promise<{ token: string | null; wsUrl: string | null }> {
  const apiKey = env.LIVEKIT_API_KEY;
  const apiSecret = env.LIVEKIT_API_SECRET;
  const wsUrl = browserLivekitWsUrl();
  if (!apiKey || !apiSecret || !wsUrl) {
    return { token: null, wsUrl: null };
  }

  // Room name. Guild voice uses g{guildId}-c{channelId} so log greps
  // can scope by guild quickly. DM calls have no guild context and
  // use dm-c{channelId}. Channel ids are globally unique snowflakes
  // so collisions across the two namespaces are impossible; the
  // prefix is purely cosmetic for ops.
  const roomName =
    guildId === null
      ? `dm-c${channelId.toString()}`
      : `g${guildId.toString()}-c${channelId.toString()}`;

  const token = accessToken(apiKey, apiSecret, {
    identity: userId.toString(),
    // TTL bounds the join handshake, not the connected session — LiveKit
    // only validates at join time, and refreshes tokens for connected
    // participants over the signaling channel, so a short TTL never
    // interrupts a live call. Keeping it short matters for security:
    // every forced-removal path (kick/ban/eviction) only DISCONNECTS the
    // participant at the SFU — it can't revoke an already-minted token —
    // so for that long a kicked user's client could rejoin the room
    // directly, and has to be kept out (oldPasses.ts). 5 minutes still
    // leaves generous slack for slow mic-permission prompts before connect.
    ttlSeconds: PASS_SECONDS,
    video: {
      roomJoin: true,
      room: roomName,
      canSubscribe: true,
      // No data-channel use yet; round 3 may enable for speaking-state pings.
      canPublishData: false,
      ...asPermission(sources),
    },
  });

  return { token, wsUrl };
}

/**
 * Derive the LiveKit room name from a voice_states row. Mirrors the
 * shape mintLivekitToken uses so eviction targets the right room
 * regardless of whether the row represents guild voice or DM voice.
 *
 * Exported because the live voice monitor (livekitLive.ts) reconciles
 * voice_states rows against LiveKit's room list, and that diff is only
 * meaningful if both sides derive the name from the same function — a
 * second copy over there would silently render every user simultaneously
 * ghost and orphan the moment either drifted.
 */
export function roomNameForRow(row: { guildId: bigint | null; channelId: bigint }): string {
  return row.guildId === null
    ? `dm-c${row.channelId.toString()}`
    : `g${row.guildId.toString()}-c${row.channelId.toString()}`;
}

/**
 * Remove a user from voice. Idempotent — leaving when not in a channel is
 * a no-op.
 *
 * For 1:1 DM voice, also handles call-record bookkeeping: if this user
 * was the LAST participant in the channel's call, this function writes
 * a `system_call` message summarizing the call (duration if answered;
 * "missed call" otherwise) and clears the three DM-call columns on
 * the channel. The created message is returned so the caller can
 * dispatch MESSAGE_CREATE; the prior voice state is returned so the
 * caller can dispatch VOICE_STATE_UPDATE for the leave.
 */
export interface LeaveVoiceResult {
  /** Prior voice_state row (if any). Caller uses for VOICE_STATE_UPDATE. */
  priorState: schema.VoiceState | null;
  /**
   * When the last participant left a 1:1 DM call, the system_call
   * message that was written to summarize the call. Null in every
   * other case (guild voice, group DM voice, intermediate departures
   * from a 1:1 DM call where the other party stays connected).
   */
  systemCallMessage: schema.Message | null;
  /**
   * Channel id for the system_call message (i.e. the DM channel).
   * Pulled out so the dispatcher doesn't have to re-fetch the
   * channel to know the audience. Null when systemCallMessage is null.
   */
  systemCallChannelId: bigint | null;
}

/**
 * LiveKit's admin interface; null where voice isn't set up. Its answers are
 * waited for: a decline, move or AFK sweep awaits dropFromSfu before it echoes
 * or responds, a stage promote/demote its updateParticipant, and the gateway's
 * disconnect cleanup isStillOnSfu. So a
 * stalled LiveKit gets three seconds (livekitLive.ts's PER_CALL_TIMEOUT_S); a
 * healthy one answers in milliseconds.
 */
export function sfuAdmin(): RoomServiceClient | null {
  const { LIVEKIT_API_KEY: key, LIVEKIT_API_SECRET: secret } = env;
  const url = env.LIVEKIT_HTTP_URL ?? env.LIVEKIT_WS_URL;
  return key && secret && url ? new RoomServiceClient(url, key, secret, { timeoutMs: 3000 }) : null;
}

/** How long a pass lets someone into a room. Whoever is in stays in. */
const PASS_SECONDS = 5 * 60;

/**
 * Drop people from their LiveKit rooms, several at a time. Without it they
 * would go on talking and listening for as long as they like. For FORCED
 * removals (decline, kick, ban, delete); who leaves by themselves disconnects
 * by themselves. A failure is only logged: usually they aren't in the room any
 * more, and the row that is gone and the event tell their app anyway.
 */
export async function dropFromSfu(rows: Seat[], opts: { roomGoes?: boolean } = {}): Promise<void> {
  const svc = sfuAdmin();
  if (!svc) return;
  if (!opts.roomGoes) lookAfter(rows);
  await runBounded(
    rows.map((row) => async () => {
      try {
        await svc.removeParticipant(roomNameForRow(row), row.userId.toString());
      } catch (err) {
        log.warn('livekit removeParticipant failed (best-effort)', {
          userId: row.userId.toString(),
          channelId: row.channelId.toString(),
          err: (err as Error).message,
        });
      }
    }),
    8,
  );
}

/**
 * Is this user still connected to the SFU for their current voice row?
 *
 * The gateway's disconnect cleanup needs this before it evicts. A dropped
 * gateway socket is a SIGNALLING outage, not proof the user left the call —
 * LiveKit media is a separate connection and routinely outlives it. Evicting
 * on the socket alone deleted the voice_states row while the participant stayed
 * in the room: the ORPHAN state livekitLive.ts exists to detect. Audio kept
 * flowing, and every mute/deafen/leave from that client 409'd "not in voice".
 *
 *   true  — LiveKit reports them in the room: the call is alive, don't evict.
 *   false — no voice row, or LiveKit positively says they're not there.
 *   null  — can't tell (LiveKit unconfigured or unreachable). The caller keeps
 *           its old behaviour; guessing "present" would strand real ghosts.
 */
export async function isStillOnSfu(userId: bigint): Promise<boolean | null> {
  const [calls, seats] = await Promise.all([
    db
      .select({ guildId: schema.voiceStates.guildId, channelId: schema.voiceStates.channelId })
      .from(schema.voiceStates)
      .where(eq(schema.voiceStates.userId, userId)),
    // A seat on a stage has no voice row, and a room of its own.
    db
      .select({ guildId: schema.channels.guildId, channelId: schema.channels.id })
      .from(schema.stageParticipants)
      .innerJoin(schema.channels, eq(schema.channels.id, schema.stageParticipants.channelId))
      .where(eq(schema.stageParticipants.userId, userId)),
  ]);
  const rooms = [...calls, ...seats].map(roomNameForRow);
  if (rooms.length === 0) return false;
  const svc = sfuAdmin();
  if (!svc) return null;
  let sure = true;
  for (const room of rooms) {
    try {
      await svc.getParticipant(room, userId.toString());
      return true;
    } catch (err) {
      // LiveKit's own not_found: the room or the participant is gone — a
      // positive answer, and the one that means eviction is correct. Anything
      // else (timeout, refused, 5xx, a 404 from some other server at that
      // address) is "don't know", which must not be read as "absent" either.
      if ((err as { code?: string }).code === 'not_found') continue;
      sure = false;
      log.warn?.('livekit presence check failed', {
        userId: userId.toString(),
        err: (err as Error).message,
      });
    }
  }
  return sure ? false : null;
}

/**
 * Bank the elapsed seconds of a finished voice segment into the per-user
 * stats row (achievements: event_horizon). Upsert so the first segment
 * creates the row. Callers fire-and-forget — stats never block voice flow.
 */
async function bankVoiceSeconds(userId: bigint, joinedAt: Date | null): Promise<void> {
  if (!joinedAt) return;
  const secs = Math.floor((Date.now() - joinedAt.getTime()) / 1000);
  // Longer than a day in one go: left over from a restart, not time spent.
  if (secs <= 0 || secs > 24 * 60 * 60) return;
  await db
    .insert(schema.userVoiceStats)
    .values({ userId, joins: 0, totalSeconds: secs })
    .onConflictDoUpdate({
      target: schema.userVoiceStats.userId,
      set: {
        totalSeconds: sql`${schema.userVoiceStats.totalSeconds} + ${secs}`,
        updatedAt: new Date(),
      },
    });
}

/** Join-time stats: fresh join → +1 join; channel switch → bank the previous
 *  segment (one continuing session, not a new join). */
async function recordVoiceJoinStats(
  userId: bigint,
  prior: { joinedAt: Date } | null,
): Promise<void> {
  if (prior) {
    await bankVoiceSeconds(userId, prior.joinedAt);
    return;
  }
  await db
    .insert(schema.userVoiceStats)
    .values({ userId, joins: 1, totalSeconds: 0 })
    .onConflictDoUpdate({
      target: schema.userVoiceStats.userId,
      set: { joins: sql`${schema.userVoiceStats.joins} + 1`, updatedAt: new Date() },
    });
}

export async function leaveVoice(
  userId: bigint,
  opts?: { evictFromSfu?: boolean; expectedChannelId?: bigint; matchMovedFrom?: boolean },
): Promise<LeaveVoiceResult> {
  // When `expectedChannelId` is given, only remove the user if they're still in
  // THAT channel — so a forced leave (decline/kick) can't evict them from a
  // different channel they raced into between the caller's check and this call.
  // `matchMovedFrom` (the user's own hang-up only) also matches the channel a
  // moderator move / AFK sweep took them out of: a client that didn't follow
  // the move still names that one, and must still end the call.
  const expected = opts?.expectedChannelId;
  const [priorState] = await db
    .delete(schema.voiceStates)
    .where(
      expected === undefined
        ? eq(schema.voiceStates.userId, userId)
        : and(
            eq(schema.voiceStates.userId, userId),
            opts?.matchMovedFrom
              ? or(
                  eq(schema.voiceStates.channelId, expected),
                  eq(schema.voiceStates.movedFromChannelId, expected),
                )
              : eq(schema.voiceStates.channelId, expected),
          ),
    )
    .returning();
  if (!priorState) {
    return { priorState: null, systemCallMessage: null, systemCallChannelId: null };
  }
  // Bank the session's seconds for the voice achievements. Best-effort. Only
  // then the badges: they may cross the event_horizon threshold. Throttled.
  void bankVoiceSeconds(userId, priorState.joinedAt)
    .catch(() => undefined)
    .then(() => import('./achievements'))
    .then((m) => m.syncAndNotifyAchievementsThrottled(userId))
    .catch(() => {});
  lookAfter([priorState]);
  // Forced removal (decline/kick): the target isn't the one initiating, so
  // their client won't disconnect itself — kick them off the SFU or they
  // keep streaming/ringing until the token expires.
  if (opts?.evictFromSfu) await dropFromSfu([priorState]);

  // Non-DM voice short-circuits — call-record bookkeeping is 1:1 only.
  if (priorState.guildId !== null) {
    return { priorState, systemCallMessage: null, systemCallChannelId: null };
  }

  // The row delete above has already committed: the user HAS left, so every
  // caller must still get priorState and send the VOICE_STATE_UPDATE echo. A
  // throw from the call-record write used to escape from here, turning a
  // completed hang-up into a 500 before the route echoed it. The call UI then
  // stayed up ("Failed to leave"), and every retry was a silent no-op because
  // the row was already gone. Losing the call record is the lesser failure,
  // and endDmCallBookkeeping already accepts it: it clears the call columns
  // before it writes the message.
  try {
    const bookkeeping = await endDmCallBookkeeping(priorState.channelId, userId);
    return { priorState, ...bookkeeping };
  } catch (err) {
    log.error('voice leave: DM call-record bookkeeping failed; the leave still stands', {
      err,
      userId: userId.toString(),
      channelId: priorState.channelId.toString(),
    });
    return { priorState, systemCallMessage: null, systemCallChannelId: null };
  }
}

/**
 * Resolve the 1:1 DM call record after a user left `channelId` (the leaver's
 * voice_states row must ALREADY be removed/moved before calling).
 *   - not a 1:1 DM, or no call was tracked → no record (and clear stray
 *     half-stamped columns so the NEXT call isn't misclassified).
 *   - someone still present → the call continues; no record yet.
 *   - last participant gone → clear the call columns and write the
 *     system_call (missed / duration) message.
 *
 * Shared by leaveVoice (normal/forced hang-up) and joinVoice (when a user
 * MOVES OUT of a ringing/active DM into another channel — without running
 * this for the prior channel, its dmActiveCall* columns stranded: the missed
 * call was never logged and the next call there was auto-classified
 * 'answered' off the stale timestamps).
 */
async function endDmCallBookkeeping(
  channelId: bigint,
  leaverId: bigint,
): Promise<{ systemCallMessage: schema.Message | null; systemCallChannelId: bigint | null }> {
  const none = { systemCallMessage: null, systemCallChannelId: null };
  const [channelRow] = await db
    .select({
      id: schema.channels.id,
      type: schema.channels.type,
      startedAt: schema.channels.dmActiveCallStartedAt,
      answeredAt: schema.channels.dmActiveCallAnsweredAt,
      initiatorId: schema.channels.dmActiveCallInitiatorId,
    })
    .from(schema.channels)
    .where(eq(schema.channels.id, channelId))
    .limit(1);
  // Only 1:1 DMs carry call columns; group DMs / guild channels never do.
  if (!channelRow || channelRow.type !== 'dm') return none;
  if (channelRow.startedAt === null) {
    // No call tracked. Clear any stray answeredAt/initiator (a half-stamped
    // row would make the next call classify 'answered' off a stale timestamp).
    if (channelRow.answeredAt !== null || channelRow.initiatorId !== null) {
      await db
        .update(schema.channels)
        .set({ dmActiveCallAnsweredAt: null, dmActiveCallInitiatorId: null })
        .where(
          and(
            eq(schema.channels.id, channelId),
            isNull(schema.channels.dmActiveCallStartedAt),
          ),
        );
    }
    return none;
  }

  // Anyone still present → the call continues for them; no record yet.
  const remaining = await db
    .select({ userId: schema.voiceStates.userId })
    .from(schema.voiceStates)
    .where(eq(schema.voiceStates.channelId, channelId))
    .limit(1);
  if (remaining.length > 0) return none;

  // Last leaver → call ended. Compute duration / missed.
  const missed = channelRow.answeredAt === null;
  // Two guards against an absurd duration (the "Call ended · 113h 16m" bug):
  //   1. Floor answeredAt to startedAt — a stale answeredAt stranded from an
  //      EARLIER call can predate this call's start; never measure from before
  //      the call began.
  //   2. Clamp to a 12h ceiling — if BOTH columns stranded (so even startedAt
  //      is old), the raw span is days; cap it so a leftover row can never
  //      render a multi-day duration. New strands are prevented by the
  //      date_trunc'd guarded clear below (commit a288bcb); this is a backstop
  //      for any row stranded before that fix shipped.
  const MAX_CALL_MS = 12 * 60 * 60 * 1000;
  const answeredMs = channelRow.answeredAt
    ? Math.max(channelRow.answeredAt.getTime(), channelRow.startedAt.getTime())
    : 0;
  const durationMs = channelRow.answeredAt
    ? Math.min(MAX_CALL_MS, Math.max(0, Date.now() - answeredMs))
    : 0;
  const initiatorId = channelRow.initiatorId ?? leaverId;

  // Clear columns BEFORE writing so a retry can't double-write (a lost
  // message is better than duplicate records). The guard is keyed on the
  // SPECIFIC call we're ending (`dmActiveCallStartedAt === channelRow.startedAt`),
  // not just IS NOT NULL, which makes it the gate on TWO fronts:
  //   - Two leavers of the SAME call both observe remaining=0; exactly one wins
  //     this conditional UPDATE (matches the timestamp), the loser matches 0
  //     rows and skips the system_call write — no duplicate record.
  //   - A NEW call that started in this DM between our remaining-check and now
  //     carries a DIFFERENT startedAt, so this UPDATE matches 0 rows and can't
  //     clobber the new call's freshly-stamped columns.
  //
  // NOTE the millisecond truncation: the column is stamped with NOW()
  // (microsecond precision) but round-trips through the JS driver as a
  // ms-precision Date, so a plain eq() matched 0 rows almost always —
  // silently skipping BOTH the clear and the system_call write (no
  // missed-call/duration records; stranded columns misclassified the next
  // call as answered). Same-ms aliasing of two DIFFERENT calls can't
  // happen: a new call only starts after this one's columns are cleared.
  const cleared = await db
    .update(schema.channels)
    .set({
      dmActiveCallStartedAt: null,
      dmActiveCallAnsweredAt: null,
      dmActiveCallInitiatorId: null,
    })
    .where(
      and(
        eq(schema.channels.id, channelId),
        sql`date_trunc('milliseconds', ${schema.channels.dmActiveCallStartedAt}) = date_trunc('milliseconds', ${channelRow.startedAt.toISOString()}::timestamptz)`,
      ),
    )
    .returning({ id: schema.channels.id });
  if (cleared.length === 0) return none;
  // Nobody ended it for a day: left over from a restart. Nothing to say now.
  if (Date.now() - channelRow.startedAt.getTime() > 2 * MAX_CALL_MS) return none;

  const { createSystemMessage } = await import('./messages');
  const systemCallMessage = await createSystemMessage({
    channelId,
    guildId: null,
    authorId: initiatorId,
    content: '', // client renders from metadata
    type: 'system_call',
    mentionedUserIds: [],
    metadata: { kind: 'call', missed, durationMs, initiatorId: initiatorId.toString() },
  });

  return { systemCallMessage, systemCallChannelId: channelId };
}

/**
 * Map of userId → voice channelId for everyone currently in voice in a guild,
 * in ONE query, so a permission change costs a single voice_states read and
 * not one per member.
 */
export async function listGuildVoiceChannels(guildId: bigint): Promise<Map<bigint, bigint>> {
  const rows = await db
    .select({ userId: schema.voiceStates.userId, channelId: schema.voiceStates.channelId })
    .from(schema.voiceStates)
    .where(eq(schema.voiceStates.guildId, guildId));
  const map = new Map<bigint, bigint>();
  for (const r of rows) map.set(r.userId, r.channelId);
  return map;
}

/**
 * Forcibly evict a user from voice IF AND ONLY IF they're currently
 * in a voice channel within the given guild. Returns the prior voice
 * state for the caller to broadcast VOICE_STATE_UPDATE, or null if
 * the user wasn't in voice in this guild.
 *
 * This is the right helper to call from kick/ban paths: a plain
 * leaveVoice() would also kick the user from voice in other guilds
 * they're still members of, which would be incorrect. Scoping to
 * (userId, guildId) keeps the eviction surgical.
 *
 * In addition to the DB delete, we call LiveKit's
 * RoomServiceClient.removeParticipant to drop the user at the SFU
 * level. Without this step the user's audio stream would keep
 * flowing even though they no longer have permission to be there.
 * We treat the LiveKit
 * call as best-effort — if the SFU is unreachable the DB-side
 * eviction still lands and the user's client sees the kick via
 * the voice-state broadcast.
 */
export async function evictFromVoiceInGuild(
  userId: bigint,
  guildId: bigint,
  /** Only if this is still the channel they are in. */
  channelId?: bigint,
): Promise<schema.VoiceState | null> {
  if (channelId === undefined) await (await import('./stage')).takeOffStages({ userId, guildId });
  const [row] = await db
    .delete(schema.voiceStates)
    .where(
      and(
        eq(schema.voiceStates.userId, userId),
        eq(schema.voiceStates.guildId, guildId),
        channelId === undefined ? undefined : eq(schema.voiceStates.channelId, channelId),
      ),
    )
    .returning();
  if (!row) return null;

  // Not waited for: until the caller has told everyone, whoever was kicked
  // goes on getting the server's messages.
  void dropFromSfu([row]);
  return row;
}

/**
 * Forcibly evict a user from voice in any channel they're currently
 * in. The unscoped variant of evictFromVoiceInGuild — used by
 * admin-instance-ban (where the user loses access to every guild
 * simultaneously) and by anything else that wants to terminate the
 * user's voice presence wholesale.
 *
 * Like the scoped variant, this also calls LiveKit's
 * RoomServiceClient.removeParticipant on a best-effort basis so the
 * banned user's audio stream stops flowing immediately.
 */
export async function evictFromAllVoice(
  userId: bigint,
): Promise<schema.VoiceState | null> {
  const [row] = await db
    .delete(schema.voiceStates)
    .where(eq(schema.voiceStates.userId, userId))
    .returning();
  if (!row) return null;
  await dropFromSfu([row]);
  return row;
}

/**
 * Take someone who may not speak any more, or is about to be gone, out of
 * voice, and their bots along with them: those speak for whoever runs them.
 * Everyone who can see the channels is told.
 */
export async function silencePersonAndBots(userId: bigint): Promise<void> {
  const dispatch = await import('../gateway/dispatch');
  const { leftVoiceStateDTO } = await import('../lib/dto');
  const bots = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.botOwnerId, userId));
  const { takeOffStages } = await import('./stage');
  for (const id of [userId, ...bots.map((b) => b.id)]) {
    await takeOffStages({ userId: id });
    const prior = await evictFromAllVoice(id);
    if (!prior) continue;
    const { guildId, channelId } = prior;
    dispatch.voiceStateUpdate({
      guildId,
      channelId,
      voiceState: leftVoiceStateDTO({ userId: id, guildId, channelId }),
    });
  }
}

/**
 * Evict every user currently in any voice channel within a guild.
 * Used by the guild-delete paths so participants don't keep
 * streaming in a guild that no longer exists. Caller is responsible
 * for dispatching VOICE_STATE_UPDATE per evicted user; we return
 * the prior rows so the caller has the channel ids to broadcast.
 *
 * Like the per-user variant, also calls LiveKit's
 * RoomServiceClient.removeParticipant per evicted user so audio
 * streams stop flowing immediately.
 */
export async function evictAllVoiceInGuild(
  guildId: bigint,
): Promise<schema.VoiceState[]> {
  await (await import('./stage')).takeOffStages({ guildId }, { roomGoes: true });
  const rows = await db
    .delete(schema.voiceStates)
    .where(eq(schema.voiceStates.guildId, guildId))
    .returning();
  // Not waited for: everyone else hears of the deletion after us.
  void dropFromSfu(rows, { roomGoes: true });
  return rows;
}

/**
 * Evict every user currently in a SINGLE voice/stage channel. The
 * per-channel sibling of evictAllVoiceInGuild — used by the channel-
 * delete path so participants don't keep streaming in a channel
 * that no longer exists. Caller is responsible for dispatching
 * VOICE_STATE_UPDATE per evicted user; we return the prior rows
 * so the caller has the user ids to broadcast.
 *
 * Also clears stage_participants for the same channel — runs the
 * delete unconditionally since for non-stage channels it matches
 * zero rows.
 *
 * LiveKit RemoveParticipant is best-effort per row, paced
 * sequentially to avoid hammering the SFU.
 */
export async function evictAllVoiceInChannels(
  channelIds: bigint[],
): Promise<schema.VoiceState[]> {
  const rows = await db
    .delete(schema.voiceStates)
    .where(inArray(schema.voiceStates.channelId, channelIds))
    .returning();

  // Stage roster cleanup — unconditional, harmless on non-stage
  // channels where the table matches zero rows. We do this even if
  // voice_states was empty: a channel could in principle have
  // stage_participants rows for users who joined the roster but
  // hadn't yet connected to the LiveKit room.
  await (await import('./stage')).takeOffStages({ channelIds }, { roomGoes: true });

  // Not waited for: until the caller has told everyone, they see the channel.
  void dropFromSfu(rows, { roomGoes: true });
  return rows;
}

/**
 * Update self-mute / self-deafen flags on an existing voice state. Used
 * by the audio layer to broadcast UI hints (the "muted" badge on the
 * member list); does NOT actually mute the audio stream — the client
 * does that locally with mediaTrack.enabled. Returns null if the user
 * isn't currently in voice.
 */
export async function setMuteFlags(
  userId: bigint,
  patch: { selfMute?: boolean; selfDeaf?: boolean },
): Promise<schema.VoiceState | null> {
  const update: Partial<schema.NewVoiceState> = {};
  // Track the resulting self-mute intent so we can maintain self_mute_at
  // (which drives the AFK auto-move sweep) alongside the flags.
  let nextSelfMute: boolean | undefined;
  if (patch.selfMute !== undefined) {
    update.selfMute = patch.selfMute;
    nextSelfMute = patch.selfMute;
  }
  if (patch.selfDeaf !== undefined) {
    update.selfDeaf = patch.selfDeaf;
    // Deafened implies muted — you can't be heard if you can't hear, by
    // convention. Discord enforces the same coupling.
    if (patch.selfDeaf) {
      update.selfMute = true;
      nextSelfMute = true;
    }
  }
  if (Object.keys(update).length === 0) return null;

  // Maintain self_mute_at: stamp it when the user transitions INTO a
  // self-muted state, clear it when they unmute. We preserve an existing
  // timestamp if they were already muted, so a secondary toggle (e.g.
  // deafen while already muted) doesn't reset the AFK countdown.
  if (nextSelfMute === true) {
    const [cur] = await db
      .select({
        selfMute: schema.voiceStates.selfMute,
        selfMuteAt: schema.voiceStates.selfMuteAt,
      })
      .from(schema.voiceStates)
      .where(eq(schema.voiceStates.userId, userId))
      .limit(1);
    if (cur && !(cur.selfMute && cur.selfMuteAt)) {
      update.selfMuteAt = new Date();
    }
  } else if (nextSelfMute === false) {
    update.selfMuteAt = null;
  }

  const [row] = await db
    .update(schema.voiceStates)
    .set(update)
    .where(eq(schema.voiceStates.userId, userId))
    .returning();
  return row ?? null;
}

/**
 * Non-destructive read of a user's current voice state. Used by paths
 * (like DM close) that want to check IF the user is in voice in a
 * specific channel before deciding whether to invoke leaveVoice. The
 * primary key on voice_states.userId guarantees at most one row.
 */
export async function getMyVoiceState(
  userId: bigint,
): Promise<schema.VoiceState | null> {
  const [row] = await db
    .select()
    .from(schema.voiceStates)
    .where(eq(schema.voiceStates.userId, userId))
    .limit(1);
  return row ?? null;
}

/** All voice states relevant to a user on IDENTIFY. Combines:
    - Guild voice states for any of the user's guilds (so members in
      shared guilds' voice channels are visible in the presence UI).
    - DM voice states for any of the user's DM channels (1-on-1 and
      group calls). DM voice rows have `guildId: null` so the guild
      query misses them — without this second leg the READY payload
      omits in-flight DM calls, including the caller's own state
      after a reconnect.

    Both legs are bounded by the user's actual membership; no extra
    leakage. The result is de-duplicated by user id (one voice state
    per user is enforced by the table's primary key, so duplicates
    can't occur in practice, but defensive dedup costs nothing). */
export async function listVoiceStatesForReady(args: {
  /** The user's VIEWABLE guild channel ids — NOT all guild channels. The
   *  guild leg filters on these so the READY snapshot doesn't leak voice
   *  presence in private channels the user can't VIEW_CHANNEL (the live
   *  VOICE_STATE_UPDATE fan-out is channel-scoped for the same reason). */
  viewableChannelIds: bigint[];
  dmChannelIds: bigint[];
}): Promise<schema.VoiceState[]> {
  const { viewableChannelIds, dmChannelIds } = args;
  if (viewableChannelIds.length === 0 && dmChannelIds.length === 0) return [];

  const queries: Promise<schema.VoiceState[]>[] = [];
  if (viewableChannelIds.length > 0) {
    queries.push(
      db
        .select()
        .from(schema.voiceStates)
        .where(inArray(schema.voiceStates.channelId, viewableChannelIds))
        .orderBy(asc(schema.voiceStates.joinedAt), asc(schema.voiceStates.userId)),
    );
  }
  if (dmChannelIds.length > 0) {
    queries.push(
      db
        .select()
        .from(schema.voiceStates)
        .where(inArray(schema.voiceStates.channelId, dmChannelIds))
        .orderBy(asc(schema.voiceStates.joinedAt), asc(schema.voiceStates.userId)),
    );
  }
  const results = await Promise.all(queries);
  const byUser = new Map<bigint, schema.VoiceState>();
  for (const batch of results) {
    for (const r of batch) byUser.set(r.userId, r);
  }
  return Array.from(byUser.values());
}

/** All users currently in this specific voice channel. */
export async function listChannelVoiceStates(channelId: bigint): Promise<schema.VoiceState[]> {
  return db
    .select()
    .from(schema.voiceStates)
    .where(eq(schema.voiceStates.channelId, channelId))
    .orderBy(asc(schema.voiceStates.joinedAt), asc(schema.voiceStates.userId));
}

/**
 * Move a user from their current voice channel to another voice channel
 * in the same guild. Requires MOVE_MEMBERS on the source channel.
 *
 * Returns the updated voice_states row and the channel it was `from`.
 * Caller is responsible for dispatch.voiceStateMoved: from it the target's
 * client can tell "I was moved" and reconnects to the new LiveKit room.
 *
 * LiveKit eviction: we forcibly remove the target from their old
 * room so the audio stream stops. The new room's token is minted
 * fresh by the target client when it calls joinVoice on the new
 * channel — we don't push tokens server-side because the client's
 * REST flow already handles the join handshake idempotently.
 */
export async function moveVoiceMember(args: {
  callerId: bigint;
  targetUserId: bigint;
  targetChannelId: bigint;
}): Promise<{ from: bigint; state: schema.VoiceState }> {
  const { callerId, targetUserId, targetChannelId } = args;

  // 1. Target's current voice state. Must exist (you can't move
  //    someone who isn't in voice). Whoever can't see where they are
  //    hears the same: this must not tell who is in a call.
  const [current] = await db
    .select()
    .from(schema.voiceStates)
    .where(eq(schema.voiceStates.userId, targetUserId))
    .limit(1);
  const sourcePerms = current ? await computeMemberChannelPermissions(current.channelId, callerId) : 0n;
  if (!current || !hasPermission(sourcePerms, Permissions.VIEW_CHANNEL)) {
    throw errors.badRequest('User is not in voice');
  }
  if (!current.guildId) {
    // DM voice — moving doesn't apply (DM calls are 1:1 or group
    // peers, not free-roaming channels).
    throw errors.badRequest('Cannot move users in DM calls');
  }
  if (current.channelId === targetChannelId) {
    // No-op — already there. Idempotent success.
    return { from: current.channelId, state: current };
  }

  // 2. Target channel must exist, be voice, and be in the same guild.
  const targetChannel = await channels.getChannel(targetChannelId);
  if (!targetChannel || targetChannel.type !== 'guild_voice') {
    throw errors.notFound('Voice channel');
  }
  if (targetChannel.guildId !== current.guildId) {
    throw errors.badRequest('Cross-guild moves are not allowed');
  }

  // 3. Permission: MOVE_MEMBERS on the SOURCE channel. We check the
  //    source rather than the target because the moderation action
  //    is "remove from this channel"; "drop into the new channel"
  //    is the consequence, not the gated action. Mirrors Discord's
  //    permission model.
  if (!hasPermission(sourcePerms, Permissions.MOVE_MEMBERS)) {
    throw errors.missingPermissions(['MOVE_MEMBERS']);
  }

  // 3b. Destination gate. The mover needs CONNECT on the target (you
  //     can only drop people into rooms you could enter — Discord's
  //     rule, and it stops MOVE_MEMBERS on a public channel being used
  //     to push people into private rooms). The moved member must also
  //     hold VIEW_CHANNEL+CONNECT there: their own client re-joins via
  //     joinVoice, which re-checks CONNECT and throws — without this
  //     gate the row gets repointed at a channel they can never connect
  //     to, stranding a silent ghost in the roster.
  const [actorTargetPerms, targetUserPerms] = await Promise.all([
    computeMemberChannelPermissions(targetChannelId, callerId),
    computeMemberChannelPermissions(targetChannelId, targetUserId),
  ]);
  if (!hasPermission(actorTargetPerms, Permissions.CONNECT)) {
    throw errors.missingPermissions(['CONNECT']);
  }
  if (
    !hasPermission(targetUserPerms, Permissions.VIEW_CHANNEL) ||
    !hasPermission(targetUserPerms, Permissions.CONNECT)
  ) {
    throw errors.badRequest('That member cannot access the destination channel');
  }

  // 4. Update the row. We bump the sessionId so any stale LiveKit
  //    tokens for the old channel are recognized as stale by the
  //    cross-device session watcher.
  const newSessionId = nextSnowflake().toString();
  const [updated] = await db
    .update(schema.voiceStates)
    .set({
      channelId: targetChannelId,
      sessionId: newSessionId,
      // Remember where they were (the first channel, across repeated moves
      // without a rejoin) so a hang-up from a client that doesn't follow the
      // move still ends the call — see leaveVoice's matchMovedFrom.
      movedFromChannelId: sql`coalesce(${schema.voiceStates.movedFromChannelId}, ${schema.voiceStates.channelId})`,
    })
    // Only from the channel checked above (as the AFK sweep does): the target
    // may have left, or joined a DM call, during the permission checks — and
    // repointing a DM call's row at a guild channel strands it there.
    .where(
      and(
        eq(schema.voiceStates.userId, targetUserId),
        eq(schema.voiceStates.channelId, current.channelId),
      ),
    )
    .returning();
  if (!updated) {
    throw errors.conflict('That member left or changed voice channels');
  }

  // 5. Out of the OLD room.
  await dropFromSfu([current]);

  return { from: current.channelId, state: updated };
}

/**
 * AFK auto-move sweep
 * -------------------
 * Relocates any guild member who has been continuously self-muted longer
 * than their guild's `afkTimeoutSeconds` (default 300s = 5 minutes) into
 * the guild's configured AFK voice channel. Joining the AFK channel
 * disables their mic at the SFU (canPublish=false on the next join
 * handshake), so a quiet, idle member gets parked out of an active room
 * automatically.
 *
 * Mechanics mirror the moderator `moveVoiceMember` path: the row's
 * channelId is repointed at the AFK channel, the sessionId is bumped so
 * stale SFU tokens for the old room are invalidated, and the user is
 * best-effort evicted from the old LiveKit room. `selfMuteAt` is cleared
 * on the move so re-muting after they wander back out restarts the timer.
 *
 * The caller (the boot-time scheduler in index.ts) dispatches a
 * VOICE_STATE_UPDATE per returned move so every client — including the
 * moved member's own, which then re-joins the AFK room — sees the change.
 * Guilds with no AFK channel set are skipped entirely.
 */
export interface AfkAutoMove {
  userId: bigint;
  guildId: bigint;
  fromChannelId: bigint;
  /** The updated voice_states row, now pointing at the AFK channel. */
  voiceState: schema.VoiceState;
}

export async function sweepAfkMutedMembers(): Promise<AfkAutoMove[]> {
  // Only guilds with an AFK channel configured participate. (Soft-deleted
  // guilds are excluded — their voice rows get torn down on delete.)
  const guildsWithAfk = await db
    .select({
      id: schema.guilds.id,
      afkChannelId: schema.guilds.afkChannelId,
      afkTimeoutSeconds: schema.guilds.afkTimeoutSeconds,
    })
    .from(schema.guilds)
    // The setting outlives a channel that is deleted.
    .innerJoin(schema.channels, and(eq(schema.channels.id, schema.guilds.afkChannelId), isNull(schema.channels.deletedAt)))
    .where(isNull(schema.guilds.deletedAt))
    .orderBy(schema.guilds.id);
  if (guildsWithAfk.length === 0) return [];

  const now = Date.now();
  const moves: AfkAutoMove[] = [];

  for (const g of guildsWithAfk) {
    const afkChannelId = g.afkChannelId;
    if (afkChannelId === null) continue;
    const thresholdMs = (g.afkTimeoutSeconds ?? 300) * 1000;
    const cutoff = new Date(now - thresholdMs);

    // Candidates: self-muted past the cutoff, in this guild, and not
    // already sitting in the AFK channel.
    const candidates = await db
      .select()
      .from(schema.voiceStates)
      .where(
        and(
          eq(schema.voiceStates.guildId, g.id),
          eq(schema.voiceStates.selfMute, true),
          isNotNull(schema.voiceStates.selfMuteAt),
          lt(schema.voiceStates.selfMuteAt, cutoff),
          ne(schema.voiceStates.channelId, afkChannelId),
        ),
      )
      .orderBy(schema.voiceStates.userId);

    for (const cand of candidates) {
      // Their app joins the AFK room by itself. Someone that refuses would be
      // out of their call, and stay listed in the AFK channel.
      const perms = await computeMemberChannelPermissions(afkChannelId, cand.userId);
      if (!hasPermission(perms, Permissions.VIEW_CHANNEL) || !hasPermission(perms, Permissions.CONNECT)) continue;
      const newSessionId = nextSnowflake().toString();
      // Guard the update on the user STILL being in the channel we read,
      // so a concurrent leave/move doesn't get clobbered.
      const [moved] = await db
        .update(schema.voiceStates)
        .set({
          channelId: afkChannelId,
          sessionId: newSessionId,
          selfMuteAt: null,
          // As in moveVoiceMember: a client that doesn't follow still hangs
          // up naming the channel it was swept out of.
          movedFromChannelId: sql`coalesce(${schema.voiceStates.movedFromChannelId}, ${schema.voiceStates.channelId})`,
        })
        .where(
          and(
            eq(schema.voiceStates.userId, cand.userId),
            eq(schema.voiceStates.channelId, cand.channelId),
          ),
        )
        .returning();
      if (!moved) continue;

      moves.push({
        userId: cand.userId,
        guildId: g.id,
        fromChannelId: cand.channelId,
        voiceState: moved,
      });
    }
  }

  // Out of the OLD rooms. The client re-joins the AFK room via the normal join
  // handshake when it receives the VOICE_STATE_UPDATE — and that join mints a
  // non-publishing token because the target is the AFK channel.
  await dropFromSfu(moves.map((m) => ({ ...m, channelId: m.fromChannelId })));
  return moves;
}

