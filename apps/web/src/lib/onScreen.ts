/**
 * Is Zekktris on the screen?
 * --------------------------
 * A tab: while it is visible. The desktop app's page always counts as visible
 * (backgroundThrottling is off, so calls go on in the background), so there the
 * shell says it: the window is shown, not minimized, and the computer is
 * unlocked. A shell from before that says nothing, and its page stays "on the
 * screen" (usePresenceActivity goes by the focus there).
 *
 * Presence goes by it (lib/usePresenceActivity), and so does everything that
 * moves by itself (lib/ZekkPetArt): nobody looks at a hidden window.
 */

interface OnScreenBridge {
  isDesktop?: boolean;
  getOnScreen?: () => Promise<boolean>;
  onOnScreenChange?: (cb: (onScreen: boolean) => void) => () => void;
}

const bridge: OnScreenBridge | undefined =
  typeof window === 'undefined' ? undefined : (window as unknown as { zekktris?: OnScreenBridge }).zekktris;

/** A desktop app that can't say whether its window is on the screen. */
export const onScreenUnknown = bridge?.isDesktop === true && !bridge.onOnScreenChange;

const listeners = new Set<() => void>();
// Off the screen until the shell has answered: it may have started in the tray.
let windowShown = !bridge?.onOnScreenChange;

export function isOnScreen(): boolean {
  return windowShown && (typeof document === 'undefined' || document.visibilityState === 'visible');
}

export function subscribeOnScreen(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

function tell(): void {
  for (const l of listeners) l();
}

if (typeof document !== 'undefined') document.addEventListener('visibilitychange', tell);
if (bridge?.onOnScreenChange) {
  const set = (shown: boolean) => {
    if (shown === windowShown) return;
    windowShown = shown;
    tell();
  };
  bridge.onOnScreenChange(set);
  bridge.getOnScreen?.().then(set, () => set(true));
}

/** Whether the open conversation can be seen right now: the tab is visible and
    the window has the focus. What counts as read, and as seen, goes by it. */
export function conversationVisible(): boolean {
  return isOnScreen() && typeof document !== 'undefined' && document.hasFocus();
}

/** Called whenever conversationVisible() may have become true. The focus alone
    won't do: the desktop shell's word that the window is back on the screen
    can come after it. */
export function subscribeConversationVisible(cb: () => void): () => void {
  const leave = subscribeOnScreen(cb);
  window.addEventListener('focus', cb);
  return () => {
    leave();
    window.removeEventListener('focus', cb);
  };
}
