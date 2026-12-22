/**
 * Push notifications service
 * --------------------------
 * Wraps the `web-push` library for sending notifications to subscribed
 * browsers/devices. Subscriptions are stored in `push_subscriptions` keyed
 * by endpoint URL (each browser issues its own).
 *
 * Lifecycle:
 *   1. Browser calls `pushManager.subscribe()` with our VAPID public key.
 *   2. Browser returns `{ endpoint, keys: { p256dh, auth } }`.
 *   3. Client POSTs that to `/users/@me/push-subscriptions`.
 *   4. Server stores it (upsert by endpoint), bound to the caller's session.
 *   5. When something pushable happens (mention, DM, friend request),
 *      we look up subscriptions and send via `webpush.sendNotification`.
 *   6. If the gateway returns 410 Gone (subscription expired or
 *      browser revoked), we delete the row. Revoking the session it is
 *      bound to deletes it too (auth/sessions.ts); native APNs/FCM tokens
 *      follow the same rule.
 *
 * VAPID keys: `npx web-push generate-vapid-keys` produces a one-time
 * pair. Both pieces go in `.env` (`VAPID_PUBLIC_KEY` + `VAPID_PRIVATE_KEY`)
 * and never rotate; rotating means every subscriber needs to re-subscribe
 * because the browser-issued endpoint is bound to the public key.
 *
 * Failures are non-fatal: a server with no VAPID keys configured silently
 * skips sends (and 503s the subscribe endpoint with a clear error). A
 * push delivery failure that ISN'T 410 is logged but doesn't surface
 * to the user — push is best-effort by design.
 */

import { createHash } from 'node:crypto';
import webpush from 'web-push';
import { and, asc, desc, eq, exists, gt, inArray, isNull, lt, ne, notInArray, or, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { db, schema } from '../db';
import { env } from '../env';
import { errors } from '../errors';
import { log } from '../log';
import { nextSnowflake } from '../snowflake';
import { runBounded, PUSH_FANOUT_CONCURRENCY } from '../lib/concurrency';
import { postPublic } from '../lib/publicPost';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

let configured = false;

/**
 * Initialise web-push with the configured VAPID keys. Idempotent —
 * called from the api startup checks; subsequent service calls just
 * read the `configured` flag. Returns whether push is available.
 */
export function initPush(): boolean {
  if (configured) return true;
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) {
    return false;
  }
  const contact = env.VAPID_CONTACT_EMAIL ?? 'admin@example.com';
  webpush.setVapidDetails(
    `mailto:${contact}`,
    env.VAPID_PUBLIC_KEY,
    env.VAPID_PRIVATE_KEY,
  );
  configured = true;
  return true;
}

export function isPushConfigured(): boolean {
  return configured;
}

export function getVapidPublicKey(): string | null {
  return env.VAPID_PUBLIC_KEY ?? null;
}

// ── CRUD ───────────────────────────────────────────────────────────────────

/**
 * The most registrations one session keeps of each kind, Web Push and native.
 * A browser has one subscription and an app two or three tokens, plus the odd
 * stale one the push service hasn't reported gone yet. Without a cap one
 * session, a stolen one say, could register tens of thousands, and every
 * message to the account would go out to each of them.
 */
export const PUSH_REGISTRATIONS_PER_SESSION = 10;

/**
 * And the most an account keeps of each kind over all of its sessions: signing
 * in again and again, ten at a time, came to thousands, and one message to
 * that account then held up the server for seconds. Far above
 * PUSH_REGISTRATIONS_PER_SESSION, so one stolen session can't push the owner's
 * devices out.
 */
export const PUSH_REGISTRATIONS_PER_ACCOUNT = 100;

interface CreateSubscriptionInput {
  userId: bigint;
  /** The session registering it. Revoking that session deletes the row. */
  sessionId: bigint;
  endpoint: string;
  p256dh: string;
  auth: string;
  label?: string | null;
}

/**
 * Upsert a push subscription. Endpoint is unique server-wide so a
 * device that re-subscribes (browser refreshed its keys) overwrites the
 * existing row instead of creating duplicates. We don't validate the
 * endpoint shape — the gateway will reject malformed ones at send time.
 * A re-subscribe also moves the row to the caller's session, in the same
 * statement, so the row is never left bound to a session it no longer
 * belongs to, nor unbound.
 */
export async function upsertSubscription(input: CreateSubscriptionInput) {
  const id = nextSnowflake();
  const [row] = await db
    .insert(schema.pushSubscriptions)
    .values({
      id,
      userId: input.userId,
      sessionId: input.sessionId,
      endpoint: input.endpoint,
      p256dh: input.p256dh,
      auth: input.auth,
      label: input.label ?? null,
    })
    .onConflictDoUpdate({
      target: schema.pushSubscriptions.endpoint,
      set: {
        userId: input.userId,
        sessionId: input.sessionId,
        p256dh: input.p256dh,
        auth: input.auth,
        label: input.label ?? null,
        lastUsedAt: new Date(),
      },
      // Only take the update if the row already belongs to the caller.
      // An endpoint already registered to a DIFFERENT user is left untouched
      // (no ownership transfer): the UPDATE is skipped, .returning() yields
      // no row, and we reject with a 409 below. A device legitimately moving
      // accounts must unsubscribe the old endpoint (scoped) before re-subscribing.
      setWhere: eq(schema.pushSubscriptions.userId, input.userId),
    })
    .returning();
  if (!row) throw errors.conflict('Push subscription is registered to another account');
  // The caller forgets the endpoint's dropped entries
  // (forgetDroppedWhileRegistered) and undoes a registration whose session
  // turned out ended (dropSubscriptionOfEndedSession).
  return row;
}

/** Keep the `limit` most recently used of the rows matching `whose`, and delete
    the rest. */
async function trimTo(
  t: typeof schema.pushSubscriptions | typeof schema.apnsDeviceTokens,
  whose: SQL,
  limit: number,
): Promise<void> {
  const kept = db
    .select({ id: t.id })
    .from(t)
    .where(whose)
    .orderBy(desc(t.lastUsedAt), desc(t.id))
    .limit(limit);
  await db.delete(t).where(and(whose, notInArray(t.id, kept)));
}

/**
 * Delete the Web Push subscriptions past what the session, and then the
 * account, may keep. Run after each registration. The session's own go first,
 * so it can't push out another device's, and none is remembered as dropped: no
 * sign-out took them.
 */
export async function trimSubscriptions(userId: bigint, sessionId: bigint): Promise<void> {
  const t = schema.pushSubscriptions;
  await trimTo(t, eq(t.sessionId, sessionId), PUSH_REGISTRATIONS_PER_SESSION);
  await trimTo(t, eq(t.userId, userId), PUSH_REGISTRATIONS_PER_ACCOUNT);
}

/** trimSubscriptions for the native tokens. */
export async function trimDeviceTokens(userId: bigint, sessionId: bigint): Promise<void> {
  const t = schema.apnsDeviceTokens;
  await trimTo(t, eq(t.sessionId, sessionId), PUSH_REGISTRATIONS_PER_SESSION);
  await trimTo(t, eq(t.userId, userId), PUSH_REGISTRATIONS_PER_ACCOUNT);
}

/**
 * List all subscriptions for a user. Used by Settings UI to show the
 * "your devices" list and let users revoke individual subscriptions
 * (handy if they forget to opt-out before clearing browser data).
 */
export async function listSubscriptions(userId: bigint) {
  return db
    .select()
    .from(schema.pushSubscriptions)
    .where(eq(schema.pushSubscriptions.userId, userId));
}

/**
 * Delete a subscription by its endpoint. Used by the send path when the push
 * service reports the subscription gone (404/410): dead for every account, so
 * no account takes it back either.
 */
export async function deleteByEndpoint(endpoint: string): Promise<void> {
  await db
    .delete(schema.pushSubscriptions)
    .where(eq(schema.pushSubscriptions.endpoint, endpoint));
  await forgetDroppedEndpoint(endpoint);
}

/**
 * Delete a subscription belonging to a user, by its row id. Distinct
 * from `deleteByEndpoint` because the settings UI doesn't expose
 * endpoints (those are URLs); it works in terms of the row id.
 */
export async function deleteSubscription(userId: bigint, id: bigint): Promise<void> {
  const gone = await db
    .delete(schema.pushSubscriptions)
    .where(eq(schema.pushSubscriptions.id, id))
    .returning({ endpoint: schema.pushSubscriptions.endpoint });
  // Note: not constraining on userId in the WHERE clause is fine because
  // the route handler already loaded the row to verify ownership before
  // calling this; we don't want a redundant filter that complicates the
  // index plan. A removed device is not one to take back at sign-in, should
  // an entry have been left for it (a registration racing a sign-out).
  for (const row of gone) await forgetDroppedEndpoint(row.endpoint);
}

/**
 * Undo a registration whose session turned out ended (the POST route's
 * re-check, routes/users.ts keepIfSessionLive): delete the row, unless another
 * session has registered the endpoint since (it is that one's then), and
 * remember the endpoint as dropped for the account, as that session's revoke
 * does for the rows it finds. The revoke may have run before the row was
 * written, so the entry is written whether or not the row is still there.
 */
export async function dropSubscriptionOfEndedSession(reg: {
  userId: bigint;
  sessionId: bigint;
  id: bigint;
  endpoint: string;
}): Promise<void> {
  const subs = schema.pushSubscriptions;
  const t = schema.droppedPushEndpoints;
  const now = new Date();
  await db.transaction(async (tx) => {
    // Gone meanwhile: nobody to remember it for (its rows went with it).
    if (!(await holdAccount(tx, reg.userId))) return;
    await tx.delete(subs).where(and(eq(subs.id, reg.id), eq(subs.sessionId, reg.sessionId)));
    await tx
      .insert(t)
      .values({ userId: reg.userId, endpointHash: pushEndpointHash(reg.endpoint), droppedAt: now })
      .onConflictDoUpdate({ target: [t.userId, t.endpointHash], set: { droppedAt: now } });
    await trimDroppedEndpoints(tx, reg.userId);
  });
}

interface UpsertDeviceTokenInput {
  userId: bigint;
  /** The session registering it. Revoking that session deletes the row. */
  sessionId: bigint;
  token: string;
  platform: string;
  label?: string | null;
}

/**
 * Register a native push token (APNs alert or VoIP, FCM) for the caller's
 * session. The token is unique server-wide, so a device registering again
 * (a reissued token, a new sign-in) updates its row and moves it to the
 * caller's session in the same statement, never leaving it unbound for a
 * moment. A token registered to a DIFFERENT user is left alone (no ownership
 * transfer) and answers 409: a device moving accounts deletes its old token
 * first. The sends are in ./apns and ./fcm.
 */
export async function upsertDeviceToken(input: UpsertDeviceTokenInput) {
  const [row] = await db
    .insert(schema.apnsDeviceTokens)
    .values({
      id: nextSnowflake(),
      userId: input.userId,
      sessionId: input.sessionId,
      token: input.token,
      platform: input.platform,
      label: input.label ?? null,
    })
    .onConflictDoUpdate({
      target: schema.apnsDeviceTokens.token,
      set: {
        userId: input.userId,
        sessionId: input.sessionId,
        platform: input.platform,
        label: input.label ?? null,
        lastUsedAt: new Date(),
      },
      setWhere: eq(schema.apnsDeviceTokens.userId, input.userId),
    })
    .returning();
  if (!row) throw errors.conflict('Device token is registered to another account');
  return row;
}

/**
 * The user's native push tokens (APNs alert and VoIP, FCM), oldest first, for
 * the owner's device list. The rows live in `apns_device_tokens`.
 */
export async function listDeviceTokens(userId: bigint) {
  return db
    .select()
    .from(schema.apnsDeviceTokens)
    .where(eq(schema.apnsDeviceTokens.userId, userId))
    .orderBy(asc(schema.apnsDeviceTokens.createdAt));
}

/** Delete one of the user's native push tokens by row id. False when the user
 *  has no row with that id (someone else's id deletes nothing). */
export async function deleteDeviceTokenById(userId: bigint, id: bigint): Promise<boolean> {
  const rows = await db
    .delete(schema.apnsDeviceTokens)
    .where(and(eq(schema.apnsDeviceTokens.id, id), eq(schema.apnsDeviceTokens.userId, userId)))
    .returning({ id: schema.apnsDeviceTokens.id });
  return rows.length > 0;
}

/**
 * Delete every push registration the user has: Web Push subscriptions and
 * native tokens on every transport, whichever session registered them. Used
 * by a password reset, which proves control of the inbox and of no session,
 * so it keeps nothing.
 */
export async function deleteAllPushRegistrations(tx: Tx, userId: bigint): Promise<void> {
  await dropSubscriptions(tx, userId, eq(schema.pushSubscriptions.userId, userId));
  await tx.delete(schema.apnsDeviceTokens).where(eq(schema.apnsDeviceTokens.userId, userId));
}

/**
 * Delete the push registrations a session made, on every transport. Run when
 * that session is revoked (auth/sessions.ts revokeSession), so a Web Push
 * endpoint or APNs/FCM token registered from a stolen session stops receiving
 * the account's notifications (sender, message preview) with it.
 */
export async function deleteSessionPushRegistrations(sessionId: bigint): Promise<void> {
  await db.transaction(async (tx) => {
    const [session] = await tx
      .select({ userId: schema.sessions.userId })
      .from(schema.sessions)
      .where(eq(schema.sessions.id, sessionId));
    // Purged since: its registrations were unbound with it.
    if (!session) return;
    await holdAccount(tx, session.userId);
    await dropSubscriptions(tx, session.userId, eq(schema.pushSubscriptions.sessionId, sessionId));
    await tx
      .delete(schema.apnsDeviceTokens)
      .where(eq(schema.apnsDeviceTokens.sessionId, sessionId));
  });
}

/**
 * The same by itself, for when every other session is revoked (auth/sessions.ts
 * revokeAllUserSessions). The registrations of `keptSessionId` stay, and only
 * those: one from before they were bound to sessions could be anybody's.
 */
export async function deleteAccountPushRegistrations(
  userId: bigint,
  keptSessionId?: bigint,
): Promise<void> {
  const notKept = (sessionId: AnyPgColumn) =>
    keptSessionId === undefined ? undefined : sql`${sessionId} IS DISTINCT FROM ${keptSessionId}`;
  const [subs, tokens] = [schema.pushSubscriptions, schema.apnsDeviceTokens];
  await db.transaction(async (tx) => {
    await holdAccount(tx, userId);
    await dropSubscriptions(tx, userId, and(eq(subs.userId, userId), notKept(subs.sessionId))!);
    await tx.delete(tokens).where(and(eq(tokens.userId, userId), notKept(tokens.sessionId)));
  });
}

// ── Dropped Web Push endpoints ─────────────────────────────────────────────
//
// A browser takes its Web Push subscription back after a sign-out deleted its
// row (apps/web/src/lib/pushResync.ts) when it holds the marker the web app
// writes on turning push on, or when the server still lists its endpoint. One
// whose push was turned on before the marker existed has neither once its row
// is gone, so the deletes that end sessions (revoking one, signing the others
// out, a reset) remember each Web Push endpoint they drop, as a hash, for
// DROPPED_PUSH_ENDPOINT_TTL_MS. The device list hands those hashes back to the
// same account only, and that browser re-registers (pushResync.ts says when).
// A Remove from the device list or the push service reporting the subscription
// gone are not remembered, and they, like any account registering the endpoint
// again (the newest registration wins over older claims), forget it.

/** How long a dropped endpoint may be taken back. */
export const DROPPED_PUSH_ENDPOINT_TTL_MS = 60 * 24 * 60 * 60_000;

/** Hex SHA-256 of a Web Push endpoint: how the device list names one
    (`endpointHash`, `droppedEndpointHashes`) without handing it out. */
export function pushEndpointHash(endpoint: string): string {
  return createHash('sha256').update(endpoint).digest('hex');
}

/** The most endpoints remembered for an account, and so the most the device
    list hands back: far more browsers than anyone turns push on in. */
export const DROPPED_PUSH_ENDPOINTS_MAX = 200;

/** Take the account's row before its push rows, the order a password reset
    takes them in: remembering an endpoint checks the account exists, which
    waits for a reset that holds it, and the two could each have waited for the
    other. False when there is no such account. */
async function holdAccount(tx: Tx, userId: bigint): Promise<boolean> {
  const [held] = await tx
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .for('key share');
  return held !== undefined;
}

/**
 * Delete the Web Push subscriptions matching `where` because their session, or
 * every session, is ending, and remember their endpoints (the newest
 * DROPPED_PUSH_ENDPOINTS_MAX; ids grow with time). One statement, hashed by
 * the database, so it doesn't matter how many there are: written out as an
 * INSERT of every row, 21,845 of them passed Postgres's limit on parameters,
 * and the sign-out, reset or ban failed and rolled back with it.
 *
 * Remembering only spares a browser a visit to its settings, while the delete
 * is what cuts a stolen session, a banned account or an old password off from
 * the account's notifications. So should the two fail together, the delete
 * runs by itself.
 */
async function dropSubscriptions(tx: Tx, userId: bigint, where: SQL): Promise<void> {
  const subs = schema.pushSubscriptions;
  const t = schema.droppedPushEndpoints;
  try {
    await tx.transaction(async (sp) => {
      await sp.execute(sql`
        WITH gone AS (
          DELETE FROM ${subs} WHERE ${where}
          RETURNING ${subs.id} AS id, ${subs.userId} AS user_id, ${subs.endpoint} AS endpoint
        )
        INSERT INTO ${t} (user_id, endpoint_hash, dropped_at)
        SELECT user_id, encode(sha256(convert_to(endpoint, 'UTF8')), 'hex'), now()
        FROM gone ORDER BY id DESC LIMIT ${DROPPED_PUSH_ENDPOINTS_MAX}
        ON CONFLICT (user_id, endpoint_hash) DO UPDATE SET dropped_at = excluded.dropped_at`);
      await trimDroppedEndpoints(sp, userId);
    });
  } catch (err) {
    log.warn('push: could not remember the endpoints a sign-out dropped', {
      code: (err as { code?: string }).code ?? 'unknown',
    });
    await tx.delete(subs).where(where);
  }
}

/** Keep the account's DROPPED_PUSH_ENDPOINTS_MAX latest entries. */
async function trimDroppedEndpoints(tx: Tx, userId: bigint): Promise<void> {
  const t = schema.droppedPushEndpoints;
  const kept = tx
    .select({ endpointHash: t.endpointHash })
    .from(t)
    .where(eq(t.userId, userId))
    .orderBy(desc(t.droppedAt), asc(t.endpointHash))
    .limit(DROPPED_PUSH_ENDPOINTS_MAX);
  await tx.delete(t).where(and(eq(t.userId, userId), notInArray(t.endpointHash, kept)));
}

/** Forget the endpoint's dropped entries, every account's: it was removed or
    reported gone. */
async function forgetDroppedEndpoint(endpoint: string): Promise<void> {
  const t = schema.droppedPushEndpoints;
  await db.delete(t).where(eq(t.endpointHash, pushEndpointHash(endpoint)));
}

/** Forget them because the endpoint was registered again (by whichever
    account), as the subscription row `id`, if that row is still there: a
    sign-out that deleted it since wrote an entry of its own. The row is locked
    for the check, so a delete still on its way is waited for, not missed. */
export async function forgetDroppedWhileRegistered(id: bigint, endpoint: string): Promise<void> {
  const t = schema.droppedPushEndpoints;
  const subs = schema.pushSubscriptions;
  await db.delete(t).where(
    and(
      eq(t.endpointHash, pushEndpointHash(endpoint)),
      exists(db.select({ id: subs.id }).from(subs).where(eq(subs.id, id)).for('share')),
    ),
  );
}

/** The account's Web Push endpoints dropped within the TTL, as hashes: the
    latest DROPPED_PUSH_ENDPOINTS_MAX. */
export async function listDroppedEndpointHashes(userId: bigint): Promise<string[]> {
  const t = schema.droppedPushEndpoints;
  const rows = await db
    .select({ endpointHash: t.endpointHash })
    .from(t)
    .where(
      and(eq(t.userId, userId), gt(t.droppedAt, new Date(Date.now() - DROPPED_PUSH_ENDPOINT_TTL_MS))),
    )
    .orderBy(desc(t.droppedAt), asc(t.endpointHash))
    .limit(DROPPED_PUSH_ENDPOINTS_MAX);
  return rows.map((r) => r.endpointHash);
}

/** Delete the dropped endpoints past the TTL (the session purge runs this). */
export async function purgeDroppedPushEndpoints(): Promise<number> {
  const t = schema.droppedPushEndpoints;
  const gone = await db
    .delete(t)
    .where(lt(t.droppedAt, new Date(Date.now() - DROPPED_PUSH_ENDPOINT_TTL_MS)))
    .returning({ userId: t.userId });
  return gone.length;
}

// ── Send ───────────────────────────────────────────────────────────────────

export interface PushPayload {
  title: string;
  body: string;
  /** URL the notification click should open. Relative or absolute. */
  url?: string;
  /** Tag — replaces previous notification with the same tag instead of
      stacking. Useful for "you have N new messages" rolling counters,
      and for incoming-call notifications (one ring at a time per
      channel — replacing the previous prevents stacked rings if the
      caller hangs up and re-rings). */
  tag?: string;
  /** Optional icon URL (passed through to the service worker). */
  icon?: string;
  /** Discriminator the SW reads to pick rendering. Plain "message"
      notifications get the default treatment; "call" notifications
      get the ring treatment (vibration, action buttons, no-auto-
      dismiss). */
  kind?: 'message' | 'call';
  /** Vibration pattern in ms — alternating buzz/pause. Phone-ring
      style is a few short bursts; the SW passes this through to
      navigator.vibrate via the showNotification options. */
  vibrate?: number[];
  /** When true the notification stays on screen until the user
      explicitly tapes it or dismisses it. Used for calls so the
      ring doesn't auto-dismiss before the user can react. */
  requireInteraction?: boolean;
  /** Inline notification action buttons. Web Notification API
      supports up to two on most platforms. The SW dispatches the
      tap via the `notificationclick` event with event.action set
      to the action's `action` string. */
  actions?: Array<{ action: string; title: string }>;
  /** Free-form data forwarded to the SW's notification handler.
      Used to carry the channel id so Accept/Decline can route
      back to the right call. */
  data?: Record<string, unknown>;
  /** iOS only: set APNs `mutable-content` so a Notification Service
      Extension runs and can rewrite the notification before it's shown.
      Used to decrypt an E2EE message preview on-device — the server ships
      the ciphertext in `data` (never the plaintext, which it can't read).
      Ignored by Web Push (the service worker has no equivalent hook today). */
  mutableContent?: boolean;
  /** iOS only: the app-icon badge number to display (APNs `aps.badge`). Set to
      the recipient's total unread count so the home-screen icon reflects "you
      have messages" even while the app is closed. 0 clears it. Ignored by Web
      Push. */
  badge?: number;
  /** iOS: the notification category (APNs `aps.category`), which picks the
      actions the app registered for it. Defaults to `kind` for 'call' /
      'message'; set it for a category with no `kind` of its own ('poke' →
      a Poke back action). An app that never registered the category shows
      no actions — nothing breaks. Not sent to FCM (Android keys off `data`). */
  category?: 'poke';
  /** iOS only: the APNs `apns-collapse-id` header (at most 64 bytes; a
      longer one isn't sent). Notifications with the same collapse id show
      as ONE entry on the device, a later one replacing the earlier (it can
      still alert, with a banner and sound, as it replaces it). Message
      pushes set it to the message's id, so a second delivery of the same
      message doesn't stack a second entry: Apple delivering a stored push
      twice, or two of the user's tokens reaching the same app. Ignored by
      Web Push (whose service worker replaces by `tag`) and FCM. */
  collapseId?: string;
}

type WebPushSub = typeof schema.pushSubscriptions.$inferSelect;

/** `data` keys only the native notification extensions use: the E2EE
 *  caption's ciphertext and the encrypted thumbnail's address. */
const NATIVE_ONLY_DATA_KEYS = ['e2ee', 'e2eeImageUrl'] as const;

/**
 * The Web Push body: the payload as JSON, minus what only the native apps can
 * use. The service worker holds no E2EE key, so the ciphertext (up to 3300
 * characters) and the encrypted thumbnail's address are dead weight there —
 * and a Web Push record is capped near 4 KB, which the ciphertext alone
 * nearly fills. Exported for tests.
 */
export function webPushBody(payload: PushPayload): string {
  const data = payload.data;
  if (!data || !NATIVE_ONLY_DATA_KEYS.some((k) => k in data)) return JSON.stringify(payload);
  const kept: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (!(NATIVE_ONLY_DATA_KEYS as readonly string[]).includes(k)) kept[k] = v;
  }
  return JSON.stringify({ ...payload, data: kept });
}

/** How long one Web Push may take from start to finish. Push services answer in
    well under a second. */
const WEB_PUSH_TIMEOUT_MS = 10_000;

/** After this many slow moments in a row, sends that took longer than
    WEB_PUSH_SLOW_MS, answered or not, an endpoint is passed over for
    WEB_PUSH_REST_MS. A send holds one of a fan-out's places while it lasts,
    and anyone can register endpoints that take their time. (Less than a name
    that is never answered takes, more than Docker's name server needs while
    the first of the host's own is down: see lib/resolveHost.ts.) */
const WEB_PUSH_SLOW_MS = 4_700;
const WEB_PUSH_SLOW_MOMENTS = 3;
const WEB_PUSH_REST_MS = 5 * 60_000;
/** Where the browsers' own push services are. Those answer: when they seem
    slow it is our own line, and a rest would only lose notifications. */
const PUSH_SERVICES =
  /^https:\/\/(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)\//;
const slow = new Map<string, { inARow: number; at: number }>();
const SLOW_MAX = 10_000;

/** `started` and `ended` as performance.now() has them. */
function noteSendTook(sub: WebPushSub, started: number, ended: number): void {
  if (PUSH_SERVICES.test(sub.endpoint)) return;
  if (ended - started <= WEB_PUSH_SLOW_MS) {
    slow.delete(sub.endpoint);
    return;
  }
  const before = slow.get(sub.endpoint);
  // Several sends at once run into the same slow moment. It counts once.
  if (before && started < before.at) return;
  const inARow = (before?.inARow ?? 0) + 1;
  if (slow.size >= SLOW_MAX) slow.clear();
  slow.set(sub.endpoint, { inARow, at: ended });
  if (inARow === WEB_PUSH_SLOW_MOMENTS) {
    log.warn('push: an endpoint keeps being slow, passing it over for a while', {
      id: sub.id.toString(),
    });
  }
}

function resting(endpoint: string): boolean {
  const s = slow.get(endpoint);
  if (!s || s.inARow < WEB_PUSH_SLOW_MOMENTS) return false;
  if (performance.now() - s.at < WEB_PUSH_REST_MS) return true;
  // One more try; another slow one puts it back to rest.
  s.inARow = WEB_PUSH_SLOW_MOMENTS - 1;
  return false;
}

/**
 * Deliver one Web Push to one subscription. Returns true on success. Prunes
 * the row on 404/410 (subscription gone) and bumps lastUsedAt on success
 * (fire-and-forget). Shared by the single-user and bulk fan-out paths so the
 * prune/bump semantics can't drift between them. Never throws.
 *
 * The endpoint is whatever the subscriber sent, so it goes through postPublic
 * (lib/publicPost.ts) rather than web-push's own request, which had no time
 * limit and would connect to an internal address.
 */
async function sendWebPushOne(sub: WebPushSub, body: string): Promise<boolean> {
  if (resting(sub.endpoint)) return false;
  let status: number | null = null;
  let problem = 'unknown';
  const started = performance.now();
  try {
    const request = webpush.generateRequestDetails(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      body,
    );
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) {
      // fetch works the length out itself.
      if (name.toLowerCase() !== 'content-length') headers[name] = String(value);
    }
    status = await postPublic(request.endpoint, {
      headers,
      body: request.body,
      timeoutMs: WEB_PUSH_TIMEOUT_MS,
    });
  } catch (err) {
    problem = err instanceof Error ? err.name : 'unknown';
  }
  noteSendTook(sub, started, performance.now());
  if (status !== null && status >= 200 && status < 300) {
    void db
      .update(schema.pushSubscriptions)
      .set({ lastUsedAt: new Date() })
      .where(eq(schema.pushSubscriptions.endpoint, sub.endpoint))
      .catch(() => undefined);
    return true;
  }
  // 404 / 410 = subscription gone (uninstalled, expired, revoked).
  if (status === 404 || status === 410) {
    void deleteByEndpoint(sub.endpoint).catch(() => undefined);
  }
  // The row, not the endpoint: that address is all it takes to reach the
  // browser's push service about it.
  log.warn('push: a web push was not delivered', { id: sub.id.toString(), status: status ?? problem });
  return false;
}

/** Send to these subscriptions, a bounded number at a time. How many got it.
    Never throws. */
async function sendWebPushes(
  sends: () => Promise<Array<{ sub: WebPushSub; body: string }>>,
): Promise<number> {
  try {
    let delivered = 0;
    const tasks = (await sends()).map(({ sub, body }) => async () => {
      if (await sendWebPushOne(sub, body)) delivered++;
    });
    await runBounded(tasks, PUSH_FANOUT_CONCURRENCY);
    return delivered;
  } catch (err) {
    log.warn('push: the web push leg failed', { err: (err as Error).message });
    return 0;
  }
}

/** True when NO push transport (Web Push / APNs / FCM) is configured. */
function noTransportConfigured(): boolean {
  return (
    !configured &&
    env.APNS_KEY_P8 === undefined &&
    env.APNS_KEY_P8_FILE === undefined &&
    env.FCM_PROJECT_ID === undefined
  );
}

/**
 * Web Push subscriptions for many users in ONE query, grouped by user id
 * (string key). The fan-out path uses this to avoid a per-user round-trip.
 */
export async function listSubscriptionsForUsers(
  userIds: bigint[],
): Promise<Map<string, WebPushSub[]>> {
  const byUser = new Map<string, WebPushSub[]>();
  if (userIds.length === 0) return byUser;
  const rows = await db
    .select()
    .from(schema.pushSubscriptions)
    .where(inArray(schema.pushSubscriptions.userId, userIds));
  for (const row of rows) {
    const key = row.userId.toString();
    const arr = byUser.get(key);
    if (arr) arr.push(row);
    else byUser.set(key, [row]);
  }
  return byUser;
}

/**
 * Send a push notification to every subscription belonging to a user.
 * Best-effort: per-subscription failures are logged but don't prevent
 * the others from going through. 410-Gone responses prune the dead
 * subscription. Returns the count of successful sends.
 *
 * No-op (returns 0) if push isn't configured server-side.
 */
export async function sendToUser(
  userId: bigint,
  payload: PushPayload,
  opts?: {
    /** Skip the APNs alert leg (Web Push still delivers). Used for call
        rings when the callee has a PushKit VoIP token — CallKit rings
        natively and a stacked alert banner would double-notify. */
    skipApns?: boolean;
  },
): Promise<number> {
  if (
    !configured &&
    env.APNS_KEY_P8 === undefined &&
    env.APNS_KEY_P8_FILE === undefined &&
    env.FCM_PROJECT_ID === undefined
  ) {
    // No transport configured at all (Web Push / APNs / FCM) — nothing to do.
    return 0;
  }

  let delivered = 0;
  // Web Push runs only when VAPID is configured. Alongside the native legs
  // below, never before them: waited for first, one endpoint that didn't
  // answer kept every phone from being notified.
  const web = configured
    ? sendWebPushes(async () => {
        const body = webPushBody(payload);
        return (await listSubscriptions(userId)).map((sub) => ({ sub, body }));
      })
    : Promise.resolve(0);

  // Native iOS (APNs) — independent of Web Push config/subscriptions, so a
  // server with no VAPID keys still delivers to iOS devices, and vice versa.
  if (!opts?.skipApns) {
    try {
      const { sendToUserApns } = await import('./apns');
      delivered += await sendToUserApns(userId, payload);
    } catch {
      // APNs module/init failure is non-fatal; Web Push (if any) already ran.
    }
  }

  // Native Android (FCM) — independent of Web Push / APNs, like the APNs leg.
  // NOT gated by skipApns: that flag suppresses the duplicate iOS alert when a
  // VoIP/CallKit ring already fired, which is iOS-only — Android has no PushKit
  // equivalent, so an Android call still needs its FCM (high-priority) push.
  try {
    const { sendToUserFcm } = await import('./fcm');
    delivered += await sendToUserFcm(userId, payload);
  } catch {
    // FCM module/init failure is non-fatal.
  }

  return delivered + (await web);
}

/**
 * Fan a push out to MANY users at once, with a per-recipient payload builder
 * (e.g. each gets their own app-icon badge count). Built for large audiences
 * — an @everyone in a big guild — where the naive
 * `Promise.all(users.map(sendToUser))` does 3 token-table queries PER user and
 * opens one unbounded burst of outbound sockets. This instead:
 *   - fetches Web Push / APNs / FCM tokens for the whole set in 3 queries
 *     total (one per transport, grouped by user), and
 *   - bounds the in-flight outbound sends across every transport.
 * Returns the total successful-delivery count. Best-effort throughout.
 *
 * `payloadFor` is called once per (user that has at least one device); keep it
 * cheap and pure — it may be invoked per transport for the same user.
 */
export async function sendToUsers(
  userIds: bigint[],
  payloadFor: (userId: bigint) => PushPayload,
  opts?: { skipApns?: boolean },
): Promise<number> {
  if (userIds.length === 0) return 0;
  if (noTransportConfigured()) return 0;

  let delivered = 0;

  // Web Push — one query, grouped, bounded send, alongside the native legs
  // below and never before them (see sendToUser). Skipped when VAPID isn't set.
  const web = configured
    ? sendWebPushes(async () => {
        const byUser = await listSubscriptionsForUsers(userIds);
        return userIds.flatMap((uid) => {
          const subs = byUser.get(uid.toString());
          if (!subs || subs.length === 0) return [];
          const body = webPushBody(payloadFor(uid));
          return subs.map((sub) => ({ sub, body }));
        });
      })
    : Promise.resolve(0);

  if (!opts?.skipApns) {
    try {
      const { sendToUsersApns } = await import('./apns');
      delivered += await sendToUsersApns(userIds, payloadFor);
    } catch {
      // APNs module/init failure is non-fatal.
    }
  }

  try {
    const { sendToUsersFcm } = await import('./fcm');
    delivered += await sendToUsersFcm(userIds, payloadFor);
  } catch {
    // FCM module/init failure is non-fatal.
  }

  return delivered + (await web);
}
