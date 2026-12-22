/**
 * Web Push re-sync
 * ----------------
 * The Settings toggle registers this browser's push subscription to the
 * signed-in account, and the server binds the row to the session that
 * registered it. Signing that session out deletes the row. Signing the other
 * sessions out from here (log out everywhere, a password change) and a
 * password reset delete every row of the account, this browser's too. The
 * browser keeps its PushSubscription through all of that, so on its own it
 * would go quiet while the toggle still showed push as on.
 *
 * So this module sends the subscription again, but only one this browser
 * turned on for the same account. The toggle leaves a marker (account id and
 * endpoint) in localStorage when it turns push on, and removes it when push is
 * turned off here or this browser's own row is removed from the device list.
 * Signing out keeps it: the same person signing in again gets push back, and
 * another account signing in on this browser never matches it, so it is never
 * signed up for push it didn't ask for.
 *
 * syncWebPush runs at three moments:
 *  - 'signed-in': a new session began in this tab (sign-in, sign-up, passkey
 *    or device login).
 *  - 'revoked-others': this tab just signed the other sessions out
 *    (registerPushAgain below).
 *  - 'app-start': the page loaded with a session it had stored.
 * Signing out needs nothing: the server remembers a row only when a sign-out
 * really deleted one, so the next sign-in can still tell a Remove apart.
 *
 * Each asks the server what became of this browser's row:
 *  - It is there. The browser gets the marker if it had none (push turned on
 *    before the marker existed keeps its re-sync), and at 'signed-in' sends
 *    again, which binds the row to the new session.
 *  - A sign-out deleted it (one session's, the other sessions', a reset). That
 *    leaves the endpoint for a while among this account's dropped ones, as a
 *    hash and to this account only; a Remove or the push service reporting it
 *    gone never does. The browser takes it back, marker or not: send, then the
 *    marker.
 *  - Neither. With the marker, it was removed from another device or the push
 *    service reported it gone, and that is honored: the marker goes, the
 *    browser is unsubscribed, and the toggle shows push as off. Without one,
 *    push was never turned on here for this account: nothing to do.
 * The dropped list only reaches back so far, and an older server has none. A
 * new session that can't tell a sign-out from a Remove for that reason sends,
 * as signing in again after a long time away is the likelier story.
 *
 * It never asks for permission and never creates a subscription, and its
 * failures are silent.
 */

import type { RestClient } from '@zekktris/client';
import { isNative, registerNativePushAgain } from './native';
import { findOwnPushDevice, pushEndpointHash } from './pushEndpoint';

const MARKER_KEY = 'zekktris.webPush';

/** Which account turned push on in this browser, for which subscription. */
export interface WebPushMarker {
  userId: string;
  endpoint: string;
  /** When the server last had the row, as far as this browser knows (ms since
      the epoch, 0 when unknown). A sign-out after that is still among the
      dropped endpoints for DROPPED_LIST_MS. */
  seenAt: number;
}

/** Where the marker is kept: localStorage, or a fake in tests. */
export type MarkerStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export type WebPushMoment = 'signed-in' | 'revoked-others' | 'app-start';

/** How long the server keeps a dropped endpoint (60 days, services/push.ts
    DROPPED_PUSH_ENDPOINT_TTL_MS), less some room for clocks that disagree. */
export const DROPPED_LIST_MS = 55 * 24 * 60 * 60_000;

/** What syncWebPush reads from and does to the browser (a fake one in tests). */
export interface WebPushEnv {
  /** The notification permission, or null where there is no Web Push. */
  permission(): NotificationPermission | null;
  /** This browser's existing push subscription, or null when it has none. */
  subscription(): Promise<PushSubscriptionJSON | null>;
  /** Drop this browser's push subscription, if it has one. */
  unsubscribe(): Promise<void>;
  /** The device label the Settings toggle sends with it. */
  label(): string;
  /** Null where storage is unavailable (then nothing is ever re-sent). */
  storage: MarkerStorage | null;
}

export function readPushMarker(storage: MarkerStorage | null = localStore()): WebPushMarker | null {
  try {
    const raw = storage?.getItem(MARKER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WebPushMarker> | null;
    if (typeof parsed?.userId !== 'string' || typeof parsed.endpoint !== 'string') return null;
    const seenAt = typeof parsed.seenAt === 'number' ? parsed.seenAt : 0;
    return { userId: parsed.userId, endpoint: parsed.endpoint, seenAt };
  } catch {
    return null;
  }
}

/** Push is on here for `userId`: the Settings toggle just turned it on, or the
    server has the row. */
export function rememberWebPush(
  userId: string,
  endpoint: string,
  storage: MarkerStorage | null = localStore(),
): void {
  const marker: WebPushMarker = { userId, endpoint, seenAt: Date.now() };
  try {
    storage?.setItem(MARKER_KEY, JSON.stringify(marker));
  } catch {
    // Storage full or blocked: the toggle still worked, only the re-sync is lost.
  }
}

/** Push was turned off here, or this browser's row was removed. */
export function forgetWebPush(storage: MarkerStorage | null = localStore()): void {
  try {
    storage?.removeItem(MARKER_KEY);
  } catch {
    // Nothing to do: an unreadable marker never matches anyway.
  }
}

/**
 * After signing the other sessions out with `registersPushAgain`, which told
 * the server to drop this device's registration as well: nothing else brings
 * its notifications back.
 */
export function registerPushAgain(
  rest: Pick<RestClient, 'subscribePush' | 'listPushSubscriptions'>,
  userId: string,
): void {
  if (isNative()) void registerNativePushAgain();
  else void syncWebPush(rest, userId, 'revoked-others');
}

export async function syncWebPush(
  rest: Pick<RestClient, 'subscribePush' | 'listPushSubscriptions'>,
  userId: string,
  moment: WebPushMoment,
  env: WebPushEnv = browserWebPushEnv(),
): Promise<void> {
  try {
    if (env.permission() !== 'granted') return;
    const sub = await env.subscription();
    const endpoint = sub?.endpoint;
    const p256dh = sub?.keys?.p256dh;
    const auth = sub?.keys?.auth;
    if (!endpoint || !p256dh || !auth) return;
    const marker = readPushMarker(env.storage);
    const ours = marker?.userId === userId && marker.endpoint === endpoint;
    // An idempotent upsert, which also binds the row to this session.
    const send = () => rest.subscribePush({ endpoint, keys: { p256dh, auth }, label: env.label() });

    // Is this browser's endpoint registered to this account right now?
    const answer = await rest.listPushSubscriptions();
    const listed = (await findOwnPushDevice(answer.subscriptions, endpoint)) !== undefined;
    if (listed) {
      // Also for a subscription turned on here before the marker existed.
      rememberWebPush(userId, endpoint, env.storage);
      // Bind the row to this new session.
      if (moment === 'signed-in') await send();
      return;
    }
    // Deleted by a sign-out: a Remove or the push service is never listed.
    const dropped = answer.droppedEndpointHashes;
    const signedOut = dropped !== undefined && dropped.includes(await pushEndpointHash(endpoint));
    if (!signedOut) {
      if (!ours) return;
      // The list would show a sign-out since the row was last seen, unless
      // the server is too old to keep one or that was too long ago.
      const unsure =
        dropped === undefined
          ? moment === 'signed-in' || moment === 'revoked-others'
          : moment === 'signed-in' && Date.now() - marker.seenAt > DROPPED_LIST_MS;
      if (!unsure) {
        // Removed from another device, or reported gone: it stays removed.
        forgetWebPush(env.storage);
        await env.unsubscribe();
        return;
      }
    }
    // The marker only once it's registered again: a 409 (another account on
    // this browser holds the endpoint now) leaves any marker as it was.
    await send();
    rememberWebPush(userId, endpoint, env.storage);
  } catch {
    // Silent on purpose: a 409 means another account on this browser holds the
    // endpoint, a 503 that push is off on this server, and a network error
    // leaves things as they were (and never drops the marker).
  }
}

/**
 * The real browser. The native app has no Web Push (it registers APNs/FCM
 * tokens instead, see useNativePush), and neither do browsers or webviews
 * without a service worker and the Push API: those report no permission.
 */
export function browserWebPushEnv(): WebPushEnv {
  const supported =
    !isNative() &&
    typeof window !== 'undefined' &&
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window;
  // getRegistration, not register: this only reads what is already there.
  const current = async (): Promise<PushSubscription | null> => {
    if (!supported) return null;
    const reg = await navigator.serviceWorker.getRegistration();
    return reg ? reg.pushManager.getSubscription() : null;
  };
  return {
    permission: () => (supported ? Notification.permission : null),
    subscription: async () => (await current())?.toJSON() ?? null,
    unsubscribe: async () => {
      await (await current())?.unsubscribe();
    },
    label: () => detectDeviceLabel(),
    storage: localStore(),
  };
}

function localStore(): MarkerStorage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    // Some embedded contexts throw on access.
    return null;
  }
}

/**
 * Build a human-friendly device label from the user agent. The raw UA string
 * is dense and unreadable in a "your devices" list; this produces things like
 * "Mac · Chrome" or "iPhone · Safari". The Settings toggle and the re-sync
 * both send it (the server stores whatever label the last POST carried), so a
 * re-sync never renames a device.
 *
 * UA parsing is famously messy, so this stays simple and best-effort.
 */
export function detectDeviceLabel(ua: string = navigator.userAgent): string {
  // Browser
  let browser = 'Browser';
  if (/Edg\//.test(ua)) browser = 'Edge';
  else if (/OPR\/|Opera/.test(ua)) browser = 'Opera';
  else if (/Firefox\//.test(ua)) browser = 'Firefox';
  else if (/Chrome\//.test(ua)) browser = 'Chrome';
  else if (/Safari\//.test(ua)) browser = 'Safari';

  // Device / OS
  let device = 'Device';
  if (/iPhone/.test(ua)) device = 'iPhone';
  else if (/iPad/.test(ua)) device = 'iPad';
  else if (/Android/.test(ua)) device = 'Android';
  else if (/Mac OS X/.test(ua)) device = 'Mac';
  else if (/Windows/.test(ua)) device = 'Windows';
  else if (/Linux/.test(ua)) device = 'Linux';

  return `${device} · ${browser}`;
}
