import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayClient, RestClient } from '@zekktris/client';

// The test plays the server: it answers on the sockets the client opened.
let sockets: Socket[] = [];
class Socket {
  readyState = 1;
  OPEN = 1;
  sent: Array<{ op: number; d?: Record<string, unknown> }> = [];
  private listeners: Record<string, Array<(ev?: unknown) => void>> = {};
  constructor() {
    sockets.push(this);
  }
  addEventListener(type: string, cb: (ev?: unknown) => void): void {
    (this.listeners[type] ??= []).push(cb);
  }
  send(s: string): void {
    this.sent.push(JSON.parse(s));
  }
  close(code?: number): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.listeners.close?.forEach((cb) => cb({ code }));
  }
  says(frame: unknown): void {
    this.listeners.message?.forEach((cb) => cb({ data: JSON.stringify(frame) }));
  }
  hello(): void {
    this.says({ op: 7, d: { heartbeat_interval: 30_000 } });
  }
  ready(sessionId = 'sess-1', seq = 1): void {
    this.says({ op: 0, t: 'READY', d: { session_id: sessionId }, s: seq });
  }
  /** What the server does with a bad token. */
  refuses(): void {
    this.says({ op: 6, d: false });
    this.close(4004);
  }
  /** The ops and tokens it got, heartbeats aside. */
  asked(): unknown[] {
    return this.sent.filter((f) => f.op === IDENTIFY || f.op === RESUME).map((f) => [f.op, f.d!.token]);
  }
}
const IDENTIFY = 2;
const RESUME = 4;
const last = () => sockets.at(-1)!;
const settle = () => vi.advanceTimersByTimeAsync(0);

/** A token that runs out so many seconds from now. */
function token(name: string, seconds: number): string {
  const part = (v: unknown) => btoa(JSON.stringify(v)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${part({ alg: 'HS256' })}.${part({ name, exp: Math.floor(Date.now() / 1000) + seconds })}.sig`;
}

/** A signed-in tab. `answer` is what the server says when it asks for a new token. */
function tab(first: string, answer: () => Promise<'renewed' | 'over' | 'later'> | 'renewed' | 'over' | 'later') {
  const held = { token: first as string | null };
  const renewToken = vi.fn(async () => answer());
  const client = new GatewayClient({ url: 'ws://test', getToken: () => held.token, renewToken, WebSocket: Socket as unknown as typeof WebSocket });
  const over = vi.fn();
  client.on('INVALID_SESSION' as never, over);
  return { client, held, renewToken, over };
}

beforeEach(() => {
  sockets = [];
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe('a token that has run out', () => {
  it('is renewed before the socket is opened, so that nothing that was missed is lost', async () => {
    const old = token('old', 900);
    const next = () => token('new', 900);
    const t = tab(old, () => ((t.held.token = next()), 'renewed'));
    t.client.start();
    last().hello();
    last().ready();
    expect(last().asked()).toEqual([[IDENTIFY, old]]);

    // The computer sleeps for an hour. The socket is dead when it wakes up.
    vi.setSystemTime(Date.now() + 3_600_000);
    last().close(1006);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(t.renewToken).toHaveBeenCalledTimes(1);
    expect(sockets).toHaveLength(2);
    last().hello();
    expect(last().asked()).toEqual([[RESUME, t.held.token]]);
    expect(last().sent[0]!.d).toMatchObject({ session_id: 'sess-1', seq: 1 });
  });

  it('is renewed when the server refuses it, if our clock didn’t tell', async () => {
    const t = tab(token('old', 900), () => ((t.held.token = token('new', 900)), 'renewed'));
    t.client.start();
    last().hello();
    last().refuses();
    await settle();
    // At once, not after a wait.
    expect(sockets).toHaveLength(2);
    last().hello();
    expect(last().asked()).toEqual([[IDENTIFY, t.held.token]]);
    last().ready();
    expect(t.client.getStatus()).toBe('ready');
    expect(t.over).not.toHaveBeenCalled();
    // No second socket on its way. (Later the heartbeats go unanswered here.)
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sockets).toHaveLength(2);
  });

  it('that somebody else renewed meanwhile is simply replaced', async () => {
    const t = tab(token('old', 900), () => 'renewed');
    t.client.start();
    last().hello();
    t.held.token = token('new', 900);
    last().refuses();
    await settle();
    last().hello();
    expect(last().asked()).toEqual([[IDENTIFY, t.held.token]]);
    expect(t.renewToken).not.toHaveBeenCalled();
  });

  it('ends it only when the session is over', async () => {
    const t = tab(token('old', -5), () => 'over');
    t.client.start();
    await settle();
    expect(t.client.getStatus()).toBe('closed');
    expect(t.over).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    t.client.ensureAlive();
    expect(sockets).toHaveLength(0);
  });

  it('is asked for again when nobody could be asked, later and later', async () => {
    let online = false;
    const t = tab(token('old', -5), () => (online ? ((t.held.token = token('new', 900)), 'renewed') : 'later'));
    t.client.start();
    await vi.advanceTimersByTimeAsync(20_000);
    const tries = t.renewToken.mock.calls.length;
    expect(tries).toBeGreaterThan(2);
    expect(tries).toBeLessThan(6);
    expect(t.client.getStatus()).toBe('reconnecting');
    online = true;
    t.client.ensureAlive(); // the browser says that there is a network
    await settle();
    expect(sockets).toHaveLength(1);
  });

  it('leads to one new try, not two, when it was refused and nobody could be asked', async () => {
    const t = tab(token('old', 900), () => 'later');
    t.client.start();
    last().hello();
    last().refuses();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sockets).toHaveLength(2);
  });

  it('doesn’t hold everything up when the answer never comes', async () => {
    const answers = [new Promise<never>(() => {})];
    const t = tab(token('old', -5), () => answers.shift() ?? ((t.held.token = token('new', 900)), 'renewed'));
    t.client.start();
    t.client.forceReconnect();
    await vi.advanceTimersByTimeAsync(14_000);
    expect(t.renewToken).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sockets).toHaveLength(1);
  });
});

describe('without a storm', () => {
  it('a server that refuses new ones too is asked less and less often', async () => {
    const t = tab(token('0', 900), () => ((t.held.token = token(String(t.renewToken.mock.calls.length), 900)), 'renewed'));
    t.client.start();
    for (let second = 0; second < 300; second++) {
      for (const s of sockets) {
        if (s.readyState === 1 && s.sent.length === 0) {
          s.hello();
          s.refuses();
        }
      }
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(t.renewToken.mock.calls.length).toBeLessThan(16);
    expect(sockets.length).toBeLessThan(32);
    // It is never given up: the server may have been wrong.
    expect(t.client.getStatus()).not.toBe('closed');
  });

  it('a clock that is wrong costs one renewal for each connection, no more', async () => {
    const t = tab(token('old', -5), () => ((t.held.token = token('new', -5)), 'renewed'));
    t.client.start();
    await settle();
    expect([t.renewToken.mock.calls.length, sockets.length]).toEqual([1, 1]);
    last().hello();
    last().ready();
    last().close(1006);
    await vi.advanceTimersByTimeAsync(3_000);
    expect([t.renewToken.mock.calls.length, sockets.length]).toEqual([2, 2]);
  });

  it('a stop while a new one is on its way stays a stop', async () => {
    let answer!: (how: 'renewed') => void;
    const t = tab(token('old', -5), () => new Promise((resolve) => (answer = resolve)));
    t.client.start();
    t.client.stop();
    answer('renewed');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(0);
    expect(t.client.getStatus()).toBe('closed');
  });

  it('is as before for a host that can’t renew', async () => {
    const client = new GatewayClient({ url: 'ws://test', getToken: () => 'bot', WebSocket: Socket as unknown as typeof WebSocket });
    const over = vi.fn();
    client.on('INVALID_SESSION' as never, over);
    client.start();
    last().hello();
    last().refuses();
    await vi.advanceTimersByTimeAsync(60_000);
    expect([over.mock.calls.length, sockets.length, client.getStatus()]).toEqual([1, 1, 'closed']);
  });
});

describe('RestClient.renewToken', () => {
  const answers = (...statuses: Array<number | 'offline'>) => {
    const failed = vi.fn();
    const refreshed = vi.fn();
    const fetch = vi.fn(async () => {
      const status = statuses.length > 1 ? statuses.shift()! : statuses[0]!;
      if (status === 'offline') throw new TypeError('Failed to fetch');
      return new Response(status === 200 ? '{"accessToken":"new"}' : '{}', { status });
    });
    const rest = new RestClient({ baseUrl: '/api/v1', getToken: () => 'old', fetch: fetch as never, onRefreshFailed: failed, onTokenRefreshed: refreshed });
    return { rest, failed, refreshed, fetch };
  };

  it('tells a session that is over from a network that is away', async () => {
    const good = answers('offline', 409, 200);
    const renewal = good.rest.renewToken();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await renewal).toBe('renewed');
    expect(good.refreshed).toHaveBeenCalledWith('new');

    const over = answers(401);
    expect(await over.rest.renewToken()).toBe('over');
    expect(over.failed).toHaveBeenCalledTimes(1);

    const away = answers('offline');
    const later = away.rest.renewToken();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await later).toBe('later');
    expect(away.failed).not.toHaveBeenCalled();
  });

  /** A tab with a token that has run out. Each request waits until `answer` is called. */
  const asking = () => {
    const held = { token: token('old', -5) as string | null };
    const waiting: Array<(status: number) => void> = [];
    const fetch = () => new Promise<Response>((go) => waiting.push((status) => go(new Response('{"accessToken":"new"}', { status }))));
    const failed = vi.fn(() => void (held.token = null));
    const rest = new RestClient({
      baseUrl: '/api/v1',
      getToken: () => held.token,
      fetch: fetch as never,
      onTokenRefreshed: (next) => void (held.token = next),
      onRefreshFailed: failed,
    });
    return { held, failed, waiting, renewal: rest.renewToken() };
  };

  it('leaves somebody who signed out meanwhile signed out', async () => {
    // The server is away, they sign out, and it comes back.
    const between = asking();
    await settle();
    between.waiting[0]!(502);
    await settle();
    between.held.token = null;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await between.renewal).toBe('later');
    expect(between.waiting).toHaveLength(1); // nobody was asked again

    // They sign out while the answer is on its way.
    const during = asking();
    await settle();
    during.held.token = null;
    during.waiting[0]!(200);
    expect(await during.renewal).toBe('later');
    expect(during.held.token).toBeNull();
  });

  it('is not the last word on somebody who signed in meanwhile', async () => {
    for (const status of [200, 401]) {
      const t = asking();
      await settle();
      t.held.token = token('another account', 900);
      t.waiting[0]!(status);
      expect(await t.renewal).toBe('renewed');
      expect(t.held.token).toBe(token('another account', 900));
      expect(t.failed).not.toHaveBeenCalled();
    }
  });
});
