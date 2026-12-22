import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '@zekktris/client';
import {
  dropTokenFromAddressBar,
  forgetOneTimeToken,
  oneTimeTokenKey,
  resolveOneTimeToken,
  searchWithoutToken,
  tokenRejected,
  type TokenStore,
} from '../src/lib/urlToken';

// Reset / verify / confirm links carry a one-time secret as ?token=. The page
// takes it off the address bar after reading it, so later requests don't
// repeat it in their Referer; everything else in the URL must survive.
describe('searchWithoutToken', () => {
  it('drops the token and keeps every other parameter exactly as written', () => {
    expect(searchWithoutToken('?token=abc')).toBe('');
    expect(searchWithoutToken('?token=abc&next=%2Fchannels%2F1')).toBe('?next=%2Fchannels%2F1');
    expect(searchWithoutToken('?a=1&token=abc&b=x+y%20z')).toBe('?a=1&b=x+y%20z');
    expect(searchWithoutToken('?a=1&token=abc')).toBe('?a=1');
  });

  it('drops every token parameter, however it is spelled on the wire', () => {
    expect(searchWithoutToken('?token=a&x=1&token=b')).toBe('?x=1');
    // URLSearchParams decodes names, so %74oken is "token" to the page too.
    expect(searchWithoutToken('?%74oken=abc&x=1')).toBe('?x=1');
    expect(searchWithoutToken('?token')).toBe('');
    expect(searchWithoutToken('?token=')).toBe('');
  });

  it('leaves a URL without a token alone', () => {
    expect(searchWithoutToken('')).toBeNull();
    expect(searchWithoutToken('?')).toBeNull();
    expect(searchWithoutToken('?reset=ok')).toBeNull();
    expect(searchWithoutToken('?tokens=1&mytoken=2&token_x=3')).toBeNull();
    // A malformed escape elsewhere doesn't throw.
    expect(searchWithoutToken('?a=%E0%A4%A&b=1')).toBeNull();
    expect(searchWithoutToken('?%zz=1&token=t')).toBe('?%zz=1');
  });

  it('agrees with URLSearchParams on what remains', () => {
    const cases = [
      '?token=s3cr3t&next=%2Fsettings&mode=a+b',
      '?mode=1&token=abc%26def&tail=%F0%9F%98%80',
      '?%74oken=x&token=y&keep=1',
    ];
    for (const search of cases) {
      const before = new URLSearchParams(search);
      const after = new URLSearchParams(searchWithoutToken(search) ?? search);
      expect(after.has('token')).toBe(false);
      before.delete('token');
      expect([...after.entries()]).toEqual([...before.entries()]);
    }
  });
});

describe('dropTokenFromAddressBar', () => {
  function fakeWindow(search: string, state: unknown = { usr: null, key: 'k1', idx: 3 }) {
    const replaceState = vi.fn();
    const win = {
      location: { pathname: '/reset-password', search, hash: '#form' },
      history: { state, replaceState },
    };
    return { win: win as unknown as Pick<Window, 'location' | 'history'>, replaceState, state };
  }

  it('replaces the URL in place, keeping path, other params, hash and router state', () => {
    const { win, replaceState, state } = fakeWindow('?token=abc&from=email');
    dropTokenFromAddressBar(win);
    expect(replaceState).toHaveBeenCalledTimes(1);
    expect(replaceState).toHaveBeenCalledWith(state, '', '/reset-password?from=email#form');
    expect(replaceState.mock.calls[0]![0]).toBe(state);
  });

  it('drops the "?" when the token was the only parameter', () => {
    const { win, replaceState } = fakeWindow('?token=abc');
    dropTokenFromAddressBar(win);
    expect(replaceState).toHaveBeenCalledWith(expect.anything(), '', '/reset-password#form');
  });

  it('does nothing when there is no token (a re-render, or StrictMode running it twice)', () => {
    const { win, replaceState } = fakeWindow('?from=email');
    dropTokenFromAddressBar(win);
    expect(replaceState).not.toHaveBeenCalled();
  });

  it('survives a browser that refuses replaceState', () => {
    const { win, replaceState } = fakeWindow('?token=abc');
    replaceState.mockImplementation(() => {
      throw new Error('SecurityError');
    });
    expect(() => dropTokenFromAddressBar(win)).not.toThrow();
  });
});

// The token is gone from the address bar after the first load, so a reload,
// Back/Forward, a restored tab or the sign-in detour from /verify-email would
// find nothing. The tab's sessionStorage keeps it, one entry per page, until
// the server has accepted or turned it down.
describe('the token kept for the tab', () => {
  function memoryStore(): TokenStore & { data: Map<string, string> } {
    const data = new Map<string, string>();
    return {
      data,
      getItem: (key) => data.get(key) ?? null,
      setItem: (key, value) => void data.set(key, value),
      removeItem: (key) => void data.delete(key),
    };
  }

  it('keeps the token from the URL and finds it again once the URL has none', () => {
    const store = memoryStore();
    expect(resolveOneTimeToken('?token=abc', '/verify-email', store)).toBe('abc');
    expect(store.data.get(oneTimeTokenKey('/verify-email'))).toBe('abc');
    // The reload, or the way back from /login?next=/verify-email.
    expect(resolveOneTimeToken('', '/verify-email', store)).toBe('abc');
    expect(resolveOneTimeToken('?from=login', '/verify-email', store)).toBe('abc');
  });

  it('keeps one token per page', () => {
    const store = memoryStore();
    resolveOneTimeToken('?token=reset-1', '/reset-password', store);
    resolveOneTimeToken('?token=verify-1', '/verify-email', store);
    expect(resolveOneTimeToken('', '/reset-password', store)).toBe('reset-1');
    expect(resolveOneTimeToken('', '/verify-email', store)).toBe('verify-1');
    expect(resolveOneTimeToken('', '/confirm-email', store)).toBe('');
    // A trailing slash is the same page.
    expect(resolveOneTimeToken('', '/verify-email/', store)).toBe('verify-1');
  });

  it('lets a newer link replace the kept one', () => {
    const store = memoryStore();
    resolveOneTimeToken('?token=old', '/verify-email', store);
    expect(resolveOneTimeToken('?token=new', '/verify-email', store)).toBe('new');
    expect(resolveOneTimeToken('', '/verify-email', store)).toBe('new');
  });

  it('stops keeping it once forgotten, for that page only', () => {
    const store = memoryStore();
    resolveOneTimeToken('?token=r', '/reset-password', store);
    resolveOneTimeToken('?token=v', '/verify-email', store);
    forgetOneTimeToken('/verify-email', store);
    expect(resolveOneTimeToken('', '/verify-email', store)).toBe('');
    expect(resolveOneTimeToken('', '/reset-password', store)).toBe('r');
  });

  it('still works when the browser refuses storage', () => {
    const refusing: TokenStore = {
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
    expect(resolveOneTimeToken('?token=abc', '/verify-email', refusing)).toBe('abc');
    expect(resolveOneTimeToken('', '/verify-email', refusing)).toBe('');
    expect(() => forgetOneTimeToken('/verify-email', refusing)).not.toThrow();
    expect(resolveOneTimeToken('?token=abc', '/verify-email', null)).toBe('abc');
    expect(resolveOneTimeToken('', '/verify-email', null)).toBe('');
  });

  it('is forgotten only when the server turned the token itself down', () => {
    // Unknown, used or expired: all three routes answer 400 BAD_REQUEST.
    expect(
      tokenRejected(
        new ApiError(400, 'BAD_REQUEST', 'This verification link is invalid or has expired'),
      ),
    ).toBe(true);
    // Anything else leaves the link worth another try.
    expect(tokenRejected(new ApiError(0, 'NETWORK', "Can't reach the server."))).toBe(false);
    expect(tokenRejected(new ApiError(429, 'RATE_LIMITED', 'Slow down'))).toBe(false);
    expect(
      tokenRejected(new ApiError(401, 'SIGN_IN_TO_VERIFY', 'Sign in to confirm your email.')),
    ).toBe(false);
    expect(
      tokenRejected(new ApiError(403, 'WRONG_ACCOUNT', 'This link is for a different account.')),
    ).toBe(false);
    expect(
      tokenRejected(new ApiError(400, 'VALIDATION_FAILED', 'Request validation failed')),
    ).toBe(false);
    expect(tokenRejected(new ApiError(500, 'INTERNAL', 'Internal error'))).toBe(false);
    expect(tokenRejected(new Error('boom'))).toBe(false);
  });
});
