/* Which speakers the settings offer, and whether a shared screen is heard (src/lib/voice.ts). */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Publication = { kind: string; source: string };
const h = vi.hoisted(() => ({ canChooseSpeaker: true, sharesSound: true }));

vi.mock('livekit-client', () => {
  const names = new Proxy({}, { get: (_target, name) => String(name) });
  class Room {
    remoteParticipants = new Map();
    localParticipant = {
      identity: 'me',
      trackPublications: new Map<string, Publication>([['mic', { kind: 'audio', source: 'microphone' }]]),
      on() {},
      off() {},
      async setMicrophoneEnabled() {},
      async setScreenShareEnabled(on: boolean) {
        this.trackPublications.delete('screen');
        this.trackPublications.delete('sound');
        if (on) this.trackPublications.set('screen', { kind: 'video', source: 'screen_share' });
        if (on && h.sharesSound) this.trackPublications.set('sound', { kind: 'audio', source: 'screen_share_audio' });
      },
    };
    on() {
      return this;
    }
    off() {
      return this;
    }
    async connect() {}
    async disconnect() {}
  }
  return {
    Room,
    RoomEvent: names,
    ParticipantEvent: names,
    ExternalE2EEKeyProvider: class {},
    isE2EESupported: () => true,
    ScreenSharePresets: { h720fps15: {} },
    VideoPresets: {},
    supportsAudioOutputSelection: () => h.canChooseSpeaker,
  };
});
vi.mock('../src/lib/sounds', () => ({ primeSounds: () => {}, playCallConnect: () => {}, playCallEnd: () => {} }));
vi.mock('../src/lib/callBackground', () => ({ enterCallBackgroundMode: async () => {}, exitCallBackgroundMode: async () => {} }));

const DEVICES = [
  { kind: 'audioinput', deviceId: 'm', label: 'Microphone' },
  { kind: 'audiooutput', deviceId: 's', label: 'Headphones' },
  { kind: 'videoinput', deviceId: 'c', label: 'Camera' },
];

let voice: typeof import('../src/lib/voice');
beforeEach(async () => {
  Object.assign(h, { canChooseSpeaker: true, sharesSound: true });
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal('window', { setInterval: () => 0, clearInterval() {}, setTimeout: () => 0, clearTimeout() {}, addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('document', { body: { appendChild() {} }, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' });
  vi.stubGlobal('navigator', { userAgent: 'node', mediaDevices: { enumerateDevices: async () => DEVICES, getUserMedia: async () => ({ getTracks: () => [] }) } });
  vi.resetModules();
  voice = await import('../src/lib/voice');
});

describe('the speakers in the settings', () => {
  it('are offered where a call can play through them', async () => {
    const { inputs, outputs, labelsAvailable } = await voice.listAudioDevices();
    expect([inputs, outputs].map((list) => list.map((d) => d.label))).toEqual([['Microphone'], ['Headphones']]);
    expect(labelsAvailable).toBe(true);
  });

  it('are not offered where choosing one would change nothing', async () => {
    h.canChooseSpeaker = false;
    const { inputs, outputs } = await voice.listAudioDevices();
    expect([inputs.length, outputs.length]).toEqual([1, 0]);
  });
});

describe('a shared screen', () => {
  const join = async () => {
    voice.claimVoiceChannel('here');
    await voice.connectToVoice({ token: `x.${btoa(JSON.stringify({ video: { canPublish: true } }))}.x`, wsUrl: 'wss://example.invalid', channelId: 'here' });
  };

  it('is heard while its sound goes out with it', async () => {
    expect(voice.isScreenHeard()).toBe(false);
    await join();
    await voice.setScreenShareEnabled(true);
    expect(voice.isScreenHeard()).toBe(true);
    await voice.setScreenShareEnabled(false);
    expect(voice.isScreenHeard()).toBe(false);
  });

  it('is only seen where the browser gives no sound', async () => {
    h.sharesSound = false;
    await join();
    await voice.setScreenShareEnabled(true);
    expect(voice.isScreenHeard()).toBe(false);
  });
});
