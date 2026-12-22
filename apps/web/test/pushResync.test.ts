import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { ApiError } from '@zekktris/client';
import {
  detectDeviceLabel,
  DROPPED_LIST_MS,
  forgetWebPush,
  readPushMarker,
  rememberWebPush,
  syncWebPush,
  type MarkerStorage,
  type WebPushEnv,
} from '../src/lib/pushResync';

// The web client sends this browser's push subscription again only when this
// browser turned push on for the same account and a sign-out took its row: at
// a new session here, right after this tab signs the other sessions out, or
// at app start. A row removed from another device stays removed at all of
// them. It must never prompt, never create a subscription, and never surface
// a failure.

const MAC_CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const SUB = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/device-a',
  expirationTime: null,
  keys: { p256dh: 'BPk-p256dh', auth: 'auth-secret' },
};

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

function memoryStorage(): MarkerStorage & { raw: Map<string, string> } {
  const raw = new Map<string, string>();
  return {
    raw,
    getItem: (k) => raw.get(k) ?? null,
    setItem: (k, v) => void raw.set(k, v),
    removeItem: (k) => void raw.delete(k),
  };
}

/**
 * The server's side, as services/push.ts and the routes have it: an endpoint
 * is unique, a POST upserts it for the caller or answers 409 when another
 * account holds it, and the list carries each row's endpoint hash.
 */
class FakeServer {
  rows = new Map<string, { id: string; userId: string }>();
  /** Endpoints a sign-out deleted, per account (dropped_push_endpoints). */
  dropped = new Map<string, Set<string>>();
  private next = 1;

  restFor(userId: string) {
    const subscribePush = vi.fn(async (input: { endpoint: string }) => {
      const row = this.rows.get(input.endpoint);
      if (row && row.userId !== userId) {
        throw new ApiError(409, 'CONFLICT', 'Push subscription is registered to another account');
      }
      const id = row?.id ?? String(this.next++);
      this.rows.set(input.endpoint, { id, userId });
      // The newest registration wins over every account's older claim.
      for (const set of this.dropped.values()) set.delete(input.endpoint);
      return { subscription: { id, label: null, createdAt: new Date(0).toISOString() } };
    });
    const listPushSubscriptions = vi.fn(async () => ({
      subscriptions: [...this.rows]
        .filter(([, r]) => r.userId === userId)
        .map(([endpoint, r]) => ({
          id: r.id,
          label: null,
          createdAt: new Date(0).toISOString(),
          lastUsedAt: new Date(0).toISOString(),
          endpointHash: sha(endpoint),
        })),
      droppedEndpointHashes: [...(this.dropped.get(userId) ?? [])].map(sha),
    }));
    return { subscribePush, listPushSubscriptions } as unknown as {
      subscribePush: typeof subscribePush;
      listPushSubscriptions: typeof listPushSubscriptions;
    } & Parameters<typeof syncWebPush>[0];
  }

  /** "Remove" in the device list, from any device. Never remembered as dropped. */
  removeEndpoint(endpoint: string) {
    this.rows.delete(endpoint);
    for (const set of this.dropped.values()) set.delete(endpoint);
  }

  /** A password reset, or the session that registered them signing out. */
  signOut(userId: string) {
    for (const [endpoint, r] of this.rows) if (r.userId === userId) this.dropFor(userId, endpoint);
  }

  /** The dropped entries' time is up (60 days). */
  purgeDropped() {
    this.dropped.clear();
  }

  /** A sign-out deleting the account's row for `endpoint`, remembered as dropped. */
  dropFor(userId: string, endpoint: string) {
    this.rows.delete(endpoint);
    const set = this.dropped.get(userId) ?? new Set<string>();
    set.add(endpoint);
    this.dropped.set(userId, set);
  }
}

/** One browser profile, with a fake push subscription and storage. */
function browser(over: Partial<WebPushEnv> = {}) {
  let sub: PushSubscriptionJSON | null = SUB;
  const unsubscribe = vi.fn(async () => {
    sub = null;
  });
  const storage = memoryStorage();
  const env: WebPushEnv = {
    permission: () => 'granted',
    subscription: async () => sub,
    unsubscribe,
    label: () => 'Mac · Chrome',
    storage,
    ...over,
  };
  return { env, storage, unsubscribe, hasSubscription: () => sub !== null };
}

/** A REST stand-in for the error cases. */
function failingRest(err: unknown) {
  return {
    subscribePush: vi.fn(async () => {
      throw err;
    }),
    listPushSubscriptions: vi.fn(async () => {
      throw err;
    }),
  } as unknown as {
    subscribePush: ReturnType<typeof vi.fn>;
    listPushSubscriptions: ReturnType<typeof vi.fn>;
  } & Parameters<typeof syncWebPush>[0];
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('when a new session begins in this browser', () => {
  it('sends the subscription this browser turned on for this account, as the toggle does', async () => {
    const server = new FakeServer();
    const w = browser();
    rememberWebPush('A', SUB.endpoint, w.storage);
    server.dropFor('A', SUB.endpoint); // signed out here
    const rest = server.restFor('A');

    await syncWebPush(rest, 'A', 'signed-in', w.env);

    expect(rest.subscribePush).toHaveBeenCalledTimes(1);
    expect(rest.subscribePush).toHaveBeenCalledWith({
      endpoint: SUB.endpoint,
      keys: { p256dh: SUB.keys.p256dh, auth: SUB.keys.auth },
      label: 'Mac · Chrome',
    });
    expect(server.rows.get(SUB.endpoint)?.userId).toBe('A');
  });

  it('binds a row that is still there to the new session (its old one ended without taking it)', async () => {
    const server = new FakeServer();
    const w = browser();
    await server.restFor('A').subscribePush({ endpoint: SUB.endpoint } as never);
    rememberWebPush('A', SUB.endpoint, w.storage);
    const rest = server.restFor('A');

    await syncWebPush(rest, 'A', 'signed-in', w.env);

    expect(rest.subscribePush).toHaveBeenCalledTimes(1);
  });

  it('keeps a Remove made elsewhere, though this browser was signed out from there right after', async () => {
    const server = new FakeServer();
    const w = browser();
    await server.restFor('A').subscribePush({ endpoint: SUB.endpoint } as never);
    rememberWebPush('A', SUB.endpoint, w.storage);
    // From a phone: Remove on this browser's push, then sign its session out.
    // No tab here ran in between, so none saw the Remove.
    server.removeEndpoint(SUB.endpoint);
    server.signOut('A');

    const rest = server.restFor('A');
    await syncWebPush(rest, 'A', 'signed-in', w.env);

    expect(rest.subscribePush).not.toHaveBeenCalled();
    expect(readPushMarker(w.storage)).toBeNull();
    expect(w.unsubscribe).toHaveBeenCalledTimes(1);
    expect(server.rows.has(SUB.endpoint)).toBe(false);
  });

  it('after so long that the server no longer lists the sign-out, sends', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const server = new FakeServer();
      const w = browser();
      await server.restFor('A').subscribePush({ endpoint: SUB.endpoint } as never);
      rememberWebPush('A', SUB.endpoint, w.storage);
      server.signOut('A');
      vi.setSystemTime(Date.now() + DROPPED_LIST_MS + 6 * 24 * 60 * 60_000);
      server.purgeDropped();

      const rest = server.restFor('A');
      await syncWebPush(rest, 'A', 'signed-in', w.env);

      expect(rest.subscribePush).toHaveBeenCalledTimes(1);
      expect(server.rows.get(SUB.endpoint)?.userId).toBe('A');
      // Seen again now: a Remove from here on is told apart once more.
      server.removeEndpoint(SUB.endpoint);
      await syncWebPush(server.restFor('A'), 'A', 'signed-in', w.env);
      expect(readPushMarker(w.storage)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('never signs another account on this browser up for push (shared computer)', async () => {
    const server = new FakeServer();
    const w = browser();
    // A turned push on here, then A's row went (A signed out here, or a
    // password reset elsewhere).
    await server.restFor('A').subscribePush({ endpoint: SUB.endpoint } as never);
    rememberWebPush('A', SUB.endpoint, w.storage);
    server.signOut('A');

    // B signs in on the same browser and never turned push on.
    const b = server.restFor('B');
    await syncWebPush(b, 'B', 'signed-in', w.env);
    await syncWebPush(b, 'B', 'app-start', w.env);
    expect(b.subscribePush).not.toHaveBeenCalled();
    expect(server.rows.has(SUB.endpoint)).toBe(false);
    expect(w.unsubscribe).not.toHaveBeenCalled();

    // A signs in again and gets push back.
    await syncWebPush(server.restFor('A'), 'A', 'signed-in', w.env);
    expect(server.rows.get(SUB.endpoint)?.userId).toBe('A');
  });

  it('sends nothing when the browser’s subscription isn’t the one push was turned on with', async () => {
    const server = new FakeServer();
    const w = browser();
    rememberWebPush('A', 'https://fcm.googleapis.com/fcm/send/older', w.storage);
    const rest = server.restFor('A');

    await syncWebPush(rest, 'A', 'signed-in', w.env);

    expect(rest.subscribePush).not.toHaveBeenCalled();
    expect(server.rows.size).toBe(0);
  });

  it('adopts a subscription the server already lists for this account (turned on before the marker), and binds it here', async () => {
    const server = new FakeServer();
    await server.restFor('A').subscribePush({ endpoint: SUB.endpoint } as never);
    const w = browser();
    const rest = server.restFor('A');

    await syncWebPush(rest, 'A', 'signed-in', w.env);

    expect(readPushMarker(w.storage)).toMatchObject({ userId: 'A', endpoint: SUB.endpoint });
    // Sent again so the row belongs to this new session, as on every later
    // sign-in here.
    expect(rest.subscribePush).toHaveBeenCalledTimes(1);
    expect(server.rows.get(SUB.endpoint)?.userId).toBe('A');
  });

  it('does nothing without a marker when the server doesn’t list the subscription', async () => {
    const server = new FakeServer();
    const w = browser();
    const rest = server.restFor('A');

    await syncWebPush(rest, 'A', 'signed-in', w.env);

    expect(rest.subscribePush).not.toHaveBeenCalled();
    expect(readPushMarker(w.storage)).toBeNull();
    expect(w.unsubscribe).not.toHaveBeenCalled();
  });
});

describe('a subscription turned on before the marker, whose row a sign-out deleted', () => {
  it('is taken back at the next sign-in here: sent, then marked', async () => {
    const server = new FakeServer();
    server.rows.set(SUB.endpoint, { id: '7', userId: 'A' });
    server.dropFor('A', SUB.endpoint); // e.g. "sign out everywhere else" elsewhere
    const w = browser(); // no marker: push was turned on by an older web app
    const rest = server.restFor('A');

    await syncWebPush(rest, 'A', 'signed-in', w.env);

    expect(rest.subscribePush).toHaveBeenCalledTimes(1);
    expect(server.rows.get(SUB.endpoint)?.userId).toBe('A');
    expect(readPushMarker(w.storage)).toMatchObject({ userId: 'A', endpoint: SUB.endpoint });
    expect(server.dropped.get('A')?.size).toBe(0);
  });

  it('is taken back right after this tab signed the others out (its own old row went too)', async () => {
    const server = new FakeServer();
    server.dropFor('A', SUB.endpoint);
    const w = browser();
    const rest = server.restFor('A');

    await syncWebPush(rest, 'A', 'revoked-others', w.env);

    expect(rest.subscribePush).toHaveBeenCalledTimes(1);
    expect(readPushMarker(w.storage)).toMatchObject({ userId: 'A', endpoint: SUB.endpoint });
  });

  it('is taken back at app start too (the re-send after this tab signed the others out was lost)', async () => {
    const server = new FakeServer();
    server.dropFor('A', SUB.endpoint);
    const w = browser();
    const rest = server.restFor('A');

    await syncWebPush(rest, 'A', 'app-start', w.env);

    expect(rest.subscribePush).toHaveBeenCalledTimes(1);
    expect(server.rows.get(SUB.endpoint)?.userId).toBe('A');
    expect(readPushMarker(w.storage)).toMatchObject({ userId: 'A', endpoint: SUB.endpoint });
    expect(w.unsubscribe).not.toHaveBeenCalled();
  });

  it('is never taken by another account, nor while signing out', async () => {
    const server = new FakeServer();
    server.dropFor('A', SUB.endpoint);

    for (const moment of ['signed-in', 'revoked-others', 'app-start'] as const) {
      const other = browser();
      const restB = server.restFor('B');
      await syncWebPush(restB, 'B', moment, other.env);
      expect(restB.subscribePush).not.toHaveBeenCalled();
      expect(readPushMarker(other.storage)).toBeNull();
    }
  });

  it('is not taken back by an account whose claim a later registration here replaced (shared computer)', async () => {
    const server = new FakeServer();
    const w = browser();
    // A turned push on here with an older web app (no marker); then signing
    // A's other sessions out dropped it.
    server.dropFor('A', SUB.endpoint);
    // B signs in here and turns push on: the same endpoint, now B's.
    await server.restFor('B').subscribePush({ endpoint: SUB.endpoint } as never);
    rememberWebPush('B', SUB.endpoint, w.storage);
    // B signs out here: B's row goes, B's marker stays.
    server.dropFor('B', SUB.endpoint);

    // A signs in here again: B's registration replaced A's claim.
    const restA = server.restFor('A');
    await syncWebPush(restA, 'A', 'signed-in', w.env);
    expect(restA.subscribePush).not.toHaveBeenCalled();
    expect(readPushMarker(w.storage)).toMatchObject({ userId: 'B', endpoint: SUB.endpoint });

    // B signs in here again and gets push back.
    const restB = server.restFor('B');
    await syncWebPush(restB, 'B', 'signed-in', w.env);
    expect(restB.subscribePush).toHaveBeenCalledTimes(1);
    expect(server.rows.get(SUB.endpoint)?.userId).toBe('B');
  });

  it('only for this browser’s own endpoint', async () => {
    const server = new FakeServer();
    server.dropFor('A', 'https://fcm.googleapis.com/fcm/send/some-other-device');
    const w = browser();
    const rest = server.restFor('A');

    await syncWebPush(rest, 'A', 'signed-in', w.env);

    expect(rest.subscribePush).not.toHaveBeenCalled();
    expect(readPushMarker(w.storage)).toBeNull();
  });

  it('keeps another account’s marker when that account holds the endpoint now (409)', async () => {
    const server = new FakeServer();
    server.dropFor('A', SUB.endpoint);
    server.rows.set(SUB.endpoint, { id: '9', userId: 'B' });
    const w = browser();
    rememberWebPush('B', SUB.endpoint, w.storage);
    const rest = server.restFor('A');

    await syncWebPush(rest, 'A', 'signed-in', w.env);

    expect(rest.subscribePush).toHaveBeenCalledTimes(1); // refused with a 409, silently
    expect(server.rows.get(SUB.endpoint)?.userId).toBe('B');
    expect(readPushMarker(w.storage)).toMatchObject({ userId: 'B', endpoint: SUB.endpoint });
  });

  it('a server that predates the dropped list: nothing without the marker, sent with it when a session begins', async () => {
    const rest = {
      subscribePush: vi.fn(async () => ({
        subscription: { id: '1', label: null, createdAt: new Date(0).toISOString() },
      })),
      listPushSubscriptions: vi.fn(async () => ({ subscriptions: [] })),
    } as unknown as Parameters<typeof syncWebPush>[0];
    await syncWebPush(rest, 'A', 'signed-in', browser().env);
    expect(rest.subscribePush).not.toHaveBeenCalled();

    const w = browser();
    rememberWebPush('A', SUB.endpoint, w.storage);
    await syncWebPush(rest, 'A', 'signed-in', w.env);
    await syncWebPush(rest, 'A', 'revoked-others', w.env);
    expect(rest.subscribePush).toHaveBeenCalledTimes(2);
    expect(w.unsubscribe).not.toHaveBeenCalled();
  });
});

describe('at app start with a stored session', () => {
  it('sends nothing while the row is there', async () => {
    const server = new FakeServer();
    const w = browser();
    rememberWebPush('A', SUB.endpoint, w.storage);
    const rest = server.restFor('A');
    await rest.subscribePush({ endpoint: SUB.endpoint } as never);
    rest.subscribePush.mockClear();

    await syncWebPush(rest, 'A', 'app-start', w.env);

    expect(rest.subscribePush).not.toHaveBeenCalled();
    expect(w.unsubscribe).not.toHaveBeenCalled();
    expect(readPushMarker(w.storage)).toMatchObject({ userId: 'A', endpoint: SUB.endpoint });
  });

  it('keeps a Remove from another device: drops the marker and unsubscribes, and no later sign-in sends it', async () => {
    const server = new FakeServer();
    const w = browser();
    // Push turned on in browser W, which stays signed in.
    await server.restFor('A').subscribePush({ endpoint: SUB.endpoint } as never);
    rememberWebPush('A', SUB.endpoint, w.storage);

    // From a phone: Settings -> Your devices -> Remove on W's row.
    server.removeEndpoint(SUB.endpoint);

    // W's tab loads again.
    const rest = server.restFor('A');
    await syncWebPush(rest, 'A', 'app-start', w.env);
    expect(rest.subscribePush).not.toHaveBeenCalled();
    expect(w.unsubscribe).toHaveBeenCalledTimes(1);
    expect(w.hasSubscription()).toBe(false);
    expect(readPushMarker(w.storage)).toBeNull();
    expect(server.rows.has(SUB.endpoint)).toBe(false);

    // Even if the browser still reported the old subscription, a later
    // sign-in here has no marker to send it under.
    const stale = browser({ storage: w.storage });
    await syncWebPush(rest, 'A', 'signed-in', stale.env);
    expect(rest.subscribePush).not.toHaveBeenCalled();
    expect(server.rows.has(SUB.endpoint)).toBe(false);
  });

  it('sends again when its own row went with the other sessions, which is no Remove', async () => {
    const server = new FakeServer();
    const w = browser();
    rememberWebPush('A', SUB.endpoint, w.storage);
    // Its row was from before rows were bound, so this tab's own "sign out
    // everywhere else" deleted it, and the re-send right after was lost.
    server.dropFor('A', SUB.endpoint);
    const rest = server.restFor('A');

    await syncWebPush(rest, 'A', 'app-start', w.env);

    expect(rest.subscribePush).toHaveBeenCalledTimes(1);
    expect(server.rows.get(SUB.endpoint)?.userId).toBe('A');
    expect(w.unsubscribe).not.toHaveBeenCalled();
    expect(readPushMarker(w.storage)).toMatchObject({ userId: 'A', endpoint: SUB.endpoint });
  });

  it('adopts a subscription the server lists for this account when there is no marker', async () => {
    const server = new FakeServer();
    await server.restFor('A').subscribePush({ endpoint: SUB.endpoint } as never);
    const w = browser();
    const rest = server.restFor('A');

    await syncWebPush(rest, 'A', 'app-start', w.env);

    expect(readPushMarker(w.storage)).toMatchObject({ userId: 'A', endpoint: SUB.endpoint });
    expect(rest.subscribePush).not.toHaveBeenCalled();
    expect(w.unsubscribe).not.toHaveBeenCalled();
  });

  it('leaves another account’s marker alone unless this account holds the endpoint', async () => {
    const server = new FakeServer();
    const w = browser();
    rememberWebPush('A', SUB.endpoint, w.storage);

    // B signed in here; the endpoint isn't B's.
    await syncWebPush(server.restFor('B'), 'B', 'app-start', w.env);
    expect(readPushMarker(w.storage)).toMatchObject({ userId: 'A', endpoint: SUB.endpoint });
    expect(w.unsubscribe).not.toHaveBeenCalled();

    // B turned push on here before the marker existed, so B holds it: B's.
    await server.restFor('B').subscribePush({ endpoint: SUB.endpoint } as never);
    await syncWebPush(server.restFor('B'), 'B', 'app-start', w.env);
    expect(readPushMarker(w.storage)).toMatchObject({ userId: 'B', endpoint: SUB.endpoint });
  });

  it('changes nothing when the list can’t be fetched', async () => {
    const w = browser();
    rememberWebPush('A', SUB.endpoint, w.storage);
    const rest = failingRest(new ApiError(0, 'NETWORK', "Can't reach the server."));

    await expect(syncWebPush(rest, 'A', 'app-start', w.env)).resolves.toBeUndefined();

    expect(w.unsubscribe).not.toHaveBeenCalled();
    expect(readPushMarker(w.storage)).toMatchObject({ userId: 'A', endpoint: SUB.endpoint });
  });
});

// Signing out sends its request at once. It used to look at the device list
// first, and an answer on its way could leave the session alive on the server.
describe('signing out and back in here', () => {
  it('brings push back', async () => {
    const server = new FakeServer();
    const w = browser();
    await server.restFor('A').subscribePush({ endpoint: SUB.endpoint } as never);
    rememberWebPush('A', SUB.endpoint, w.storage);

    // Signing out takes the row (it was bound to that session) ...
    server.signOut('A');
    // ... and the next sign-in here sends it again.
    await syncWebPush(server.restFor('A'), 'A', 'signed-in', w.env);
    expect(server.rows.get(SUB.endpoint)?.userId).toBe('A');
  });

  it('keeps a Remove made from another device while this tab stayed open', async () => {
    const server = new FakeServer();
    const w = browser();
    await server.restFor('A').subscribePush({ endpoint: SUB.endpoint } as never);
    rememberWebPush('A', SUB.endpoint, w.storage);

    server.removeEndpoint(SUB.endpoint); // Remove, from a phone
    server.signOut('A'); // finds no row to drop

    const rest = server.restFor('A');
    await syncWebPush(rest, 'A', 'signed-in', w.env);
    expect(rest.subscribePush).not.toHaveBeenCalled();
    expect(server.rows.has(SUB.endpoint)).toBe(false);
    expect(readPushMarker(w.storage)).toBeNull();
    expect(w.unsubscribe).toHaveBeenCalledTimes(1);
  });
});

describe('right after this tab signs the other sessions out', () => {
  it('sends the subscription back when its row went with them', async () => {
    const server = new FakeServer();
    const w = browser();
    rememberWebPush('A', SUB.endpoint, w.storage);
    server.dropFor('A', SUB.endpoint); // from before rows were bound
    const rest = server.restFor('A');

    await syncWebPush(rest, 'A', 'revoked-others', w.env);

    expect(rest.subscribePush).toHaveBeenCalledTimes(1);
    expect(server.rows.get(SUB.endpoint)?.userId).toBe('A');
  });

  it('keeps a Remove made from another device while this tab stayed open', async () => {
    const server = new FakeServer();
    const w = browser();
    await server.restFor('A').subscribePush({ endpoint: SUB.endpoint } as never);
    rememberWebPush('A', SUB.endpoint, w.storage);
    server.removeEndpoint(SUB.endpoint);

    const rest = server.restFor('A');
    await syncWebPush(rest, 'A', 'revoked-others', w.env);

    expect(rest.subscribePush).not.toHaveBeenCalled();
    expect(readPushMarker(w.storage)).toBeNull();
    expect(w.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('leaves its own row alone when that stayed', async () => {
    const server = new FakeServer();
    const w = browser();
    await server.restFor('A').subscribePush({ endpoint: SUB.endpoint } as never);
    rememberWebPush('A', SUB.endpoint, w.storage);
    const rest = server.restFor('A');

    await syncWebPush(rest, 'A', 'revoked-others', w.env);

    expect(rest.subscribePush).not.toHaveBeenCalled();
    expect(w.unsubscribe).not.toHaveBeenCalled();
    expect(readPushMarker(w.storage)).toMatchObject({ userId: 'A', endpoint: SUB.endpoint });
  });

  it('otherwise only asks whether this account still lists or dropped it, and sends nothing', async () => {
    // Without a marker the tab asks: its own row, from before rows were bound,
    // went with the others if push was turned on here by an older web app.
    const server = new FakeServer();
    for (const marker of [null, { userId: 'B', endpoint: SUB.endpoint }]) {
      const w = browser();
      if (marker) rememberWebPush(marker.userId, marker.endpoint, w.storage);
      const rest = server.restFor('A');
      await syncWebPush(rest, 'A', 'revoked-others', w.env);
      expect(rest.subscribePush).not.toHaveBeenCalled();
      expect(rest.listPushSubscriptions).toHaveBeenCalledTimes(1);
      if (marker) expect(readPushMarker(w.storage)).toMatchObject(marker);
      else expect(readPushMarker(w.storage)).toBeNull();
    }
  });
});

describe('never prompts, never subscribes, never surfaces a failure', () => {
  it('does nothing without notification permission', async () => {
    for (const permission of ['default', 'denied', null] as const) {
      const server = new FakeServer();
      const subscription = vi.fn(async () => SUB);
      const w = browser({ permission: () => permission, subscription });
      rememberWebPush('A', SUB.endpoint, w.storage);
      const rest = server.restFor('A');
      for (const moment of ['signed-in', 'revoked-others', 'app-start'] as const) {
        await syncWebPush(rest, 'A', moment, w.env);
      }
      expect(rest.subscribePush).not.toHaveBeenCalled();
      expect(rest.listPushSubscriptions).not.toHaveBeenCalled();
      expect(subscription).not.toHaveBeenCalled();
    }
  });

  it('does nothing when this browser has no subscription (or an incomplete one)', async () => {
    const incomplete = [
      null,
      { endpoint: SUB.endpoint },
      { endpoint: SUB.endpoint, keys: { p256dh: 'x' } },
      { keys: SUB.keys },
    ];
    for (const sub of incomplete) {
      const server = new FakeServer();
      const w = browser({ subscription: async () => sub as PushSubscriptionJSON | null });
      rememberWebPush('A', SUB.endpoint, w.storage);
      const rest = server.restFor('A');
      for (const moment of ['signed-in', 'revoked-others', 'app-start'] as const) {
        await syncWebPush(rest, 'A', moment, w.env);
      }
      expect(rest.subscribePush).not.toHaveBeenCalled();
      expect(w.unsubscribe).not.toHaveBeenCalled();
    }
  });

  it('swallows a 409 (another account on this browser holds the endpoint)', async () => {
    const server = new FakeServer();
    const w = browser();
    rememberWebPush('A', SUB.endpoint, w.storage);
    server.dropFor('A', SUB.endpoint);
    server.rows.set(SUB.endpoint, { id: '9', userId: 'B' });
    const rest = server.restFor('A');
    await expect(syncWebPush(rest, 'A', 'signed-in', w.env)).resolves.toBeUndefined();
    expect(rest.subscribePush).toHaveBeenCalledTimes(1);
    expect(readPushMarker(w.storage)).toMatchObject({ userId: 'A', endpoint: SUB.endpoint });
  });

  it('swallows network errors, a 503 and a failing browser API', async () => {
    const w = browser();
    rememberWebPush('A', SUB.endpoint, w.storage);
    const offline = failingRest(new ApiError(0, 'NETWORK', "Can't reach the server."));
    await expect(syncWebPush(offline, 'A', 'signed-in', w.env)).resolves.toBeUndefined();
    const pushOff = failingRest(
      new ApiError(503, 'SERVICE_UNAVAILABLE', 'Push notifications are not configured'),
    );
    await expect(syncWebPush(pushOff, 'A', 'revoked-others', w.env)).resolves.toBeUndefined();

    const server = new FakeServer();
    const rest = server.restFor('A');
    const broken = browser({
      subscription: async () => {
        throw new Error('AbortError: push service not available');
      },
    });
    rememberWebPush('A', SUB.endpoint, broken.storage);
    await expect(syncWebPush(rest, 'A', 'signed-in', broken.env)).resolves.toBeUndefined();
    expect(rest.subscribePush).not.toHaveBeenCalled();

    const stuck = browser({
      unsubscribe: async () => {
        throw new Error('InvalidStateError');
      },
    });
    rememberWebPush('A', SUB.endpoint, stuck.storage);
    await expect(syncWebPush(rest, 'A', 'app-start', stuck.env)).resolves.toBeUndefined();
  });
});

describe('the marker', () => {
  it('is set by turning push on, and cleared by turning it off or removing this browser', () => {
    const storage = memoryStorage();
    expect(readPushMarker(storage)).toBeNull();
    rememberWebPush('A', SUB.endpoint, storage);
    expect(readPushMarker(storage)).toMatchObject({ userId: 'A', endpoint: SUB.endpoint });
    rememberWebPush('B', SUB.endpoint, storage);
    expect(readPushMarker(storage)).toMatchObject({ userId: 'B', endpoint: SUB.endpoint });
    forgetWebPush(storage);
    expect(readPushMarker(storage)).toBeNull();
  });

  it('reads a damaged or foreign value as no marker', () => {
    const storage = memoryStorage();
    for (const value of ['not json', 'null', '{}', '{"userId":1,"endpoint":"x"}', '"A"']) {
      storage.raw.set('zekktris.webPush', value);
      expect(readPushMarker(storage)).toBeNull();
    }
  });

  it('never throws where storage is missing or blocked', async () => {
    const blocked: MarkerStorage = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('SecurityError');
      },
    };
    for (const storage of [null, blocked]) {
      expect(() => rememberWebPush('A', SUB.endpoint, storage)).not.toThrow();
      expect(() => forgetWebPush(storage)).not.toThrow();
      expect(readPushMarker(storage)).toBeNull();
      const server = new FakeServer();
      const rest = server.restFor('A');
      await syncWebPush(rest, 'A', 'signed-in', browser({ storage }).env);
      expect(rest.subscribePush).not.toHaveBeenCalled();
    }
  });
});

/** Stand in for a browser: service worker, Push API, Notification, storage. */
function stubBrowser(opts: {
  permission?: NotificationPermission;
  sub?: typeof SUB | null;
  registered?: boolean;
  serviceWorker?: boolean;
}) {
  const requestPermission = vi.fn(async () => 'granted');
  const subscribe = vi.fn();
  const register = vi.fn();
  const unsubscribe = vi.fn(async () => true);
  const getSubscription = vi.fn(async () =>
    opts.sub === null ? null : { toJSON: () => opts.sub ?? SUB, unsubscribe },
  );
  const getRegistration = vi.fn(async () =>
    opts.registered === false ? undefined : { pushManager: { getSubscription, subscribe } },
  );
  const Notification = { permission: opts.permission ?? 'granted', requestPermission };
  const localStorage = memoryStorage();
  vi.stubGlobal('Notification', Notification);
  vi.stubGlobal('window', { PushManager: function PushManager() {}, Notification, localStorage });
  vi.stubGlobal('navigator', {
    userAgent: MAC_CHROME,
    ...(opts.serviceWorker === false ? {} : { serviceWorker: { getRegistration, register } }),
  });
  return { requestPermission, subscribe, register, unsubscribe, getRegistration, getSubscription, localStorage };
}

describe('syncWebPush in a browser', () => {
  it('reads the existing subscription and never prompts, registers or subscribes', async () => {
    const b = stubBrowser({});
    rememberWebPush('A', SUB.endpoint);
    expect(b.localStorage.raw.size).toBe(1);
    const server = new FakeServer();
    server.dropFor('A', SUB.endpoint);
    const rest = server.restFor('A');
    await syncWebPush(rest, 'A', 'signed-in');
    expect(rest.subscribePush).toHaveBeenCalledWith({
      endpoint: SUB.endpoint,
      keys: { p256dh: SUB.keys.p256dh, auth: SUB.keys.auth },
      label: 'Mac · Chrome',
    });
    expect(b.requestPermission).not.toHaveBeenCalled();
    expect(b.register).not.toHaveBeenCalled();
    expect(b.subscribe).not.toHaveBeenCalled();
  });

  it('unsubscribes the browser when its row was removed from another device', async () => {
    const b = stubBrowser({});
    rememberWebPush('A', SUB.endpoint);
    await syncWebPush(new FakeServer().restFor('A'), 'A', 'app-start');
    expect(b.unsubscribe).toHaveBeenCalledTimes(1);
    expect(readPushMarker()).toBeNull();
    expect(b.subscribe).not.toHaveBeenCalled();
  });

  it('does nothing before permission is granted, without asking for it', async () => {
    const b = stubBrowser({ permission: 'default' });
    rememberWebPush('A', SUB.endpoint);
    const rest = new FakeServer().restFor('A');
    await syncWebPush(rest, 'A', 'signed-in');
    expect(rest.subscribePush).not.toHaveBeenCalled();
    expect(b.requestPermission).not.toHaveBeenCalled();
    expect(b.getRegistration).not.toHaveBeenCalled();
  });

  it('does nothing when push was never turned on here', async () => {
    const noSub = stubBrowser({ sub: null });
    const rest = new FakeServer().restFor('A');
    await syncWebPush(rest, 'A', 'signed-in');
    expect(rest.subscribePush).not.toHaveBeenCalled();
    expect(noSub.subscribe).not.toHaveBeenCalled();
    vi.unstubAllGlobals();

    const noWorker = stubBrowser({ registered: false });
    await syncWebPush(rest, 'A', 'app-start');
    expect(rest.subscribePush).not.toHaveBeenCalled();
    expect(noWorker.register).not.toHaveBeenCalled();
  });

  it('does nothing where there is no service worker (some webviews, desktop shells)', async () => {
    stubBrowser({ serviceWorker: false });
    rememberWebPush('A', SUB.endpoint);
    const rest = new FakeServer().restFor('A');
    await syncWebPush(rest, 'A', 'signed-in');
    expect(rest.subscribePush).not.toHaveBeenCalled();
  });

  it('does nothing outside a browser', async () => {
    // No window, Notification or service worker at all (plain Node).
    vi.stubGlobal('window', undefined);
    vi.stubGlobal('Notification', undefined);
    const rest = new FakeServer().restFor('A');
    await syncWebPush(rest, 'A', 'signed-in');
    expect(rest.subscribePush).not.toHaveBeenCalled();
  });
});

describe('detectDeviceLabel', () => {
  it('names the device and browser', () => {
    expect(detectDeviceLabel(MAC_CHROME)).toBe('Mac · Chrome');
    expect(
      detectDeviceLabel(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('iPhone · Safari');
    expect(
      detectDeviceLabel(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      ),
    ).toBe('Windows · Edge');
    expect(detectDeviceLabel('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0')).toBe(
      'Linux · Firefox',
    );
    expect(detectDeviceLabel('curl/8.0')).toBe('Device · Browser');
  });
});
