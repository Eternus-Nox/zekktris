import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Just enough Web Audio for lib/sounds: oscillators are recorded. */
class FakeOsc {
  type = '';
  frequency = { value: 0 };
  started = false;
  stopped = false;
  onended: (() => void) | null = null;
  connect() {}
  start() {
    this.started = true;
  }
  stop() {
    this.stopped = true;
  }
}

class FakeCtx {
  static instances: FakeCtx[] = [];
  /** State a new context is born in (a gesture-less page: suspended). */
  static bornState: AudioContextState = 'running';
  /** Whether resume() works now (only inside a user gesture, in a browser). */
  static resumeAllowed = true;
  state: AudioContextState = FakeCtx.bornState;
  currentTime = 0;
  destination = {};
  oscillators: FakeOsc[] = [];
  resumeCalls = 0;
  constructor() {
    FakeCtx.instances.push(this);
  }
  resume() {
    this.resumeCalls += 1;
    if (FakeCtx.resumeAllowed) this.state = 'running';
    return Promise.resolve();
  }
  createOscillator() {
    const o = new FakeOsc();
    this.oscillators.push(o);
    return o;
  }
  createGain() {
    return {
      gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
      connect() {},
    };
  }
}

/** A document that records listeners and can fire them. */
function fakeDocument() {
  const listeners = new Map<string, Set<() => void>>();
  return {
    addEventListener(type: string, fn: () => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    fire(type: string) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn();
    },
    count(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

let doc: ReturnType<typeof fakeDocument>;

async function freshSounds() {
  // lib/sounds keeps its context and loops in module state: a fresh copy
  // per test.
  vi.resetModules();
  return import('../src/lib/sounds');
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeCtx.instances = [];
  FakeCtx.bornState = 'running';
  FakeCtx.resumeAllowed = true;
  doc = fakeDocument();
  vi.stubGlobal('window', { AudioContext: FakeCtx });
  vi.stubGlobal('document', doc);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('ringback', () => {
  it('plays 440 + 480 Hz every 4 s, never stacking a second loop', async () => {
    const sounds = await freshSounds();
    sounds.startRingback();
    sounds.startRingback();
    const ctx = FakeCtx.instances[0]!;
    expect(ctx.oscillators.map((o) => o.frequency.value)).toEqual([440, 480]);
    vi.advanceTimersByTime(4_000);
    expect(ctx.oscillators).toHaveLength(4);
    vi.advanceTimersByTime(8_000);
    expect(ctx.oscillators).toHaveLength(8);
    expect(sounds.isRingbackActive()).toBe(true);
  });

  it('stops at once: the burst in the air is cut and nothing more is scheduled', async () => {
    const sounds = await freshSounds();
    sounds.startRingback();
    const ctx = FakeCtx.instances[0]!;
    sounds.stopRingback();
    expect(ctx.oscillators.every((o) => o.stopped)).toBe(true);
    expect(sounds.isRingbackActive()).toBe(false);
    vi.advanceTimersByTime(20_000);
    expect(ctx.oscillators).toHaveLength(2);
    // Idempotent.
    sounds.stopRingback();
  });

  it('schedules nothing into a suspended context, then rings once the next gesture resumes it', async () => {
    FakeCtx.bornState = 'suspended';
    FakeCtx.resumeAllowed = false; // no gesture yet
    const sounds = await freshSounds();
    sounds.startRingback();
    const ctx = FakeCtx.instances[0]!;
    vi.advanceTimersByTime(12_000);
    // Bursts scheduled on a frozen clock would all sound at once on resume.
    expect(ctx.oscillators).toHaveLength(0);
    expect(doc.count('pointerdown')).toBe(1);
    // The user taps anywhere: the context may resume now.
    FakeCtx.resumeAllowed = true;
    doc.fire('pointerdown');
    expect(ctx.state).toBe('running');
    expect(doc.count('pointerdown')).toBe(0);
    vi.advanceTimersByTime(4_000);
    expect(ctx.oscillators).toHaveLength(2);
    sounds.stopRingback();
  });
});

describe('priming in the call button’s click', () => {
  it('creates and resumes the context right then', async () => {
    FakeCtx.bornState = 'suspended';
    const sounds = await freshSounds();
    sounds.primeSounds();
    const ctx = FakeCtx.instances[0]!;
    expect(ctx.resumeCalls).toBe(1);
    expect(ctx.state).toBe('running');
    // Later sounds reuse it.
    sounds.startRingback();
    expect(FakeCtx.instances).toHaveLength(1);
    expect(ctx.oscillators).toHaveLength(2);
    sounds.stopRingback();
  });

  it('arms one resume-on-gesture listener however often it is asked', async () => {
    FakeCtx.bornState = 'suspended';
    FakeCtx.resumeAllowed = false;
    const sounds = await freshSounds();
    sounds.primeSounds();
    sounds.primeSounds();
    sounds.playMessagePing();
    expect(doc.count('pointerdown')).toBe(1);
    expect(doc.count('keydown')).toBe(1);
    expect(doc.count('touchstart')).toBe(1);
  });
});
