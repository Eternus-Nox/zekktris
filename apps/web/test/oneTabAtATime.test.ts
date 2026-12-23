import { afterEach, describe, expect, it, vi } from 'vitest';
import { RestClient } from '@zekktris/client';
import { oneTabAtATime } from '../src/lib/oneTabAtATime';

const wait = (ms: number) => new Promise((go) => setTimeout(go, ms));

/** A token that runs out so many seconds from now. */
const token = (name: string, seconds = 900) => `x.${btoa(JSON.stringify({ name, exp: Math.floor(Date.now() / 1000) + seconds }))}.y`;

/**
 * A browser with several tabs, as AuthContext sets them up: one cookie that
 * works once, one stored token, and each tab's own copy of it. (Node has the
 * browsers' navigator.locks.)
 */
function browser(tabs: number, { locks = true } = {}) {
  const lock = `renew-${Math.random()}`;
  let cookie = 0;
  let stored = token('old', -5);
  let renewals = 0;
  const signedOut = vi.fn();
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (!url.endsWith('/auth/refresh')) {
      const sent = new Headers(init?.headers).get('authorization');
      await wait(1);
      return new Response('{}', { status: sent === `Bearer ${token('old', -5)}` ? 401 : 200 });
    }
    const presented = cookie;
    await wait(10);
    if (presented !== cookie) return new Response('{}', { status: 409 });
    cookie++;
    return new Response(JSON.stringify({ accessToken: token(`new ${++renewals}`) }));
  });
  const all = Array.from({ length: tabs }, () => {
    let mine = stored;
    return new RestClient({
      baseUrl: '/api/v1',
      fetch: fetch as never,
      getToken: () => mine,
      ...(locks && {
        oneTabAtATime: (renew) =>
          oneTabAtATime(lock, () => {
            mine = stored;
            return renew();
          }),
      }),
      onTokenRefreshed: (next) => void (mine = stored = next),
      onRefreshFailed: signedOut,
    });
  });
  return { all, signedOut, renewals: () => renewals };
}

describe('several tabs', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('renew once between them when the server restarts', async () => {
    const { all, signedOut, renewals } = browser(6);
    expect(await Promise.all(all.map((tab) => tab.renewToken()))).toEqual(all.map(() => 'renewed'));
    expect(renewals()).toBe(1);
    expect(signedOut).not.toHaveBeenCalled();
  });

  it('and when their requests are refused at the same time', async () => {
    const { all, renewals } = browser(4);
    await Promise.all(all.flatMap((tab) => [tab.getMe(), tab.listGuilds()]));
    expect(renewals()).toBe(1);
  });

  it('each for itself, but in the end all of them, in a browser that can’t take turns', async () => {
    const { all, signedOut } = browser(3, { locks: false });
    expect(await Promise.all(all.map((tab) => tab.renewToken()))).toEqual(all.map(() => 'renewed'));
    expect(signedOut).not.toHaveBeenCalled();
  });
});

describe('oneTabAtATime', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('one after another, whatever becomes of each', async () => {
    const order: string[] = [];
    const run = (name: string, fails = false) =>
      oneTabAtATime('a', async () => {
        order.push(`${name} starts`);
        await wait(5);
        order.push(`${name} ends`);
        if (fails) throw new Error(name);
        return name;
      });
    const results = await Promise.allSettled([run('1'), run('2', true), run('3')]);
    expect(results.map((r) => (r.status === 'fulfilled' ? r.value : String(r.reason)))).toEqual(['1', 'Error: 2', '3']);
    expect(order).toEqual(['1 starts', '1 ends', '2 starts', '2 ends', '3 starts', '3 ends']);
  });

  it('doesn’t wait for ever for a tab that was put to sleep', async () => {
    let wake = () => {};
    const asleep = oneTabAtATime('b', () => new Promise<void>((go) => (wake = go)));
    await wait(5);
    const work = vi.fn(async () => 'done');
    expect(await oneTabAtATime('b', work, 20)).toBe('done');
    expect(work).toHaveBeenCalledTimes(1);
    wake();
    await asleep;
  });

  it('a long turn is not cut short', async () => {
    const work = vi.fn(async () => (await wait(60), 'done'));
    expect(await oneTabAtATime('c', work, 20)).toBe('done');
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('just does it where there are no locks', async () => {
    vi.stubGlobal('navigator', {});
    expect(await oneTabAtATime('d', async () => 'done')).toBe('done');
  });
});
