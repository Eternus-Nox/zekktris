/**
 * The address decides the screen
 * ------------------------------
 * A table of paths, links that don't load the page again, and the browser's
 * Back button. No nested routes, no loaders: this app has thirty flat paths.
 *
 * Where we are lives outside React. So a component that only goes somewhere is
 * not rendered again whenever the address changes, and code outside of
 * components (notifications, the gateway) navigates like everything else.
 */
import {
  createContext,
  forwardRef,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type AnchorHTMLAttributes,
  type ReactElement,
} from 'react';

export interface Place {
  pathname: string;
  search: string;
  hash: string;
  /** Different for every step taken, also to the same address. */
  key: string;
  /** What `navigate` was given. The browser keeps it with the step. */
  state: unknown;
}

let here: Place | null = null;
const listeners = new Set<() => void>();

function read(): Place {
  const { pathname, search, hash } = window.location;
  const kept = window.history.state as { key?: unknown; state?: unknown } | null;
  return {
    pathname,
    search,
    hash,
    key: typeof kept?.key === 'string' ? kept.key : 'default',
    state: kept?.state ?? null,
  };
}

/** Where we are. */
export const place = (): Place => (here ??= read());

function moved(to: Place): void {
  here = to;
  for (const tell of [...listeners]) tell();
}

// Back and Forward: the address has changed already.
const onPopState = (): void => moved(read());

function subscribe(tell: () => void): () => void {
  if (listeners.size === 0) window.addEventListener('popstate', onPopState);
  listeners.add(tell);
  return () => {
    listeners.delete(tell);
    if (listeners.size === 0) window.removeEventListener('popstate', onPopState);
  };
}

/** An address of this app, or null. Read the way the browser reads it: to a
    browser `/\evil.example` is another site, and so is what `/.//evil.example`
    becomes. */
function within(to: string): URL | null {
  try {
    const url = new URL(to, window.location.origin);
    return url.origin === window.location.origin && /^\/(?!\/)/.test(url.pathname) ? url : null;
  } catch {
    return null;
  }
}

/** For an address that came with a link (`?next=`): itself if it is one of
    ours, else the start page. */
export function ownAddress(to: string | null): string {
  const url = to === null ? null : within(to);
  return url ? url.pathname + url.search + url.hash : '/';
}

let steps = 0;

/** Go to an address of this app. */
export function navigate(to: string, { replace = false, state = null }: { replace?: boolean; state?: unknown } = {}): void {
  const url = within(to);
  if (!url) throw new Error('that address is not part of the app');
  const { pathname, search, hash } = url;
  const next: Place = { pathname, search, hash, key: `${Date.now().toString(36)}-${++steps}`, state };
  const entry = { key: next.key, state };
  try {
    if (replace) window.history.replaceState(entry, '', pathname + search + hash);
    else window.history.pushState(entry, '', pathname + search + hash);
  } catch {
    // Safari allows only so many steps in half a minute. The screen changes,
    // the address stays behind.
  }
  moved(next);
}

export const useLocation = (): Place => useSyncExternalStore(subscribe, place, place);
export const useNavigate = (): typeof navigate => navigate;

export function useSearchParams(): [URLSearchParams] {
  const { search } = useLocation();
  return useMemo(() => [new URLSearchParams(search)], [search]);
}

export type Params = Record<string, string>;

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** What `path` has in the places `pattern` names (`/invite/:code`), or null
    when it isn't such a path. Upper case and a slash at the end don't matter. */
export function match(pattern: string, path: string): Params | null {
  if (pattern === '*') return {};
  const parts = (p: string) => p.replace(/\/+$/, '').split('/');
  const want = parts(pattern);
  const have = parts(path);
  if (want.length !== have.length) return null;
  const params: Params = {};
  for (const [i, part] of want.entries()) {
    const given = have[i]!;
    if (part.startsWith(':')) {
      if (given === '') return null;
      params[part.slice(1)] = decode(given);
    } else if (part.toLowerCase() !== decode(given).toLowerCase()) return null;
  }
  return params;
}

const ParamsContext = createContext<Params>({});

export const useParams = <P extends Partial<Params>>(): P => useContext(ParamsContext) as P;

/**
 * The first of `table` that fits. Two paths with the same component are one
 * screen: it keeps its state when the address goes from one to the other.
 */
export function Routes({ table }: { table: ReadonlyArray<readonly [path: string, screen: ReactElement]> }) {
  const { pathname } = useLocation();
  const found = useMemo(() => {
    for (const [path, screen] of table) {
      const params = match(path, pathname);
      if (params) return { params, screen };
    }
    return null;
  }, [table, pathname]);
  return found && <ParamsContext.Provider value={found.params}>{found.screen}</ParamsContext.Provider>;
}

/** Goes there as soon as it is shown. */
export function Navigate({ to, replace }: { to: string; replace?: boolean }) {
  useEffect(() => navigate(to, { replace }), [to, replace]);
  return null;
}

type LinkProps = Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> & { to: string; replace?: boolean; state?: unknown };

/** A real link, so it can be copied or opened in a new tab. A plain click
    stays in the page. */
export const Link = forwardRef<HTMLAnchorElement, LinkProps>(function Link({ to, replace, state, onClick, ...rest }, ref) {
  return (
    <a
      {...rest}
      ref={ref}
      href={to}
      onClick={(e) => {
        onClick?.(e);
        const elsewhere = e.button !== 0 || e.metaKey || e.altKey || e.ctrlKey || e.shiftKey;
        if (e.defaultPrevented || elsewhere || (rest.target && rest.target !== '_self')) return;
        e.preventDefault();
        const { pathname, search, hash } = place();
        // To where we are already: no second step for Back to undo.
        navigate(to, { state, replace: replace ?? to === pathname + search + hash });
      }}
    />
  );
});
