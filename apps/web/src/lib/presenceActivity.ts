/**
 * Device activity: is the person using THIS device right now?
 * -----------------------------------------------------------
 * On a server with multi-device presence (READY `features.presence_activity`)
 * somebody's status follows the devices they really use. Each device says one
 * of three things, and the server makes the status out of them:
 *
 *   - active: Zekktris is in front and was touched within five minutes, or
 *     this tab is in a call, a voice channel or a stage (also in the
 *     background: the end of the call counts as a touch);
 *   - away: in front, untouched for five to thirty minutes;
 *   - gone: everything else, at once. The server waits a moment before others
 *     see that somebody has gone, so nothing waits here.
 *
 * "In front" is a visible tab, or in the desktop app a window that is on the
 * screen of an unlocked computer (lib/onScreen). A desktop app from before
 * that can't say so: there the window counts as in front while it has the
 * focus, and for five minutes after it has lost it (watchFocus).
 *
 * usePresenceActivity wires this to the page and the gateway. Pure apart from
 * the injected clock, so the transitions are unit-tested.
 */

/** In front but not touched for this long: away. The same on every app. */
export const AWAY_AFTER_MS = 5 * 60_000;

/** In front but not touched for this long: gone. */
export const GONE_AFTER_MS = 30 * 60_000;

/** How long a window that only tells its focus counts as in front without it. */
export const UNFOCUSED_MS = 5 * 60_000;

/** Input closer than this to the last one isn't re-recorded while active:
 *  pointermove and friends fire at frame rate, and second precision is
 *  plenty against a five-minute window. */
export const INPUT_THROTTLE_MS = 1_000;

export type DeviceState = 'active' | 'away' | 'gone';

export interface ActivityClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realClock: ActivityClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface DeviceActivityOptions {
  /** Whether Zekktris is in front right now. */
  inFront: boolean;
  /** Called each time the state changes, never with a repeat. */
  onChange: (state: DeviceState) => void;
  clock?: ActivityClock;
}

export class DeviceActivity {
  private readonly clock: ActivityClock;
  private readonly onChange: (state: DeviceState) => void;
  private inFront: boolean;
  private inCall = false;
  /** Since when the window has been without the focus, where that is all we
   *  know of it (watchFocus); null while it has it. */
  private unfocusedAt: number | null = null;
  /** Opening the app is a touch: the time starts fresh. */
  private lastInput: number;
  private current: DeviceState;
  private timer: unknown = null;
  private disposed = false;

  constructor(opts: DeviceActivityOptions) {
    this.clock = opts.clock ?? realClock;
    this.onChange = opts.onChange;
    this.inFront = opts.inFront;
    this.lastInput = this.clock.now();
    this.current = this.compute();
    this.arm(this.current);
  }

  state(): DeviceState {
    return this.current;
  }

  /** Somebody touched this page: pointer, key, wheel or finger. */
  input(): void {
    if (this.disposed || !this.inFront) return;
    const now = this.clock.now();
    if (this.current === 'active' && now - this.lastInput < INPUT_THROTTLE_MS) return;
    this.lastInput = now;
    // The mouse over a window without the focus: it is on the screen.
    if (this.unfocusedAt !== null) this.unfocusedAt = now;
    // Still in use: the timer that runs looks again when it is due, so a
    // moving mouse doesn't set one each second.
    if (this.current !== 'active') this.update();
  }

  /** The tab or the window came in front, or went. Coming is a touch. */
  setInFront(inFront: boolean): void {
    if (this.disposed || inFront === this.inFront) return;
    this.inFront = inFront;
    if (inFront) this.lastInput = this.clock.now();
    this.update();
  }

  /** For a window that can't say whether it is on the screen. Getting the
   *  focus is a touch. */
  setFocused(focused: boolean): void {
    if (this.disposed || focused === (this.unfocusedAt === null)) return;
    const now = this.clock.now();
    this.unfocusedAt = focused ? null : now;
    if (focused) this.lastInput = now;
    this.update();
  }

  /** Whether this tab is in a call, a voice channel or a stage. */
  setInCall(inCall: boolean): void {
    if (this.disposed || inCall === this.inCall) return;
    this.inCall = inCall;
    if (!inCall) this.lastInput = this.clock.now();
    this.update();
  }

  /** Looks at the clock now. The timers of a computer that slept are late. */
  check(): void {
    if (!this.disposed) this.update();
  }

  dispose(): void {
    this.disposed = true;
    this.disarm();
  }

  private compute(): DeviceState {
    if (this.inCall) return 'active';
    const now = this.clock.now();
    if (!this.inFront || (this.unfocusedAt !== null && now - this.unfocusedAt >= UNFOCUSED_MS)) return 'gone';
    const untouched = now - this.lastInput;
    return untouched < AWAY_AFTER_MS ? 'active' : untouched < GONE_AFTER_MS ? 'away' : 'gone';
  }

  private update(): void {
    const next = this.compute();
    this.disarm();
    this.arm(next);
    if (next === this.current) return;
    this.current = next;
    this.onChange(next);
  }

  /** While the state can change by the clock alone, one timer for the next
   *  moment it might. Then it looks again. */
  private arm(state: DeviceState): void {
    if (this.inCall || state === 'gone') return;
    const next = Math.min(
      this.lastInput + (state === 'active' ? AWAY_AFTER_MS : GONE_AFTER_MS),
      this.unfocusedAt === null ? Infinity : this.unfocusedAt + UNFOCUSED_MS,
    );
    this.timer = this.clock.setTimeout(() => this.update(), Math.max(0, next - this.clock.now()));
  }

  private disarm(): void {
    if (this.timer === null) return;
    this.clock.clearTimeout(this.timer);
    this.timer = null;
  }
}

// ── Self status ───────────────────────────────────────────────────────────

export type ChosenStatus = 'online' | 'idle' | 'dnd' | 'invisible';
export type EffectiveStatus = ChosenStatus | 'offline';

/** The status fields of a SelfUser (REST / READY snapshot). */
export interface SelfStatusFields {
  /** The stored pick on a current server: == chosenStatus, except during a
   *  pre-update client's automatic away ('idle' here, chosenStatus 'online'),
   *  so read chosenStatus first. On a server from before `effectiveStatus`
   *  existed it was the effective status; on a server without multi-device
   *  presence, the single status column. */
  status: EffectiveStatus;
  chosenStatus?: ChosenStatus;
  effectiveStatus?: EffectiveStatus;
}

/**
 * What the status picker shows: the CHOSEN status — `chosenStatus ?? status`.
 * A server that predates multi-device presence sends no chosenStatus — there
 * `status` is the pick (an 'offline' there can only be a stale snapshot; show
 * Online).
 */
export function chosenStatusOf(user: SelfStatusFields): ChosenStatus {
  if (user.chosenStatus) return user.chosenStatus;
  return user.status === 'offline' ? 'online' : user.status;
}

/**
 * Our EFFECTIVE status (own dot) from a REST / READY snapshot of the self
 * user: `effectiveStatus ?? status`. A current server sends the pick in
 * `status` (older iOS / Android builds read it as such) and the effective
 * value in `effectiveStatus`; servers before that sent the effective value
 * in `status` and no `effectiveStatus`. Only a fallback: once this device
 * has our own PRESENCE_UPDATE frame, the frame wins (resolveSelfStatus).
 */
export function effectiveStatusOf(user: SelfStatusFields): EffectiveStatus {
  return user.effectiveStatus ?? user.status;
}

/** PRESENCE_UPDATE dispatch payload, as it reaches the user's own devices. */
export interface PresenceUpdateFrame {
  user_id: string;
  status: 'online' | 'idle' | 'dnd' | 'offline';
  guild_id: string | null;
  /** Only on the guild_id=null frame to the subject's own connections. */
  chosen_status?: ChosenStatus;
}

/** Our own status as the server last told this device. */
export interface SelfStatus {
  userId: string;
  /** Effective, UNMASKED: a chosen Invisible reads 'invisible', not 'offline'. */
  status: EffectiveStatus;
  chosenStatus: ChosenStatus;
}

/**
 * Our own status from a PRESENCE_UPDATE, or null when the frame isn't the one
 * that says it. The server sends one frame per shared guild plus a
 * guild_id=null one, and only that last one — to our own connections — carries
 * chosen_status; a server without multi-device presence never sends it, so
 * there the auth user's fields stay the source. `status` in it is masked
 * ('invisible' reads 'offline'); a user who chose Invisible keeps seeing their
 * own dot as invisible.
 */
export function selfStatusFromFrame(selfId: string, d: PresenceUpdateFrame): SelfStatus | null {
  if (!selfId || d.user_id !== selfId || d.guild_id != null || !d.chosen_status) return null;
  const status: EffectiveStatus =
    d.chosen_status === 'invisible' && d.status === 'offline' ? 'invisible' : d.status;
  return { userId: selfId, status, chosenStatus: d.chosen_status };
}

/**
 * Holds the latest SelfStatus — deliberately OUTSIDE the auth user. The
 * effective status now changes on every tab hide / show and input lapse, on
 * every device; the auth user object is a dependency of the app's bootstrap,
 * gateway-subscription and typing effects, so replacing it that often
 * refetched guilds, DMs, read states (… 8 REST calls) and wiped typing
 * indicators each time. Only the components that draw our status subscribe
 * here. A REST snapshot of the user (boot hydration, READY) can't overwrite
 * it either: those are taken before this device's own connect recomputes the
 * status, so they can land after — and be older than — the frame.
 */
export class SelfStatusStore {
  private value: SelfStatus | null = null;
  private readonly listeners = new Set<() => void>();

  get = (): SelfStatus | null => this.value;

  set(next: SelfStatus): void {
    const v = this.value;
    if (
      v &&
      v.userId === next.userId &&
      v.status === next.status &&
      v.chosenStatus === next.chosenStatus
    ) {
      return;
    }
    this.value = next;
    for (const l of this.listeners) l();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
}

/**
 * The status our own dot shows and the one the picker shows: the server's
 * latest word for this user when we have it, else the auth user's snapshot
 * (an older server, or before the first frame after connecting).
 */
export function resolveSelfStatus(
  user: { id: string } & SelfStatusFields,
  live: SelfStatus | null,
): { status: EffectiveStatus; chosenStatus: ChosenStatus } {
  if (live && live.userId === user.id) {
    return { status: live.status, chosenStatus: live.chosenStatus };
  }
  return { status: effectiveStatusOf(user), chosenStatus: chosenStatusOf(user) };
}
