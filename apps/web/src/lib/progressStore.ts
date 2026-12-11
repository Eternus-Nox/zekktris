/**
 * Progress store
 * --------------
 * A tiny keyed external store for transfer progress (uploads in
 * state/uploadProgress.ts, encrypted downloads in lib/mediaDownloadProgress.ts),
 * read with useSyncExternalStore.
 *
 * Why not the AppState reducer: a transfer reports progress many times a
 * second, and every AppState dispatch re-runs the selectors of everything
 * subscribed to it — the whole message list. Here only the few components
 * showing that one transfer subscribe, and each re-renders only when ITS
 * value changes (values are replaced, never mutated).
 *
 * Notifications are coalesced to one per animation frame, so a burst of
 * progress events costs one render. A store that has no listeners notifies
 * nobody, and `flush` delivers a pending notification at once (tests).
 */

import { useCallback, useSyncExternalStore } from 'react';

export interface ProgressStore<T> {
  get(key: string): T | undefined;
  /** Replace the value (`undefined` removes it). */
  set(key: string, value: T | undefined): void;
  keys(): string[];
  subscribe(listener: () => void): () => void;
  /** Deliver a pending notification now. */
  flush(): void;
}

type Schedule = (cb: () => void) => void;

/** Next animation frame where there is one (the page), else a 16 ms timer
    (node, a hidden tab's frames are throttled anyway). */
const defaultSchedule: Schedule = (cb) => {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => cb());
  else setTimeout(cb, 16);
};

export function createProgressStore<T>(schedule: Schedule = defaultSchedule): ProgressStore<T> {
  const values = new Map<string, T>();
  const listeners = new Set<() => void>();
  let pending = false;

  const deliver = () => {
    if (!pending) return;
    pending = false;
    for (const l of [...listeners]) {
      try {
        l();
      } catch {
        // One subscriber's bug must not stop the others hearing.
      }
    }
  };

  const notify = () => {
    if (pending || listeners.size === 0) return;
    pending = true;
    schedule(deliver);
  };

  const store: ProgressStore<T> = {
    get: (key) => values.get(key),
    set(key, value) {
      if (value === undefined) {
        if (!values.has(key)) return;
        values.delete(key);
      } else {
        if (values.get(key) === value) return;
        values.set(key, value);
      }
      notify();
    },
    keys: () => [...values.keys()],
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    flush: deliver,
  };
  return store;
}

/** `store`'s value for `key` (an undefined key reads undefined), re-rendering
    the component when that value changes — and only then. */
export function useProgressValue<T>(store: ProgressStore<T>, key: string | undefined): T | undefined {
  const getSnapshot = useCallback(() => (key === undefined ? undefined : store.get(key)), [store, key]);
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}
