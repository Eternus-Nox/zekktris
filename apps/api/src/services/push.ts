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
 *   4. Server stores it (upsert by endpoint).
 *   5. When something pushable happens (mention, DM, friend request),
 *      we look up subscriptions and send via `webpush.sendNotification`.
 *   6. If the gateway returns 410 Gone (subscription expired or
 *      browser revoked), we delete the row.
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

import webpush from 'web-push';
import { eq, inArray } from 'drizzle-orm';
import { db, schema } from '../db';
import { env } from '../env';
import { errors } from '../errors';
import { nextSnowflake } from '../snowflake';
import { runBounded, PUSH_FANOUT_CONCURRENCY } from '../lib/concurrency';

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

interface CreateSubscriptionInput {
  userId: bigint;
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
 */
export async function upsertSubscription(input: CreateSubscriptionInput) {
  const id = nextSnowflake();
  const [row] = await db
    .insert(schema.pushSubscriptions)
    .values({
      id,
      userId: input.userId,
      endpoint: input.endpoint,
      p256dh: input.p256dh,
      auth: input.auth,
      label: input.label ?? null,
    })
    .onConflictDoUpdate({
      target: schema.pushSubscriptions.endpoint,
      set: {
        userId: input.userId,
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
  return row;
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
 * Delete a subscription by its endpoint. Used both by the user-initiated
 * unsubscribe flow and by the send path when the gateway reports the
 * subscription is gone (410).
 */
export async function deleteByEndpoint(endpoint: string): Promise<void> {
  await db
    .delete(schema.pushSubscriptions)
    .where(eq(schema.pushSubscriptions.endpoint, endpoint));
}

/**
 * Delete a subscription belonging to a user, by its row id. Distinct
 * from `deleteByEndpoint` because the settings UI doesn't expose
 * endpoints (those are URLs); it works in terms of the row id.
 */
export async function deleteSubscription(userId: bigint, id: bigint): Promise<void> {
  await db
    .delete(schema.pushSubscriptions)
    .where(eq(schema.pushSubscriptions.id, id));
  // Note: not constraining on userId in the WHERE clause is fine because
  // the route handler already loaded the row to verify ownership before
  // calling this; we don't want a redundant filter that complicates the
  // index plan.
  void userId;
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

/**
 * Deliver one Web Push to one subscription. Returns true on success. Prunes
 * the row on 404/410 (subscription gone) and bumps lastUsedAt on success
 * (fire-and-forget). Shared by the single-user and bulk fan-out paths so the
 * prune/bump semantics can't drift between them.
 */
async function sendWebPushOne(sub: WebPushSub, body: string): Promise<boolean> {
  try {
    await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      body,
    );
    void db
      .update(schema.pushSubscriptions)
      .set({ lastUsedAt: new Date() })
      .where(eq(schema.pushSubscriptions.endpoint, sub.endpoint))
      .catch(() => undefined);
    return true;
  } catch (err) {
    const status = (err as { statusCode?: number }).statusCode;
    // 404 / 410 = subscription gone (uninstalled, expired, revoked).
    if (status === 404 || status === 410) {
      void deleteByEndpoint(sub.endpoint).catch(() => undefined);
    }
    // eslint-disable-next-line no-console
    console.warn(`push send failed (status ${status ?? 'unknown'}):`, sub.endpoint);
    return false;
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
  // Web Push runs only when VAPID is configured; if not, subs is empty and
  // the loop below is a no-op, leaving the APNs leg to do the work.
  const subs = configured ? await listSubscriptions(userId) : [];

  const body = webPushBody(payload);

  // Run in parallel — each push is an outbound HTTPS request; serializing
  // would add 100s of ms per device for a user with multiple subscriptions.
  await Promise.all(
    subs.map(async (sub) => {
      if (await sendWebPushOne(sub, body)) delivered++;
    }),
  );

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

  return delivered;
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

  // Web Push — one query, grouped, bounded send. Skipped when VAPID isn't set
  // (the native legs below still run, mirroring sendToUser).
  if (configured) {
    const byUser = await listSubscriptionsForUsers(userIds);
    if (byUser.size > 0) {
      const tasks: Array<() => Promise<void>> = [];
      for (const uid of userIds) {
        const subs = byUser.get(uid.toString());
        if (!subs || subs.length === 0) continue;
        const body = webPushBody(payloadFor(uid));
        for (const sub of subs) {
          tasks.push(async () => {
            if (await sendWebPushOne(sub, body)) delivered++;
          });
        }
      }
      await runBounded(tasks, PUSH_FANOUT_CONCURRENCY);
    }
  }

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

  return delivered;
}
