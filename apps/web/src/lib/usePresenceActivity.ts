import { useEffect, useRef } from 'react';
import { useAuth } from '../auth/AuthContext';
import type { PresenceActivity as Presence } from '@zekktris/client';
import { DeviceActivity, type DeviceState } from './presenceActivity';
import { isOnScreen, onScreenUnknown, subscribeOnScreen } from './onScreen';
import { getConnectionState, subscribeConnectionState } from './voice';
import { currentSelfStatus, recordSelfUser } from './selfStatus';

/**
 * Report whether this device is in use, so the user's presence follows the
 * device they're actually on (see lib/presenceActivity for the rule).
 *
 * Every change goes to gateway.setPresence(), which folds the current value
 * into each IDENTIFY / RESUME and — only on a server whose READY advertised
 * `features.presence_activity` — sends the change as PRESENCE_UPDATE (op 3),
 * once. The server derives the effective status from it; this device never
 * PATCHes the user's status on its own.
 *
 * Older servers (no flag): the desktop app keeps its previous auto-away
 * exactly — when the machine has been idle or locked past the shell's
 * threshold it PATCHes the status to 'idle', and back to 'online' on return,
 * only from/to 'online' and only if it set it, so a chosen 'dnd' or
 * 'invisible' is never stomped. A browser tab had no idle detection there and
 * still has none.
 *
 * Mounted once per tab, for every route, by <PresenceActivity/> in App — not
 * by Shell. AuthProvider connects the gateway on every route (/terms,
 * /privacy, /confirm-email, …), and the server counts a connection that
 * never reports activity as an active device, so a signed-in tab outside the
 * Shell must report too; and navigating between Shell and those routes must
 * not drop the idle timers and visibility tracking.
 */

interface ZekktrisIdleBridge {
  onIdleStateChange?: (cb: (idle: boolean) => void) => () => void;
  getIdleState?: () => Promise<boolean>;
}

function idleBridge(): ZekktrisIdleBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { zekktris?: ZekktrisIdleBridge }).zekktris;
}

/** What the gateway says for each state. */
const SAYS: Record<DeviceState, Presence> = {
  active: { active: true },
  away: { active: false, away: true },
  gone: { active: false },
};

/** Input that means someone is at this page. Passive capture listeners see
 *  everything and never delay scrolling; DeviceActivity throttles them.
 *  The moving mouse is listened to apart (onMove). */
const INPUT_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const;

export function usePresenceActivity(): void {
  const { rest, gateway, user, updateUser } = useAuth();
  const userId = user?.id ?? null;

  // Legacy auto-away reads the latest status when it fires, without
  // re-subscribing (or re-rendering the shell on every status change).
  const userRef = useRef(user);
  userRef.current = user;
  const currentStatus = () => (userRef.current ? currentSelfStatus(userRef.current).status : undefined);

  useEffect(() => {
    if (!userId) return;
    const cleanups: Array<() => void> = [];

    const activity = new DeviceActivity({
      inFront: isOnScreen(),
      onChange: (state) => gateway.setPresence(SAYS[state]),
    });
    // The starting value rides on the next IDENTIFY / RESUME (or goes out as
    // op 3 if the socket is already live and the server held another value).
    gateway.setPresence(SAYS[activity.state()]);
    cleanups.push(() => activity.dispose());
    // What a new connection is told has to be true now.
    cleanups.push(gateway.onStatus(() => activity.check()));

    const onInput = () => activity.input();
    for (const ev of INPUT_EVENTS) {
      window.addEventListener(ev, onInput, { capture: true, passive: true });
    }
    // A browser also reports a move when something moves under a mouse that lies
    // still (a message, the pet): nobody has touched anything then.
    let mouseAt = '';
    const onMove = (e: PointerEvent) => {
      const at = `${e.screenX},${e.screenY}`;
      if (at === mouseAt) return;
      mouseAt = at;
      activity.input();
    };
    window.addEventListener('pointermove', onMove, { capture: true, passive: true });
    // Coming back to the window (alt-tab, click into it) is a touch even when
    // it never stopped being visible.
    window.addEventListener('focus', onInput);
    cleanups.push(() => {
      for (const ev of INPUT_EVENTS) window.removeEventListener(ev, onInput, { capture: true });
      window.removeEventListener('pointermove', onMove, { capture: true });
      window.removeEventListener('focus', onInput);
    });

    // A call, a voice channel or a stage this tab is connected to.
    const onCall = () => activity.setInCall(getConnectionState() !== 'disconnected');
    onCall();
    cleanups.push(subscribeConnectionState(onCall));

    // An installed desktop app from before the shell could say whether its
    // window is on the screen tells two things: its focus, and that the
    // computer is locked or nobody has touched it for ten minutes.
    let shellIdle = false;
    const onScreen = () => activity.setInFront(isOnScreen() && !(onScreenUnknown && shellIdle));
    cleanups.push(subscribeOnScreen(onScreen));
    if (onScreenUnknown) {
      const onFocus = () => activity.setFocused(document.hasFocus());
      onFocus();
      window.addEventListener('focus', onFocus);
      window.addEventListener('blur', onFocus);
      cleanups.push(() => {
        window.removeEventListener('focus', onFocus);
        window.removeEventListener('blur', onFocus);
      });
    }

    const zk = idleBridge();
    if (zk?.onIdleStateChange) {
      // ── Desktop app on an older server: auto-away ──────────────────────
      // Only once a READY has said the server lacks the feature; a change
      // before any READY waits for it (below).
      let serverKnown = false;
      let autoSet = false;
      const legacyApply = async (idle: boolean) => {
        if (!serverKnown || gateway.supportsPresenceActivity()) return;
        try {
          if (idle) {
            if (currentStatus() === 'online') {
              autoSet = true;
              // 'auto': an automatic change, not a pick. Only servers
              // without the feature get here, and they drop the field.
              const r = await rest.patchMe({ status: 'idle', statusSource: 'auto' });
              updateUser(r.user);
              recordSelfUser(r.user);
            }
          } else if (autoSet && currentStatus() === 'idle') {
            autoSet = false;
            const r = await rest.patchMe({ status: 'online', statusSource: 'auto' });
            updateUser(r.user);
            recordSelfUser(r.user);
          } else {
            // User changed status manually while away, or we never set
            // it — don't touch anything.
            autoSet = false;
          }
        } catch {
          // Presence is best-effort; ignore failures.
        }
      };
      const onShellIdle = (idle: boolean) => {
        if (idle === shellIdle) return;
        shellIdle = idle;
        onScreen();
        void legacyApply(idle);
      };
      cleanups.push(zk.onIdleStateChange(onShellIdle));
      // Sync the current state on mount (e.g. after a reload while away).
      zk.getIdleState?.()
        .then(onShellIdle)
        .catch(() => undefined);
      cleanups.push(
        gateway.onStatus((s) => {
          if (s !== 'ready' || serverKnown) return;
          serverKnown = true;
          if (shellIdle) void legacyApply(true);
        }),
      );
    }

    return () => {
      for (const c of cleanups) c();
    };
  }, [gateway, rest, updateUser, userId]);
}

/** Renders nothing; runs usePresenceActivity for the signed-in user. Mount it
 *  exactly once, inside AuthProvider and outside <Routes> (see App). */
export function PresenceActivity(): null {
  usePresenceActivity();
  return null;
}
