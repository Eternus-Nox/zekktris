/**
 * One-time tokens in emailed links
 * --------------------------------
 * Password reset, email verification and email-change confirmation links carry
 * their secret as ?token=. Left in the address bar, every same-origin request
 * the page makes afterwards repeats it in its Referer header (where proxy and
 * CDN logs keep it), and it stays in the tab's history. So these pages read it
 * once, keep it in state, and take it off the URL.
 *
 * Taking it off the URL means a full page load can't read it there again: a
 * reload, Back and Forward, a restored tab, a service-worker update reloading
 * the page, or the sign-in detour /verify-email makes. So the token is also
 * kept in this tab's sessionStorage, one entry per page path, until the server
 * has accepted it or turned it down. sessionStorage belongs to the tab, lives
 * through all of those, and never travels in a request.
 */

import { useCallback, useLayoutEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { ApiError } from '@zekktris/client';

/**
 * `search` (a location.search string) without its `token` parameter, the
 * other parameters kept exactly as they were written. Null when it has no
 * token, so there is nothing to change.
 */
export function searchWithoutToken(search: string): string | null {
  const query = search.startsWith('?') ? search.slice(1) : search;
  if (!query) return null;
  const parts = query.split('&');
  if (!parts.some((part) => paramName(part) === 'token')) return null;
  const kept = parts.filter((part) => part !== '' && paramName(part) !== 'token');
  return kept.length > 0 ? `?${kept.join('&')}` : '';
}

/** A query part's name, decoded the way URLSearchParams decodes it. */
function paramName(part: string): string {
  const eq = part.indexOf('=');
  const raw = (eq === -1 ? part : part.slice(0, eq)).replace(/\+/g, ' ');
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Take the token off the address bar without a navigation, keeping the rest. */
export function dropTokenFromAddressBar(
  win: Pick<Window, 'location' | 'history'> = window,
): void {
  const { pathname, search, hash } = win.location;
  const next = searchWithoutToken(search);
  if (next === null) return;
  try {
    // history.state is React Router's (its key and index): keep it as is.
    win.history.replaceState(win.history.state, '', pathname + next + hash);
  } catch {
    // An embedded browser can refuse; the page works with it left in place.
  }
}

/** The parts of Storage the token is kept with: the tab's sessionStorage. */
export type TokenStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** The sessionStorage entry for the page at `pathname` (a trailing slash
 *  doesn't make it another page). */
export function oneTimeTokenKey(pathname: string): string {
  return `zk.oneTimeToken:${pathname.replace(/\/+$/, '') || '/'}`;
}

/** This tab's sessionStorage, or null where the browser refuses it. */
function tabStore(): TokenStore | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * The token for the page at `pathname`: the ?token= in `search` when there is
 * one (kept in `store` from then on, replacing an older one), else the one
 * kept earlier, else ''. A store that refuses only costs the fallback.
 */
export function resolveOneTimeToken(
  search: string,
  pathname: string,
  store: TokenStore | null,
): string {
  const key = oneTimeTokenKey(pathname);
  const fromUrl = new URLSearchParams(search).get('token') ?? '';
  if (fromUrl) {
    try {
      store?.setItem(key, fromUrl);
    } catch {
      // Full or blocked: this load still has it, a reload won't.
    }
    return fromUrl;
  }
  try {
    return store?.getItem(key) ?? '';
  } catch {
    return '';
  }
}

/** Stop keeping the token for the page at `pathname`. */
export function forgetOneTimeToken(pathname: string, store: TokenStore | null = tabStore()): void {
  try {
    store?.removeItem(oneTimeTokenKey(pathname));
  } catch {
    // Blocked storage kept nothing.
  }
}

/**
 * Whether a failed submit was the server turning the token itself down
 * (unknown, used or expired), so keeping it for another try is pointless. All
 * three token routes say that with a 400 BAD_REQUEST. Anything else leaves it
 * usable: no connection, a rate limit, "sign in first", a weak new password.
 */
export function tokenRejected(err: unknown): boolean {
  return err instanceof ApiError && err.status === 400 && err.code === 'BAD_REQUEST';
}

export interface OneTimeToken {
  /** The link's token, or '' when the page has none, in the URL or kept. */
  token: string;
  /** Stop keeping it: call once the server accepts it, or turns it down
   *  (tokenRejected). A network error is no reason to. */
  forget: () => void;
}

/**
 * The ?token= this page was opened with, or the one this tab kept for the
 * page when the URL no longer has it. Read into state on the first render, so
 * later renders still have it once it is gone from the address bar.
 *
 * Dropped from the URL in a layout effect: those run before every component's
 * mount-time requests (passive effects), so none of them carry it.
 */
export function useOneTimeUrlToken(): OneTimeToken {
  const { pathname, search } = useLocation();
  const [kept] = useState(() => ({
    pathname,
    token: resolveOneTimeToken(search, pathname, tabStore()),
  }));
  useLayoutEffect(() => {
    dropTokenFromAddressBar();
  }, []);
  const forget = useCallback(() => forgetOneTimeToken(kept.pathname), [kept.pathname]);
  return { token: kept.token, forget };
}
