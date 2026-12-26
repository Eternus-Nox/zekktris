import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RestClient, samePerson, sessionOf } from '@zekktris/client';
import { OwedSignOut } from '../src/lib/owedSignOut';

/** A page; `kept` is what the browser has kept from the ones before. */
function setUp(answers: Array<'heard' | 'fails' | 'never'>, kept = new Map<string, string>()) {
  const asked: AbortSignal[] = [];
  const named: Array<string | null> = [];
  const pauses: number[] = [];
  let lineIsBack = () => {};
  const owed: OwedSignOut = new OwedSignOut(
    (signal) => {
      asked.push(signal);
      named.push(owed.session());
      const answer = answers.shift();
      if (answer === 'heard') return Promise.resolve();
      if (answer === 'fails') return Promise.reject(new Error('offline'));
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('given up'))));
    },
    { get: (k) => kept.get(k) ?? null, set: (k, v) => void kept.set(k, v), remove: (k) => void kept.delete(k) },
    (ms, stopped) => {
      pauses.push(ms);
      return new Promise((resolve) => {
        lineIsBack = resolve;
        stopped.addEventListener('abort', () => resolve());
      });
    },
  );
  return { owed, kept, asked, named, pauses, lineIsBack: () => lineIsBack() };
}
const soon = () => vi.advanceTimersByTimeAsync(0);

describe('a sign-out the server has to hear of', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('is told until it was heard, and then forgotten', async () => {
    const t = setUp(['fails', 'fails', 'heard']);
    t.owed.note('10');
    void t.owed.keepTelling();
    await soon();
    expect([t.asked.length, t.pauses, t.kept.size]).toEqual([1, [10_000], 1]);
    t.lineIsBack();
    await soon();
    expect([t.asked.length, t.pauses]).toEqual([2, [10_000, 20_000]]);
    t.lineIsBack();
    await soon();
    expect([t.asked.length, t.kept.size]).toEqual([3, 0]);
  });

  it('is told by the next page if this one was closed', async () => {
    const closed = setUp([]);
    closed.owed.note('10');
    const t = setUp(['heard'], closed.kept);
    void t.owed.keepTelling();
    await soon();
    expect([t.asked.length, t.kept.size]).toEqual([1, 0]);
    void t.owed.keepTelling();
    await soon();
    expect(t.asked.length).toBe(1);
  });

  it('is told where the browser keeps nothing, too', async () => {
    const t = setUp(['fails', 'heard'], { get: () => undefined, set: () => {}, delete: () => false } as unknown as Map<string, string>);
    t.owed.note('10');
    void t.owed.keepTelling();
    await soon();
    t.lineIsBack();
    await soon();
    void t.owed.keepTelling();
    await soon();
    expect(t.asked.length).toBe(2);
  });

  it('gives a request up that gets no answer, and tells it again', async () => {
    const t = setUp(['never', 'heard']);
    t.owed.note('10');
    void t.owed.keepTelling();
    await vi.advanceTimersByTimeAsync(20_000);
    expect([t.asked[0]!.aborted, t.pauses]).toEqual([true, [10_000]]);
    t.lineIsBack();
    await soon();
    expect([t.asked.length, t.kept.size]).toEqual([2, 0]);
  });

  it('asks nothing more once somebody signs in, and goes on if that failed', async () => {
    const t = setUp(['never', 'never', 'heard']);
    t.owed.note('10');
    void t.owed.keepTelling();
    await soon();
    t.owed.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect([t.asked[0]!.aborted, t.asked.length, t.kept.size]).toEqual([true, 1, 1]);
    void t.owed.keepTelling();
    await soon();
    expect(t.asked.length).toBe(2);
    t.owed.settled();
    await vi.advanceTimersByTimeAsync(600_000);
    expect([t.asked[1]!.aborted, t.asked.length, t.kept.size]).toEqual([true, 2, 0]);
  });

  // A tab that slept: somebody else has been signed in and out there since.
  it('leaves what another tab has noted meanwhile, and tells that too', async () => {
    const t = setUp(['heard', 'heard']);
    t.owed.note('10');
    t.kept.set([...t.kept.keys()][0]!, '11');
    void t.owed.keepTelling();
    await soon();
    expect([t.named, t.kept.size, t.owed.session()]).toEqual([['10', '11'], 0, null]);
  });

  it('is told by another tab if the one it was noted on was closed', async () => {
    const closed = setUp([]);
    const t = setUp(['heard'], closed.kept);
    closed.owed.note('10');
    void t.owed.keepTelling(true);
    await soon();
    expect([t.asked.length, t.pauses]).toEqual([0, [10_000]]);
    t.lineIsBack();
    await soon();
    expect([t.named, t.kept.size]).toEqual([['10'], 0]);
  });

  it('is not told again by another tab once it was heard', async () => {
    const here = setUp(['heard']);
    const t = setUp([], here.kept);
    here.owed.note('10');
    void t.owed.keepTelling(true);
    void here.owed.keepTelling();
    await soon();
    t.lineIsBack();
    await soon();
    expect([here.asked.length, t.asked.length]).toEqual([1, 0]);
  });

  it('never tells it twice at the same time', async () => {
    const t = setUp(['never', 'heard']);
    t.owed.note('10');
    void t.owed.keepTelling();
    void t.owed.keepTelling();
    await soon();
    expect([t.asked.length, t.asked[0]!.aborted, t.kept.size]).toEqual([2, true, 0]);
  });
});

it('a sign-out can be given up', async () => {
  let asked = '';
  const fetch = (url: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_, reject) => {
      asked = `${init?.method} ${String(url)}`;
      init!.signal!.addEventListener('abort', () => reject(new DOMException('given up', 'AbortError')));
    });
  const rest = new RestClient({ baseUrl: 'https://example.test/api', getToken: () => 't', fetch: fetch as typeof globalThis.fetch });
  const request = new AbortController();
  const answer = expect(rest.logout(request.signal)).rejects.toMatchObject({ code: 'ABORTED' });
  request.abort();
  await answer;
  expect(asked).toBe('POST https://example.test/api/auth/logout');
});

it('whatever may end a session on the server names the one that was signed out here', async () => {
  const named: Record<string, string | undefined> = {};
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    named[String(url)] = (init!.headers as Record<string, string>)['X-Ended-Session'];
    return new Response('{}');
  };
  let ended: string | null = '10';
  const rest = new RestClient({ baseUrl: '', getToken: () => null, fetch: fetch as typeof globalThis.fetch, endedSession: () => ended });
  const all = async () => {
    await rest.logout();
    await rest.login({ email: 'ann@example.com', password: 'x' });
    await rest.register({} as Parameters<RestClient['register']>[0]);
    await rest.passkeyLoginVerify({} as Parameters<RestClient['passkeyLoginVerify']>[0]);
    await rest.pollDeviceLogin('code');
    await rest.redeemQuickLoginCode('code');
    return Object.values(named);
  };
  expect(await all()).toEqual(['10', '10', '10', '10', '10', '10']);
  ended = null;
  expect(await all()).toEqual(Array(6).fill(undefined));
});

const token = (claims: object) => `h.${btoa(JSON.stringify(claims)).replace(/=+$/, '')}.s`;

it('knows the session of a token', () => {
  expect(sessionOf(token({ sub: '1', sid: '394009758754521088', exp: 1 }))).toBe('394009758754521088');
  expect(sessionOf('no token')).toBeNull();
  expect(sessionOf(null)).toBeNull();
});

it('knows two tokens of the same account', () => {
  const ann = token({ sub: '1', sid: '10', exp: 1 });
  expect(samePerson(ann, token({ sub: '1', sid: '11', exp: 2 }))).toBe(true);
  expect(samePerson(ann, token({ sub: '2', sid: '12', exp: 2 }))).toBe(false);
  expect(samePerson(ann, null)).toBe(false);
  expect(samePerson(null, null)).toBe(true);
});
