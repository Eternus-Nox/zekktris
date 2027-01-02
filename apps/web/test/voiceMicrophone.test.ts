/* When the microphone is open (src/lib/voice.ts).
 *
 * It is open exactly while everything lets it be: the right to talk in this
 * call, which the server gives and takes, the mute button, deafen, and in
 * push-to-talk the key. These drive the real voice.ts against a stand-in for
 * livekit-client that does with permissions what LiveKit does: what may no
 * longer be sent is unpublished, and stays so when the right comes back. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  type Publication = { kind: string; source: string; isMuted: boolean; track: object; mute(): Promise<void>; unmute(): Promise<void> };
  type Listener = (...args: unknown[]) => void;
  type Permissions = { canPublish: boolean; canPublishSources: number[] };
  const state = {
    room: null as null | { connected: boolean; localParticipant: any; emit: (event: string, ...args: unknown[]) => void },
    /** How often the device was asked for: before the call, and to publish it. */
    asked: 0,
    opened: 0,
    permissions: { canPublish: true, canPublishSources: [] } as Permissions,
    connect: async (): Promise<void> => {},
    /** Before a new microphone is published. */
    publish: async (): Promise<void> => {},
    /** Before the camera does as it's told. */
    camera: async (): Promise<void> => {},
  };
  const newRoom = () => {
    const listeners = new Map<string, Listener[]>();
    const localParticipant = {
      identity: 'me',
      permissions: undefined as Permissions | undefined,
      trackPublications: new Map<string, Publication>(),
      on() {},
      off() {},
      async setMicrophoneEnabled(on: boolean) {
        const there = this.trackPublications.get('mic');
        if (there) await (on ? there.unmute() : there.mute());
        else if (on) {
          state.opened += 1;
          await state.publish();
          if (!this.permissions!.canPublish) throw new Error('insufficient permissions');
          published('mic', 'audio', 'microphone');
        }
      },
      async setCameraEnabled(on: boolean) {
        const there = this.trackPublications.get('camera');
        await state.camera();
        if (there) await (on ? there.unmute() : there.mute());
        else if (on) published('camera', 'video', 'camera');
      },
    };
    const published = (name: string, kind: string, source: string) => {
      const publication: Publication = {
        kind,
        source,
        isMuted: false,
        track: {},
        async mute() {
          this.isMuted = true;
        },
        async unmute() {
          this.isMuted = false;
        },
      };
      localParticipant.trackPublications.set(name, publication);
      room.emit('LocalTrackPublished', publication, localParticipant);
    };
    const room = {
      connected: false,
      localParticipant,
      remoteParticipants: new Map(),
      emit: (event: string, ...args: unknown[]) => (listeners.get(event) ?? []).forEach((listener) => listener(...args)),
      on(event: string, listener: Listener) {
        listeners.set(event, [...(listeners.get(event) ?? []), listener]);
        return this;
      },
      off: () => room,
      async connect() {
        await state.connect();
        localParticipant.permissions = state.permissions;
        room.connected = true;
      },
      async disconnect() {
        room.connected = false;
        localParticipant.trackPublications.clear();
      },
      async switchActiveDevice() {},
    };
    state.room = room;
    return room;
  };
  return { state, newRoom };
});

vi.mock('livekit-client', () => {
  const names = new Proxy({}, { get: (_target, name) => String(name) });
  return {
    Room: function Room() {
      return h.newRoom();
    },
    RoomEvent: names,
    ParticipantEvent: names,
    ExternalE2EEKeyProvider: class {},
    isE2EESupported: () => true,
    ScreenSharePresets: { h720fps15: {} },
    VideoPresets: {},
  };
});
vi.mock('../src/lib/sounds', () => ({ primeSounds: () => {}, playCallConnect: () => {}, playCallEnd: () => {} }));
vi.mock('../src/lib/callBackground', () => ({
  enterCallBackgroundMode: async () => {},
  exitCallBackgroundMode: async () => {},
}));
vi.mock('../src/lib/e2ee', () => ({ getCallKeyString: async () => null }));
vi.mock('../src/lib/mediaSupport', () => ({ isMediaCaptureAvailable: () => true, mediaUnavailableMessage: () => '' }));
vi.mock('../src/lib/voiceQuality', () => ({
  getCurrentPreset: () => ({ audioChannels: 1, audioBitrate: 32_000, videoWidth: 1280, videoHeight: 720, videoBitrate: 1_500_000 }),
}));
vi.mock('../src/lib/voicePrefs', () => ({
  getVoicePrefs: () => ({ echoCancellation: true, noiseSuppression: false, gainMode: 'agc' }),
  computeUserGain: () => 1,
  subscribeVoicePrefs: () => () => {},
}));
vi.mock('../src/lib/manualGain', () => ({ activateManualGain: async () => {}, deactivateManualGain: () => {} }));

const pass = (video: object): string => `x.${btoa(JSON.stringify({ video })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}.x`;
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

type Voice = typeof import('../src/lib/voice');
let voice: Voice;
let news: string[];
let errors: string[];
let keys: Map<string, (event: object) => void>;

/** The server has let us in. */
const connect = (args: Partial<Parameters<Voice['connectToVoice']>[0]> = {}) =>
  voice.connectToVoice({ token: pass({ canPublish: true }), wsUrl: 'wss://example.invalid', channelId: 'here', ...args });
const join = (args: Parameters<typeof connect>[0] = {}) => {
  voice.claimVoiceChannel(args.channelId ?? 'here');
  return connect(args);
};
const noMicrophone = async () => {
  throw Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
};

/** LiveKit is told what we may send now. */
const permit = async (canPublish: boolean, canPublishSources: number[] = []): Promise<void> => {
  const { localParticipant, emit } = h.state.room!;
  const before = localParticipant.permissions;
  h.state.permissions = { canPublish, canPublishSources };
  if (!canPublish) localParticipant.trackPublications.clear();
  localParticipant.permissions = h.state.permissions;
  emit('ParticipantPermissionsChanged', before, localParticipant);
  await settle();
};
const isHeard = () => h.state.room?.localParticipant.trackPublications.get('mic')?.isMuted === false;
const isSeen = () => h.state.room?.localParticipant.trackPublications.get('camera')?.isMuted === false;
/** A media server says "switch it on", and LiveKit's library does this then. */
const switchOn = (which: 'mic' | 'camera'): Promise<void> => h.state.room!.localParticipant.trackPublications.get(which).unmute();
const isPublished = () => h.state.room!.localParticipant.trackPublications.has('mic');
const press = async (event: 'keydown' | 'keyup' | 'blur', code = 'Space') => {
  const preventDefault = vi.fn();
  keys.get(event)!({ code, target: null, preventDefault });
  await settle();
  return preventDefault.mock.calls.length > 0;
};

beforeEach(async () => {
  const stored = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
  keys = new Map();
  vi.stubGlobal('window', {
    setInterval: (run: () => void, ms: number) => Number(setInterval(run, ms)),
    clearInterval: (id: number) => clearInterval(id),
    setTimeout: (run: () => void, ms: number) => Number(setTimeout(run, ms)),
    clearTimeout: (id: number) => clearTimeout(id),
    addEventListener: (event: string, listener: (event: object) => void) => void keys.set(event, listener),
    removeEventListener() {},
  });
  vi.stubGlobal('document', {
    body: { appendChild() {} },
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
    visibilityState: 'visible',
  });
  vi.stubGlobal('navigator', {
    userAgent: 'node',
    mediaDevices: {
      getUserMedia: async () => {
        h.state.asked += 1;
        return { getTracks: () => [] };
      },
      enumerateDevices: async () => [],
    },
  });
  Object.assign(h.state, {
    room: null,
    asked: 0,
    opened: 0,
    permissions: { canPublish: true, canPublishSources: [] },
    connect: async () => {},
    publish: async () => {},
    camera: async () => {},
  });
  vi.resetModules();
  voice = await import('../src/lib/voice');
  news = [];
  errors = [];
  voice.subscribeMicrophoneNews((what) => news.push(what));
  voice.subscribeVoiceError((err) => errors.push(err.message));
});

afterEach(async () => {
  await voice.disconnectVoice();
  vi.unstubAllGlobals();
});

describe('someone who may talk', () => {
  it('is heard as soon as they are in', async () => {
    await join();
    expect(isHeard()).toBe(true);
    expect(voice.getCallRights()).toEqual({ microphone: true, camera: true, screen: true });
    expect(voice.isMicMuted()).toBe(false);
  });

  it('is silenced and heard again, as the right goes and comes', async () => {
    await join();
    await permit(false);
    expect(voice.getCallRights()).toEqual({ microphone: false, camera: false, screen: false });
    expect(news).toEqual(['taken']);
    expect(h.state.room!.connected).toBe(true);

    await permit(true);
    expect(isHeard()).toBe(true);
    expect(news).toEqual(['taken', 'on']);
    expect(errors).toEqual([]);
  });

  it('stays muted, if they were when the right went', async () => {
    await join();
    await voice.setMicMuted(true);
    await permit(false);
    await permit(true);
    expect(isHeard()).toBe(false);
    expect(news).toEqual(['taken', 'back']);

    await voice.setMicMuted(false);
    expect(isHeard()).toBe(true);
  });

  it('stays deafened and closed, and is back when they listen again', async () => {
    await join();
    await voice.setDeafened(true);
    await permit(false);
    await permit(true);
    expect(isHeard()).toBe(false);
    await voice.setMicMuted(false);
    expect(isHeard()).toBe(false);
    await voice.setDeafened(false);
    expect(isHeard()).toBe(true);
  });

  it('hears why, if the microphone does not open again, and is muted then', async () => {
    await join();
    await permit(false);
    h.state.publish = noMicrophone;
    await permit(true);
    expect(errors).toEqual([expect.stringContaining('Microphone permission denied')]);
    expect(news).toEqual(['taken', 'back']);
    expect(voice.getMuteForServer()).toBe(true);
    expect(h.state.room!.connected).toBe(true);

    await expect(voice.setMicMuted(false)).rejects.toThrow('Microphone permission denied');
    expect(voice.isMicMuted()).toBe(true);
    h.state.publish = async () => {};
    await voice.setMicMuted(false);
    expect(isHeard()).toBe(true);
  });

  it('listens again, even if the microphone is gone meanwhile', async () => {
    await join();
    await voice.setDeafened(true);
    h.state.room!.localParticipant.trackPublications.clear();
    h.state.publish = noMicrophone;
    await voice.setDeafened(false);
    expect(voice.isDeafened()).toBe(false);
    expect(voice.getMuteForServer()).toBe(true);
    expect(errors).toEqual([expect.stringContaining('Microphone permission denied')]);
  });

  it('hears nothing, if the right went again before the microphone was open', async () => {
    await join();
    await permit(false);
    let go = () => {};
    h.state.publish = () => new Promise<void>((resolve) => (go = resolve));
    await permit(true);
    await permit(false);
    go();
    await settle();
    expect(news).toEqual(['taken', 'taken']);
    expect(errors).toEqual([]);
    expect(isHeard()).toBe(false);
  });

  it('is told apart by what may be sent', async () => {
    h.state.permissions = { canPublish: true, canPublishSources: [2] };
    await join();
    expect(voice.getCallRights()).toEqual({ microphone: true, camera: false, screen: false });
    expect(isHeard()).toBe(true);
    await permit(true, [1, 3]);
    expect(voice.getCallRights()).toEqual({ microphone: false, camera: true, screen: true });
    await voice.disconnectVoice();
    expect(voice.getCallRights()).toEqual({ microphone: true, camera: true, screen: true });
  });

  it('sees each change on screen', async () => {
    await join();
    const seen: unknown[] = [];
    const stop = voice.subscribeOwnState(() =>
      seen.push([voice.getCallRights().microphone, voice.isMicMuted(), voice.isDeafened()]),
    );
    await permit(false);
    await permit(true);
    await voice.setMicMuted(true);
    await voice.setDeafened(true);
    expect(seen).toEqual([[false, false, false], [true, false, false], [true, true, false], [true, true, true]]);
    stop();
    await voice.setDeafened(false);
    expect(seen).toHaveLength(4);
  });

  it('keeps the same rights object while nothing changes', async () => {
    await join();
    const rights = voice.getCallRights();
    await voice.setMicMuted(true);
    await permit(true, [1, 2, 3]);
    expect(voice.getCallRights()).toBe(rights);
  });
});

describe('someone who may only listen', () => {
  beforeEach(() => {
    h.state.permissions = { canPublish: false, canPublishSources: [] };
  });

  it('comes in, and is not even asked for the microphone', async () => {
    await join({ token: pass({ canPublish: false }) });
    expect(h.state.room!.connected).toBe(true);
    expect(h.state.asked + h.state.opened).toBe(0);
    expect(isPublished()).toBe(false);
    expect(voice.getCallRights().microphone).toBe(false);
  });

  it('is asked, if the pass says that they may talk', async () => {
    await join({ token: pass({ canPublish: true, canPublishSources: ['microphone'] }) });
    expect(h.state.asked).toBe(1);
    expect(h.state.room!.connected).toBe(true);
    await voice.disconnectVoice();
    await join({ token: pass({ canPublish: true, canPublishSources: ['camera'] }) });
    expect(h.state.asked).toBe(1);
    await voice.disconnectVoice();
    await join({ token: 'something else' });
    expect(h.state.asked).toBe(2);
  });

  it('is not heard the moment they may talk: their microphone was never open', async () => {
    await join();
    await permit(true);
    expect(isPublished()).toBe(false);
    expect(voice.isMicMuted()).toBe(true);
    expect(news).toEqual(['back']);

    await voice.setMicMuted(false);
    expect(isHeard()).toBe(true);
  });

  it('cannot open it by its button or by listening again', async () => {
    await join();
    await voice.setDeafened(true);
    await voice.setDeafened(false);
    expect(voice.isMicMuted()).toBe(true);
    await voice.setMicMuted(false);
    expect(h.state.opened).toBe(0);
    expect(errors).toEqual([]);
  });

  it('is not muted for the server, which would take them for away', async () => {
    await join();
    expect(voice.isMicMuted()).toBe(true);
    expect(voice.getMuteForServer()).toBe(false);
    await permit(true);
    expect(voice.getMuteForServer()).toBe(true);
  });

  it('stays in, if the right goes just as the microphone opens', async () => {
    h.state.permissions = { canPublish: true, canPublishSources: [] };
    h.state.publish = () => permit(false);
    await join();
    expect(h.state.room!.connected).toBe(true);
    expect(isPublished()).toBe(false);
  });
});

describe('push-to-talk', () => {
  beforeEach(() => {
    localStorage.setItem('zekktris.audio.mode', 'ptt');
  });

  it('is open while the key is down', async () => {
    await join();
    expect(isPublished()).toBe(true);
    expect(isHeard()).toBe(false);
    expect(await press('keydown')).toBe(true);
    expect(isHeard()).toBe(true);
    await press('keyup');
    expect(isHeard()).toBe(false);
    await press('keydown');
    await press('blur');
    expect(isHeard()).toBe(false);
  });

  it('is not opened by a button, nor by the key while muted or deafened', async () => {
    await join();
    await voice.setMicMuted(true);
    expect(await press('keydown')).toBe(false);
    expect(isHeard()).toBe(false);
    await press('keyup');
    await voice.setMicMuted(false);
    expect(isHeard()).toBe(false);
    await voice.setDeafened(true);
    await press('keydown');
    await press('keyup');
    await voice.setDeafened(false);
    expect(isHeard()).toBe(false);
    await press('keydown');
    expect(isHeard()).toBe(true);
  });

  it('waits for the key again once the right is back', async () => {
    h.state.permissions = { canPublish: false, canPublishSources: [] };
    await join();
    expect(await press('keydown')).toBe(false);
    expect(h.state.opened).toBe(0);
    await permit(true);
    expect(isPublished()).toBe(true);
    expect(isHeard()).toBe(false);
    expect(voice.isMicMuted()).toBe(false);
    expect(news).toEqual(['back']);
    await press('keydown');
    expect(isHeard()).toBe(true);
  });

  it('leaves the key alone outside of a call', async () => {
    await join();
    await voice.disconnectVoice();
    expect(await press('keydown')).toBe(false);
  });

  it('opens when it is switched off, but not for someone who muted themself', async () => {
    await join();
    voice.setAudioMode('vad');
    await settle();
    expect(isHeard()).toBe(true);
    voice.setAudioMode('ptt');
    await settle();
    expect(isHeard()).toBe(false);
    await voice.setMicMuted(true);
    voice.setAudioMode('vad');
    await settle();
    expect(isHeard()).toBe(false);
  });
});

describe('someone who muted themself', () => {
  it('stays it when somebody moves them, and is not asked for the microphone', async () => {
    await join({ muted: true });
    expect(h.state.asked).toBe(0);
    expect(isPublished()).toBe(false);
    expect(voice.isMicMuted()).toBe(true);
    await voice.setMicMuted(false);
    expect(isHeard()).toBe(true);
  });

  it('stays deafened too', async () => {
    await join({ muted: true, deafened: true });
    expect(voice.isDeafened()).toBe(true);
    expect(isPublished()).toBe(false);
    await voice.setDeafened(false);
    expect(isHeard()).toBe(true);
  });

  it('may have done so as soon as the server had let them in', async () => {
    voice.claimVoiceChannel('here');
    await voice.setMicMuted(true);
    await connect();
    expect(isHeard()).toBe(false);
    expect(voice.isMicMuted()).toBe(true);
  });

  it('may have done so while they were still in another call', async () => {
    await join();
    voice.claimVoiceChannel('there');
    await voice.setDeafened(true);
    await connect({ channelId: 'there' });
    expect(voice.isDeafened()).toBe(true);
    expect(isHeard()).toBe(false);
  });

  it('may have done so before the call was there', async () => {
    let go = () => {};
    h.state.connect = () => new Promise<void>((resolve) => (go = resolve));
    const joining = join();
    await settle();
    await voice.setMicMuted(true);
    go();
    await joining;
    expect(isHeard()).toBe(false);
    expect(voice.isMicMuted()).toBe(true);
  });

  it('may have done so while the microphone was opening', async () => {
    let go = () => {};
    h.state.publish = () => new Promise<void>((resolve) => (go = resolve));
    const joining = join();
    await settle();
    void voice.setMicMuted(true);
    go();
    await joining;
    expect(isHeard()).toBe(false);
  });

  it('starts the next call unmuted, as the server has it', async () => {
    await join();
    await voice.setDeafened(true);
    await join({ channelId: 'there' });
    expect(voice.isMicMuted()).toBe(false);
    expect(voice.isDeafened()).toBe(false);
    expect(isHeard()).toBe(true);
    await voice.setDeafened(true);
    await voice.disconnectVoice();
    expect(voice.isDeafened()).toBe(false);
    // For the call another device of theirs was in.
    await voice.setDeafened(true);
    voice.claimVoiceChannel('here');
    expect(voice.isDeafened()).toBe(false);
  });

  it('stays it in the call they are in, if the next one fails', async () => {
    await join();
    await voice.setMicMuted(true);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: noMicrophone } });
    await expect(join({ channelId: 'there' })).rejects.toThrow('Microphone permission denied');
    expect(h.state.room!.connected).toBe(true);
    expect(voice.isMicMuted()).toBe(true);
  });
});

describe('a media server that switches things on', () => {
  const SAID = (what: string) => `The call server tried to switch on your ${what}. It stays off.`;

  it('gets nothing from someone who muted themself, and they are told', async () => {
    await join();
    await voice.setMicMuted(true);
    await switchOn('mic');
    expect(isHeard()).toBe(false);
    expect(errors).toEqual([SAID('microphone')]);
    await voice.setMicMuted(false);
    expect(isHeard()).toBe(true);
    await switchOn('mic');
    expect(isHeard()).toBe(true);
    expect(errors).toHaveLength(1);
  });

  it('gets nothing while they are deafened, nor between two presses of the key', async () => {
    await join();
    await voice.setDeafened(true);
    await switchOn('mic');
    expect(isHeard()).toBe(false);
    await voice.setDeafened(false);
    expect(isHeard()).toBe(true);
    voice.setAudioMode('ptt');
    await settle();
    await switchOn('mic');
    expect(isHeard()).toBe(false);
    await press('keydown');
    expect(isHeard()).toBe(true);
  });

  it('gets no picture either', async () => {
    await join();
    await voice.setCameraEnabled(true);
    expect(isSeen()).toBe(true);
    await voice.setCameraEnabled(false);
    await switchOn('camera');
    expect(isSeen()).toBe(false);
    expect(errors).toEqual([SAID('camera')]);
    await voice.setCameraEnabled(true);
    expect(isSeen()).toBe(true);
  });

  it('gets nothing from a microphone that was published anew', async () => {
    await join();
    await permit(false);
    await permit(true);
    await voice.setMicMuted(true);
    await switchOn('mic');
    expect(isHeard()).toBe(false);
  });

  it('is not blamed for a press that the next one has overtaken', async () => {
    await join();
    await voice.setCameraEnabled(true);
    await voice.setCameraEnabled(false);
    let go = () => {};
    h.state.camera = () => new Promise<void>((resolve) => (go = resolve));
    const on = voice.setCameraEnabled(true);
    const first = go;
    const off = voice.setCameraEnabled(false);
    first();
    await settle();
    go();
    await Promise.all([on, off]);
    expect(isSeen()).toBe(false);
    expect(errors).toEqual([]);
    h.state.camera = async () => {};
    await switchOn('camera');
    expect(errors).toEqual([SAID('camera')]);
  });
});
