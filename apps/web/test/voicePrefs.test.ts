import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = 'zekktris.voice.prefs.v1';

/** The page is loaded with what `saved` holds. */
async function load(saved: Map<string, string>) {
  vi.resetModules();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => void saved.set(key, value),
    removeItem: (key: string) => void saved.delete(key),
  });
  const prefs = await import('../src/lib/voicePrefs');
  const sent: unknown[] = [];
  const line = { isUp: true };
  const connect = () =>
    prefs.setVoicePrefsSyncer(async (state) => {
      if (!line.isUp) throw new Error('offline');
      sent.push(JSON.parse(JSON.stringify(state)));
    });
  connect();
  return { ...prefs, sent, line, connect };
}

describe('whose voice settings', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('a change is saved, and sent once a drag is over', async () => {
    const saved = new Map([[KEY, JSON.stringify({ perUser: { '7': { muted: true, volume: 1 } } })]]);
    const { setMasterVolume, sent } = await load(saved);
    setMasterVolume(0.5);
    setMasterVolume(0.4);
    vi.advanceTimersByTime(600);
    expect(sent).toMatchObject([{ masterVolume: 0.4, perUser: { '7': { muted: true } } }]);
    expect(JSON.parse(saved.get(KEY)!)).toMatchObject({ masterVolume: 0.4 });
  });

  it('whom the last one muted is not muted for the next', async () => {
    const saved = new Map([[KEY, JSON.stringify({ perUser: { '7': { muted: true, volume: 1 } }, masterVolume: 0.2 })]]);
    const { forgetVoicePrefs, getVoicePrefs, hydrateVoicePrefs, computeUserGain } = await load(saved);
    forgetVoicePrefs();
    expect(saved.size).toBe(0);
    hydrateVoicePrefs({}); // A new account.
    expect(getVoicePrefs().perUser).toEqual({});
    expect(computeUserGain('7')).toBe(1);
  });

  it('every setting comes back from the account', async () => {
    const saved = new Map<string, string>();
    const { forgetVoicePrefs, getVoicePrefs, hydrateVoicePrefs } = await load(saved);
    const theirs = {
      perUser: { '7': { muted: true, volume: 0.5 } },
      masterVolume: 0.4,
      micGain: 1.5,
      noiseSuppression: false,
      echoCancellation: false,
      gainMode: 'manual',
      noiseGateThreshold: 0.12,
    };
    expect(Object.keys(theirs).sort()).toEqual(Object.keys(getVoicePrefs()).sort());
    forgetVoicePrefs();
    hydrateVoicePrefs(theirs);
    expect(getVoicePrefs()).toEqual(theirs);
  });

  it('nothing replaces what the account has before that is here', async () => {
    const saved = new Map<string, string>();
    const { hydrateVoicePrefs, setMasterVolume, setMicGain, sent } = await load(saved);
    setMasterVolume(0.5); // The server hasn't answered yet.
    vi.advanceTimersByTime(600);
    expect(sent).toEqual([]);
    expect(saved.size).toBe(0);
    hydrateVoicePrefs({ perUser: { '8': { muted: true, volume: 1 } }, micGain: 0.3, masterVolume: 0.8 });
    setMicGain(1.5);
    vi.advanceTimersByTime(600);
    expect(sent).toMatchObject([{ micGain: 1.5, masterVolume: 0.5, perUser: { '8': { muted: true } } }]);
  });

  it('what was changed before the answer came stays, and is sent with it', async () => {
    const { hydrateVoicePrefs, setUserMuted, resetUserPrefs, setUserVolume, getVoicePrefs, sent } = await load(new Map());
    setUserMuted('9', true);
    setUserVolume('10', 2);
    resetUserPrefs('10');
    hydrateVoicePrefs({ perUser: { '8': { muted: true, volume: 1 }, '10': { muted: true, volume: 1 } } });
    expect(getVoicePrefs().perUser).toEqual({ '8': { muted: true, volume: 1 }, '9': { muted: true, volume: 1 } });
    await vi.advanceTimersByTimeAsync(600);
    expect(sent).toMatchObject([{ perUser: { '8': { muted: true }, '9': { muted: true } } }]);
    // It has all of it now: another device's change counts from here on.
    hydrateVoicePrefs({ perUser: {} });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(getVoicePrefs().perUser).toEqual({});
    expect(sent).toHaveLength(1);
  });

  it('a change that could not be sent is sent again, and no answer undoes it meanwhile', async () => {
    const { hydrateVoicePrefs, setMasterVolume, setMicGain, getVoicePrefs, setVoicePrefsSyncer, connect, sent, line } = await load(new Map());
    hydrateVoicePrefs({ masterVolume: 1 });
    line.isUp = false;
    setMasterVolume(0.5);
    await vi.advanceTimersByTimeAsync(600);
    hydrateVoicePrefs({ masterVolume: 1 });
    expect(getVoicePrefs().masterVolume).toBe(0.5);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sent).toEqual([]);
    line.isUp = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toMatchObject([{ masterVolume: 0.5 }]);

    line.isUp = false;
    setMicGain(0.7);
    await vi.advanceTimersByTimeAsync(600);
    setVoicePrefsSyncer(null); // The token was renewed.
    line.isUp = true;
    connect();
    await vi.advanceTimersByTimeAsync(600);
    expect(sent).toMatchObject([{ masterVolume: 0.5 }, { masterVolume: 0.5, micGain: 0.7 }]);
  });
});
