import { describe, it, expect, beforeEach } from 'vitest';
import {
  DeviceActivity,
  AWAY_AFTER_MS,
  GONE_AFTER_MS,
  INPUT_THROTTLE_MS,
  UNFOCUSED_MS,
  chosenStatusOf,
  effectiveStatusOf,
  SelfStatusStore,
  resolveSelfStatus,
  selfStatusFromFrame,
  type ActivityClock,
  type DeviceState,
} from '../src/lib/presenceActivity';

// Device activity decides what this device says to the gateway: in use, away
// or not there. A fake clock drives the minutes.
class FakeClock implements ActivityClock {
  t = 1_000_000;
  private timers = new Map<number, { at: number; fn: () => void }>();
  private nextId = 1;
  now(): number {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { at: this.t + ms, fn });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number);
  }
  pending(): number {
    return this.timers.size;
  }
  /** Advance time, firing due timers in order (including ones they arm). */
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      let due: [number, { at: number; fn: () => void }] | null = null;
      for (const e of this.timers) {
        if (e[1].at <= end && (!due || e[1].at < due[1].at)) due = e;
      }
      if (!due) break;
      this.timers.delete(due[0]);
      this.t = Math.max(this.t, due[1].at);
      due[1].fn();
    }
    this.t = end;
  }
}

let clock: FakeClock;
let changes: DeviceState[];
function make(inFront = true): DeviceActivity {
  return new DeviceActivity({ inFront, clock, onChange: (s) => changes.push(s) });
}

beforeEach(() => {
  clock = new FakeClock();
  changes = [];
});

describe('DeviceActivity', () => {
  it('starts in use when it opens in front, gone when it opens hidden', () => {
    expect(make(true).state()).toBe('active');
    expect(make(false).state()).toBe('gone');
    expect(changes).toEqual([]); // the starting value is not a change
  });

  it('is away after five minutes without a touch, gone after thirty, and back at a touch', () => {
    const a = make();
    clock.advance(AWAY_AFTER_MS - 1);
    expect(a.state()).toBe('active');
    clock.advance(1);
    expect(a.state()).toBe('away');
    clock.advance(GONE_AFTER_MS - AWAY_AFTER_MS - 1);
    expect(a.state()).toBe('away');
    clock.advance(1);
    expect(a.state()).toBe('gone');
    expect(clock.pending()).toBe(0);
    a.input();
    expect(a.state()).toBe('active');
    expect(changes).toEqual(['away', 'gone', 'active']);
  });

  it('a touch while away starts the five minutes again', () => {
    const a = make();
    clock.advance(AWAY_AFTER_MS + 60_000);
    a.input();
    clock.advance(AWAY_AFTER_MS - 1);
    expect(a.state()).toBe('active');
    clock.advance(1);
    expect(a.state()).toBe('away');
    clock.advance(GONE_AFTER_MS - AWAY_AFTER_MS);
    expect(changes).toEqual(['away', 'active', 'away', 'gone']);
  });

  it('input pushes the deadline out without a timer per event', () => {
    const a = make();
    clock.advance(4 * 60_000);
    for (let i = 0; i < 50; i++) {
      a.input();
      clock.advance(10);
    }
    expect(clock.pending()).toBe(1); // still the single first timer
    clock.advance(AWAY_AFTER_MS - 4 * 60_000);
    expect(a.state()).toBe('active');
    clock.advance(4 * 60_000);
    expect(changes).toEqual(['away']);
  });

  it('throttles input while in use (no work per pointermove)', () => {
    const a = make();
    clock.advance(AWAY_AFTER_MS - INPUT_THROTTLE_MS);
    a.input(); // recorded: a second or more since the last one
    clock.advance(INPUT_THROTTLE_MS / 2);
    a.input(); // dropped — harmless, the previous one counts
    clock.advance(AWAY_AFTER_MS - INPUT_THROTTLE_MS / 2 - 1);
    expect(a.state()).toBe('active');
    clock.advance(1);
    expect(a.state()).toBe('away');
  });

  it('looks again when asked: the timers of a computer that slept are late', () => {
    const a = make();
    clock.t += GONE_AFTER_MS + 1; // asleep: the clock went on, the timers didn't
    expect(a.state()).toBe('active');
    a.check();
    expect(changes).toEqual(['gone']);
    expect(clock.pending()).toBe(0);
    a.input();
    a.dispose();
    a.check();
    expect(changes).toEqual(['gone', 'active']);
  });

  it('hidden is gone at once; in front again is in use', () => {
    const a = make();
    a.setInFront(false);
    expect(a.state()).toBe('gone');
    expect(clock.pending()).toBe(0); // nothing left running while hidden
    a.input(); // e.g. a stray event
    expect(a.state()).toBe('gone');
    clock.advance(GONE_AFTER_MS * 3);
    a.setInFront(true);
    expect(changes).toEqual(['gone', 'active']);
    // The time starts from the moment it came in front.
    clock.advance(AWAY_AFTER_MS);
    expect(changes).toEqual(['gone', 'active', 'away']);
  });

  it('is never away while hidden', () => {
    const a = make();
    clock.advance(AWAY_AFTER_MS);
    a.setInFront(false);
    clock.advance(GONE_AFTER_MS);
    expect(changes).toEqual(['away', 'gone']);
  });

  it('reports each change once, never a repeat', () => {
    const a = make();
    a.setInFront(false);
    a.setInFront(false);
    clock.advance(GONE_AFTER_MS);
    a.setInFront(true);
    a.input();
    clock.advance(INPUT_THROTTLE_MS);
    a.input();
    expect(changes).toEqual(['gone', 'active']);
  });

  it('a call keeps it in use, hidden or untouched, and its end is a touch', () => {
    const a = make();
    a.setInCall(true);
    clock.advance(GONE_AFTER_MS * 2);
    a.setInFront(false);
    clock.advance(GONE_AFTER_MS * 2);
    expect(a.state()).toBe('active');
    expect(changes).toEqual([]);
    a.setInFront(true);
    a.setInCall(false);
    clock.advance(AWAY_AFTER_MS - 1);
    expect(a.state()).toBe('active');
    clock.advance(1);
    expect(a.state()).toBe('away');
  });

  it('a call that ends in the background leaves it gone', () => {
    const a = make(false);
    a.setInCall(true);
    a.setInCall(false);
    expect(changes).toEqual(['active', 'gone']);
  });

  it('dispose stops the timer and further reports', () => {
    const a = make();
    a.dispose();
    expect(clock.pending()).toBe(0);
    a.setInFront(false);
    clock.advance(GONE_AFTER_MS);
    expect(changes).toEqual([]);
  });
});

describe('DeviceActivity: a window that only tells its focus (an older desktop app)', () => {
  it('counts as in front for five minutes without the focus', () => {
    const a = make();
    clock.advance(60_000);
    a.setFocused(false);
    clock.advance(UNFOCUSED_MS - 1);
    expect(a.state()).toBe('away'); // the last touch was a minute earlier
    clock.advance(1);
    expect(a.state()).toBe('gone');
    expect(clock.pending()).toBe(0);
    a.setFocused(true);
    expect(a.state()).toBe('active');
    expect(changes).toEqual(['away', 'gone', 'active']);
  });

  it('the mouse over it shows that it is on the screen', () => {
    const a = make();
    a.setFocused(false);
    clock.advance(4 * 60_000);
    a.input();
    clock.advance(4 * 60_000);
    expect(a.state()).toBe('active');
    clock.advance(60_000);
    expect(a.state()).toBe('gone');
  });

  it('with the focus it is like any other', () => {
    const a = make();
    a.setFocused(true);
    clock.advance(GONE_AFTER_MS);
    expect(changes).toEqual(['away', 'gone']);
    expect(a.state()).toBe('gone');
  });
});

describe('chosenStatusOf', () => {
  it('is the chosen status when the server sends one', () => {
    expect(chosenStatusOf({ status: 'idle', chosenStatus: 'online' })).toBe('online');
    expect(chosenStatusOf({ status: 'offline', chosenStatus: 'dnd' })).toBe('dnd');
    expect(chosenStatusOf({ status: 'invisible', chosenStatus: 'invisible' })).toBe('invisible');
  });

  it('falls back to status on an older server (offline shows as Online)', () => {
    expect(chosenStatusOf({ status: 'idle' })).toBe('idle');
    expect(chosenStatusOf({ status: 'offline' })).toBe('online');
  });
});

describe('effectiveStatusOf', () => {
  it('reads effectiveStatus when the server sends it', () => {
    expect(effectiveStatusOf({ status: 'online', chosenStatus: 'online', effectiveStatus: 'idle' })).toBe('idle');
    expect(effectiveStatusOf({ status: 'idle', chosenStatus: 'idle', effectiveStatus: 'offline' })).toBe('offline');
  });

  it('falls back to status on servers without it', () => {
    // Multi-device server before effectiveStatus: status was the effective one.
    expect(effectiveStatusOf({ status: 'idle', chosenStatus: 'online' })).toBe('idle');
    // Pre-multi-device server: one value.
    expect(effectiveStatusOf({ status: 'dnd' })).toBe('dnd');
  });
});

describe('selfStatusFromFrame', () => {
  it('takes our status and chosen status from our own guild_id=null frame', () => {
    expect(
      selfStatusFromFrame('1', { user_id: '1', status: 'idle', guild_id: null, chosen_status: 'online' }),
    ).toEqual({ userId: '1', status: 'idle', chosenStatus: 'online' });
  });

  it('ignores per-guild copies, other users, and frames from a server without chosen_status', () => {
    const d = { status: 'idle', chosen_status: 'online' } as const;
    expect(selfStatusFromFrame('1', { ...d, user_id: '1', guild_id: '9' })).toBeNull();
    expect(selfStatusFromFrame('1', { ...d, user_id: '2', guild_id: null })).toBeNull();
    expect(selfStatusFromFrame('', { ...d, user_id: '', guild_id: null })).toBeNull();
    expect(selfStatusFromFrame('1', { user_id: '1', status: 'idle', guild_id: null })).toBeNull();
  });

  it('unmasks invisible for our own dot', () => {
    expect(
      selfStatusFromFrame('1', { user_id: '1', status: 'offline', guild_id: null, chosen_status: 'invisible' }),
    ).toEqual({ userId: '1', status: 'invisible', chosenStatus: 'invisible' });
  });
});

describe('SelfStatusStore', () => {
  const frame = (status: 'online' | 'idle' | 'dnd', chosen: 'online' | 'dnd' = 'online') =>
    selfStatusFromFrame('1', { user_id: '1', status, guild_id: null, chosen_status: chosen })!;

  it('notifies only on a change', () => {
    const store = new SelfStatusStore();
    let calls = 0;
    const off = store.subscribe(() => calls++);
    store.set(frame('online'));
    store.set(frame('online'));
    expect(calls).toBe(1);
    store.set(frame('dnd', 'dnd'));
    expect(calls).toBe(2);
    off();
    store.set(frame('idle'));
    expect(calls).toBe(2);
  });

  it('follows back-to-back frames in order, including a flip back (A → B → A)', () => {
    // Each frame is applied as-is, never diffed against a render-time copy of
    // the user — two frames before a re-render must still end on the second.
    const store = new SelfStatusStore();
    store.set(frame('idle'));
    store.set(frame('online'));
    store.set(frame('idle'));
    expect(store.get()?.status).toBe('idle');
  });
});

describe('resolveSelfStatus', () => {
  const user = { id: '1', status: 'idle' as const, chosenStatus: 'online' as const };

  it('uses the auth user until the server has sent us our status', () => {
    expect(resolveSelfStatus(user, null)).toEqual({ status: 'idle', chosenStatus: 'online' });
    // Older server: no chosenStatus — status is the pick.
    expect(resolveSelfStatus({ id: '1', status: 'dnd' }, null)).toEqual({
      status: 'dnd',
      chosenStatus: 'dnd',
    });
  });

  it("reads a current server's snapshot: status is the pick, effectiveStatus the dot", () => {
    // Chose Online, every device idle. SelfUser.status carries the pick again
    // (older iOS / Android builds read it as such); the dot must not go green.
    expect(
      resolveSelfStatus({ id: '1', status: 'online', chosenStatus: 'online', effectiveStatus: 'idle' }, null),
    ).toEqual({ status: 'idle', chosenStatus: 'online' });
    // Invisible stays unmasked for ourselves.
    expect(
      resolveSelfStatus(
        { id: '1', status: 'invisible', chosenStatus: 'invisible', effectiveStatus: 'invisible' },
        null,
      ),
    ).toEqual({ status: 'invisible', chosenStatus: 'invisible' });
    // No device connected yet: the snapshot says offline; the picker still
    // shows the pick.
    expect(
      resolveSelfStatus({ id: '1', status: 'dnd', chosenStatus: 'dnd', effectiveStatus: 'offline' }, null),
    ).toEqual({ status: 'offline', chosenStatus: 'dnd' });
  });

  it('prefers the latest frame over a user snapshot that arrives after it', () => {
    // Boot hydration / READY are snapshotted before this device's own connect
    // recomputes the status; they can land after the frame and still say
    // 'idle'. The frame wins.
    const live = selfStatusFromFrame('1', {
      user_id: '1',
      status: 'online',
      guild_id: null,
      chosen_status: 'online',
    });
    expect(resolveSelfStatus(user, live)).toEqual({ status: 'online', chosenStatus: 'online' });
  });

  it('ignores a frame for another account (signed out and back in as someone else)', () => {
    const live = selfStatusFromFrame('2', {
      user_id: '2',
      status: 'dnd',
      guild_id: null,
      chosen_status: 'dnd',
    });
    expect(resolveSelfStatus(user, live)).toEqual({ status: 'idle', chosenStatus: 'online' });
  });
});
