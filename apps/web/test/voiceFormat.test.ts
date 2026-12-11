import { describe, expect, it } from 'vitest';
import {
  RECORDER_FORMATS,
  VOICE_MAX_SECONDS,
  encryptedVoicePartType,
  pickRecorderMime,
  recordingFormat,
  sendableVoiceDuration,
  voiceMimeFromName,
} from '../src/lib/voiceFormat';

/** MediaRecorder.isTypeSupported for a browser that records exactly these. */
const supports =
  (...mimes: string[]) =>
  (mime: string) =>
    mimes.includes(mime);

describe('recorder format', () => {
  it('records AAC in MP4 first, wherever the browser can (Safari, Chromium 126+, Electron)', () => {
    // A modern Chromium supports both: it must pick AAC, which the iOS app
    // plays, not WebM, which it can't.
    expect(pickRecorderMime(supports('audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'))).toEqual({
      mime: 'audio/mp4;codecs=mp4a.40.2',
      ext: 'm4a',
    });
    // Safari: plain audio/mp4 only.
    expect(pickRecorderMime(supports('audio/mp4'))).toEqual({ mime: 'audio/mp4', ext: 'm4a' });
  });

  it('falls back to WebM only where nothing else records (Firefox)', () => {
    expect(pickRecorderMime(supports('audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'))).toEqual({
      mime: 'audio/webm;codecs=opus',
      ext: 'webm',
    });
    expect(pickRecorderMime(supports('audio/ogg;codecs=opus'))).toEqual({ mime: 'audio/ogg;codecs=opus', ext: 'ogg' });
  });

  it('tries every MP4 option before any WebM one', () => {
    const order = RECORDER_FORMATS.map((f) => f.ext);
    expect(order.lastIndexOf('m4a')).toBeLessThan(order.indexOf('webm'));
  });

  it("records with the browser's default when it supports none, or when the check throws", () => {
    expect(pickRecorderMime(() => false)).toEqual({ mime: '', ext: 'webm' });
    const throwing = (mime: string) => {
      if (mime.startsWith('audio/mp4')) throw new Error('NotSupportedError');
      return mime === 'audio/webm';
    };
    // A probe that throws counts as "unknown", not as the end of the search.
    expect(pickRecorderMime(throwing)).toEqual({ mime: 'audio/webm', ext: 'webm' });
  });

  it('names the file after what the recorder actually reports', () => {
    const asked = { mime: 'audio/mp4;codecs=mp4a.40.2', ext: 'm4a' };
    expect(recordingFormat('audio/mp4; codecs="mp4a.40.2"', asked)).toEqual({ mime: 'audio/mp4; codecs="mp4a.40.2"', ext: 'm4a' });
    // Asked for the default (''), got WebM.
    expect(recordingFormat('audio/webm;codecs=opus', { mime: '', ext: 'webm' })).toEqual({
      mime: 'audio/webm;codecs=opus',
      ext: 'webm',
    });
    expect(recordingFormat('audio/ogg', asked).ext).toBe('ogg');
    // Nothing reported, or something unknown: keep what was asked for.
    expect(recordingFormat('', asked)).toBe(asked);
    expect(recordingFormat('video/x-matroska', asked)).toBe(asked);
  });
});

describe('voice note types', () => {
  it("plays a decrypted note as its inner file's audio type", () => {
    expect(voiceMimeFromName('voice-1717.webm.zke')).toBe('audio/webm');
    expect(voiceMimeFromName('voice-message.m4a.zke')).toBe('audio/mp4');
    expect(voiceMimeFromName('clip.OGG.ZKE')).toBe('audio/ogg');
    expect(voiceMimeFromName('clip.opus')).toBe('audio/ogg');
    expect(voiceMimeFromName('clip.mp3')).toBe('audio/mpeg');
    expect(voiceMimeFromName('clip.wav.zke')).toBe('audio/wav');
    expect(voiceMimeFromName('clip.aac')).toBe('audio/aac');
    // What the native apps record, and the default for anything unknown.
    expect(voiceMimeFromName('voice')).toBe('audio/mp4');
    expect(voiceMimeFromName('voice.bin.zke')).toBe('audio/mp4');
  });

  it('declares an encrypted note as its bare audio type — never octet-stream', () => {
    // The send route wants audio/* on a voice part: octet-stream is what got
    // every encrypted voice note since June refused with a 400.
    expect(encryptedVoicePartType({ type: 'audio/mp4;codecs=mp4a.40.2', name: 'voice-1.m4a' })).toBe('audio/mp4');
    expect(encryptedVoicePartType({ type: 'audio/webm; codecs=opus', name: 'voice-1.webm' })).toBe('audio/webm');
    expect(encryptedVoicePartType({ type: 'Audio/MP4', name: 'voice-1.m4a' })).toBe('audio/mp4');
    // No usable type on the file: from its name.
    expect(encryptedVoicePartType({ type: '', name: 'voice-1.webm' })).toBe('audio/webm');
    expect(encryptedVoicePartType({ type: 'application/octet-stream', name: 'voice-1.m4a' })).toBe('audio/mp4');
    for (const type of ['', 'application/octet-stream', 'video/webm']) {
      expect(encryptedVoicePartType({ type, name: 'x' })).toMatch(/^audio\//);
    }
  });
});

describe('voice note duration', () => {
  it('is whole seconds within the server’s 1…300', () => {
    expect(VOICE_MAX_SECONDS).toBe(300);
    expect(sendableVoiceDuration(0)).toBe(1);
    expect(sendableVoiceDuration(400)).toBe(1);
    expect(sendableVoiceDuration(2_600)).toBe(3);
    expect(sendableVoiceDuration(299_400)).toBe(299);
    // The cap's auto-stop lands a tick past 5:00 — this used to round to
    // 301 and bounce off the server.
    expect(sendableVoiceDuration(300_600)).toBe(300);
    expect(sendableVoiceDuration(3_600_000)).toBe(300);
    expect(sendableVoiceDuration(Number.NaN)).toBe(1);
  });
});
