import { afterEach, describe, expect, it, vi } from 'vitest';

/** A page with the focus, in a desktop app that says whether its window is on
 *  the screen (or in a browser, without one). */
async function page(shell?: { shown: boolean }) {
  let say: (shown: boolean) => void = () => undefined;
  const events = new EventTarget();
  const bridge = shell && {
    isDesktop: true,
    getOnScreen: async () => shell.shown,
    onOnScreenChange: (cb: (shown: boolean) => void) => {
      say = cb;
      return () => undefined;
    },
  };
  vi.stubGlobal('window', Object.assign(events, { zekktris: bridge }));
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible', hasFocus: () => true }));
  vi.resetModules();
  const lib = await import('../src/lib/onScreen');
  await Promise.resolve();
  return { lib, say: (shown: boolean) => say(shown), focus: () => events.dispatchEvent(new Event('focus')) };
}

afterEach(() => vi.unstubAllGlobals());

describe('whether the open conversation can be seen', () => {
  it('a window that comes back tells it, also when its focus came first', async () => {
    const { lib, say, focus } = await page({ shown: true });
    expect(lib.conversationVisible()).toBe(true);
    say(false);
    expect(lib.conversationVisible()).toBe(false);
    const seen: boolean[] = [];
    const leave = lib.subscribeConversationVisible(() => seen.push(lib.conversationVisible()));
    focus();
    say(true);
    expect(seen).toEqual([false, true]);
    leave();
    say(false);
    focus();
    expect(seen).toHaveLength(2);
  });

  it('an app started in the tray is not on the screen, a browser tab is', async () => {
    expect((await page({ shown: false })).lib.isOnScreen()).toBe(false);
    expect((await page()).lib.isOnScreen()).toBe(true);
  });
});
