/**
 * State outside React
 * -------------------
 * A reducer's state, and components that each read a part of it. One is
 * rendered again when the part it reads has changed, and nothing else is: not
 * the component that owns the store, not the others.
 *
 * `current` is right the moment `dispatch` returns, unlike the state of
 * useReducer, which is what it was until React has rendered.
 */
import { useCallback, useLayoutEffect, useMemo, useReducer, useRef } from 'react';

export interface Source<T> {
  subscribe(tell: () => void): () => void;
  get(): T;
}

export class Store<S, A> implements Source<S> {
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly reducer: (state: S, action: A) => S,
    private state: S,
  ) {}

  get current(): S {
    return this.state;
  }

  readonly get = (): S => this.state;

  readonly dispatch = (action: A): void => {
    const next = this.reducer(this.state, action);
    if (next === this.state) return;
    this.state = next;
    this.tell();
  };

  readonly subscribe = (tell: () => void): (() => void) => {
    this.listeners.add(tell);
    return () => this.listeners.delete(tell);
  };

  protected tell(): void {
    for (const tell of [...this.listeners]) tell();
  }
}

/**
 * What `select` finds in it. Rendered again when that is another value or
 * object than before. A selector that makes a new object each time works, but
 * its component is rendered on every change.
 *
 * Not with useSyncExternalStore: that renders at once for each change by
 * itself, and after a lost connection hundreds of events come in together.
 * Told like this, React renders once for all that have arrived.
 */
export function useSelected<T, R>(source: Source<T>, select: (value: T) => R): R {
  const [, renderAgain] = useReducer((n: number) => n + 1, 0);
  const value = source.get();
  const selected = useMemo(() => select(value), [value, select]);
  const shown = useRef({ value, select, selected });
  const look = useCallback(() => {
    const was = shown.current;
    const now = source.get();
    if (now === was.value) return;
    try {
      if (Object.is(was.select(now), was.selected)) {
        was.value = now;
        return;
      }
    } catch {
      // The selector was made for something that is gone. Rendering finds out.
    }
    renderAgain();
  }, [source]);
  useLayoutEffect(() => {
    shown.current = { value, select, selected };
    // It may have changed since we were rendered.
    look();
  });
  useLayoutEffect(() => source.subscribe(look), [source, look]);
  return selected;
}
