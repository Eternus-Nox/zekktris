import { createElement, useLayoutEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Store, useSelected } from '../src/lib/store';

type Action = { add: number } | { same: true };
const counter = () => new Store((n: number, a: Action) => ('add' in a ? n + a.add : n), 0);

describe('Store', () => {
  it('has the new state the moment dispatch returns, and tells everyone once', () => {
    const s = counter();
    const seen: number[] = [];
    s.subscribe(() => seen.push(s.current));
    s.dispatch({ add: 2 });
    expect(s.current).toBe(2);
    expect(s.get()).toBe(2);
    s.dispatch({ add: 3 });
    expect(seen).toEqual([2, 5]);
  });

  it('tells nobody about a change that changed nothing', () => {
    const s = counter();
    let told = 0;
    s.subscribe(() => told++);
    s.dispatch({ same: true });
    expect(told).toBe(0);
  });

  it('copes with components that come and go while it tells', () => {
    const s = counter();
    const log: string[] = [];
    const stopA = s.subscribe(() => {
      log.push('a');
      stopA();
      s.subscribe(() => log.push('new'));
    });
    s.subscribe(() => log.push('b'));
    s.dispatch({ add: 1 });
    expect(log).toEqual(['a', 'b']);
    s.dispatch({ add: 1 });
    expect(log).toEqual(['a', 'b', 'b', 'new']);
  });
});

describe('useSelected', () => {
  let root: Root;
  /** Shows a component. It renders nothing, so this little of a page will do. */
  function show(component: () => null) {
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('HTMLIFrameElement', class {});
    const node = { nodeType: 1, nodeName: 'DIV', tagName: 'DIV', addEventListener: () => {}, removeEventListener: () => {} };
    root = createRoot(Object.assign(node, { ownerDocument: { ...node, nodeType: 9 } }) as unknown as HTMLElement);
    root.render(createElement(component));
    return rendered();
  }
  /** A few rounds of the event loop: React has rendered in them, however busy
      the machine is. */
  const rendered = async () => {
    for (let i = 0; i < 5; i++) await new Promise((done) => setTimeout(done, 2));
  };
  afterEach(async () => {
    root.unmount();
    await rendered();
    vi.unstubAllGlobals();
  });

  it('renders for what it reads, and once for all the events that come in together', async () => {
    const s = new Store((n: { a: number; b: number }, more: { a?: number; b?: number }) => ({ ...n, ...more }), { a: 0, b: 0 });
    const seen: number[] = [];
    let asked = 0;
    await show(() => {
      seen.push(useSelected(s, (n) => (asked++, n.a)));
      return null;
    });
    // Each by itself, the way they come in from a socket.
    for (let i = 1; i <= 100; i++) {
      s.dispatch({ a: i });
      await null;
    }
    await rendered();
    expect(seen).toEqual([0, 100]);
    s.dispatch({ b: 1 });
    await rendered();
    expect(seen).toEqual([0, 100]);
    root.unmount();
    await rendered();
    asked = 0;
    s.dispatch({ a: 101 });
    expect(asked).toBe(0);
  });

  it('misses nothing that happens before it listens', async () => {
    const s = counter();
    const seen: number[] = [];
    await show(() => {
      useLayoutEffect(() => s.dispatch({ add: 5 }), []);
      seen.push(useSelected(s, (n) => n));
      return null;
    });
    expect(seen).toEqual([0, 5]);
  });

  it('renders once for a change when the selector makes a new object each time', async () => {
    const s = counter();
    let renders = 0;
    await show(() => {
      useSelected(s, (n) => ({ n }));
      renders++;
      return null;
    });
    expect(renders).toBe(1);
    s.dispatch({ add: 1 });
    await rendered();
    expect(renders).toBe(2);
  });
});
