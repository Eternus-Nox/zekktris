/**
 * Voice-note formats
 * ------------------
 * The pure parts of recording, sending and playing a voice note, kept apart
 * from the React hook / player so the vitest suite can hold them
 * (test/voiceFormat.test.ts).
 *
 *   - pickRecorderMime: which container MediaRecorder records into. AAC in
 *     MP4 first: it is the one format every client plays — the iOS app's
 *     AVPlayer has no WebM support at all, so a WebM/Opus note recorded in
 *     Chrome, Electron or the Android wrapper never played on an iPhone.
 *     WebM/Opus (then Ogg) is only the fallback for a browser that can
 *     record nothing else (Firefox; Chromium builds without an AAC encoder).
 *   - voiceMimeFromName: the audio type of a (decrypted) note from its
 *     inner filename, for the blob URL an encrypted note plays from.
 *   - encryptedVoicePartType: the Content-Type an encrypted note's upload
 *     part declares (see there for why it isn't octet-stream).
 *   - sendableVoiceDuration: a recording's length as the server takes it.
 */

/** The server refuses a voice message whose durationSeconds is outside
    1…300 (apps/api messages.ts); the recorder stops itself at this cap.
    The same number as iOS VoiceClipFormat.maxDurationSeconds. */
export const VOICE_MAX_SECONDS = 300;

/**
 * A recording's duration as the server will take it: whole seconds, at
 * least 1, never past the cap. The recorder measures wall-clock time, and
 * the auto-stop lands a tick or two after 5:00 — 300.6 s used to round to
 * 301 and the note bounced with a validation error. iOS
 * VoiceClipFormat.sendableDuration.
 */
export function sendableVoiceDuration(ms: number): number {
  const seconds = Number.isFinite(ms) ? Math.round(ms / 1000) : 1;
  return Math.min(VOICE_MAX_SECONDS, Math.max(1, seconds));
}

/** One MediaRecorder format to try, and the file extension it records. */
export interface RecorderFormat {
  mime: string;
  ext: string;
}

/**
 * The order MediaRecorder formats are tried in. AAC first, spelled out
 * (Chromium 126+, Electron 44, Safari) and then bare `audio/mp4` (Safari,
 * and Chromium where it picks the MP4 codec itself). WebM/Opus and Ogg only
 * after every MP4 option, for the browsers that record nothing else.
 */
export const RECORDER_FORMATS: readonly RecorderFormat[] = [
  { mime: 'audio/mp4;codecs=mp4a.40.2', ext: 'm4a' },
  { mime: 'audio/mp4', ext: 'm4a' },
  { mime: 'audio/webm;codecs=opus', ext: 'webm' },
  { mime: 'audio/webm', ext: 'webm' },
  { mime: 'audio/ogg;codecs=opus', ext: 'ogg' },
  { mime: 'audio/mpeg', ext: 'mp3' },
];

/**
 * The first format the browser can record (`isTypeSupported` is
 * MediaRecorder.isTypeSupported). When it supports none of them — or the
 * check itself throws, as some older engines do for any argument — record
 * with the browser's default (an empty mime) and name the file .webm, what
 * the engines without MP4 recording produce by default.
 */
export function pickRecorderMime(isTypeSupported: (mime: string) => boolean): RecorderFormat {
  for (const f of RECORDER_FORMATS) {
    try {
      if (isTypeSupported(f.mime)) return f;
    } catch {
      // A throwing probe means "unknown": try the next one.
    }
  }
  return { mime: '', ext: 'webm' };
}

/** The extension of a voice note's real (inner) filename: an encrypted
    note's own name ends in .zke. Lower case, '' when there is none. */
function innerExtension(name: string): string {
  const real = name.replace(/\.zke$/i, '');
  const dot = real.lastIndexOf('.');
  return dot >= 0 ? real.slice(dot + 1).toLowerCase() : '';
}

/**
 * The audio type of a (decrypted) voice note, from its inner filename. The
 * encrypted attachment's own contentType is octet-stream, so the blob URL a
 * note plays from takes its type from here. Defaults to audio/mp4: what the
 * iOS and Android apps record (.m4a), and what this one records first.
 */
export function voiceMimeFromName(name: string): string {
  switch (innerExtension(name)) {
    case 'webm':
      return 'audio/webm';
    case 'ogg':
    case 'oga':
    case 'opus':
      return 'audio/ogg';
    case 'mp3':
      return 'audio/mpeg';
    case 'wav':
      return 'audio/wav';
    case 'aac':
      return 'audio/aac';
    default:
      return 'audio/mp4'; // m4a / mp4 / unknown
  }
}

/**
 * The Content-Type an ENCRYPTED voice note's upload part declares: the
 * recording's bare audio type (codecs parameter dropped), else the one its
 * name implies.
 *
 * Not application/octet-stream, which every other encrypted part declares:
 * the send route has required an audio/* part for a voice message since the
 * baseline, and servers older than 2026-12-08 hold the ciphertext to it too,
 * so every encrypted voice note from June to December came back 400 ("Voice
 * message attachment must be an audio file"). Declaring the audio type
 * reveals nothing the server doesn't already store: it files every .zke as
 * octet-stream whatever the part claims. So it works on every server
 * version — don't "fix" this back to octet-stream.
 */
export function encryptedVoicePartType(recording: Pick<File, 'type' | 'name'>): string {
  const bare = (recording.type.split(';')[0] ?? '').trim().toLowerCase();
  if (bare.startsWith('audio/')) return bare;
  return voiceMimeFromName(recording.name);
}

/**
 * The format a recorder reports it is recording into (MediaRecorder.mimeType
 * once started), with the extension its file gets — the extension is what
 * the server files the note's type by, and what the iOS app names its
 * playback file after. Falls back to what was asked for when the reported
 * type is empty or isn't audio this module knows.
 */
export function recordingFormat(reported: string, requested: RecorderFormat): RecorderFormat {
  const bare = (reported.split(';')[0] ?? '').trim().toLowerCase();
  const ext =
    bare === 'audio/mp4' || bare === 'audio/x-m4a' || bare === 'audio/aac'
      ? 'm4a'
      : bare === 'audio/webm'
        ? 'webm'
        : bare === 'audio/ogg'
          ? 'ogg'
          : bare === 'audio/mpeg'
            ? 'mp3'
            : null;
  return ext ? { mime: reported, ext } : requested;
}
