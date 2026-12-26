/**
 * Optimistic send — the pure parts
 * --------------------------------
 * What AppState's sendMessageOptimistic hands to rest.sendMessage (the first
 * try and every Retry alike), the shape of the upload it makes, and how a
 * failed send is explained. Pure, so test/sendPayload.test.ts holds them.
 */

import { ApiError, type RestClient } from '@zekktris/client';

/** What the composer asked to send (sendMessageOptimistic's input). */
export interface SendInput {
  /** The text that goes out: encrypted already in an encrypted chat. */
  content: string;
  /** In a one-to-one chat: the words as typed, and what `content` was
      encrypted with (lib/sealedSend sealOf; null = nothing). A Retry can tell
      by it that the chat has changed since, and do it anew. */
  seal?: { words: string; key: string | null };
  replyToId?: string | null;
  files?: File[];
  /** A poll to attach (the placeholder shows only the text). */
  poll?: {
    question: string;
    options: string[];
    multipleChoice?: boolean;
    durationHours: number;
  };
  /** The message is a forward of this one. */
  forwardFromMessageId?: string;
  /** The message is this sticker. */
  stickerId?: string;
  /** The FIRST file is a voice message. */
  voiceMessage?: { durationSeconds: number; waveform: string };
  /** Encrypt the attachments with this DM's shared key before upload (the
      placeholder still previews the plaintext originals). */
  encryptAttachmentsForDm?: string;
}

/** Per-file client metadata, positional to the files (see rest.sendMessage). */
export type AttachmentMeta = { width?: number; height?: number; hasThumbnail?: boolean } | null;

/**
 * The upload a send actually makes: under E2EE the ciphertext files (.zke),
 * with the plaintext dims and encrypted thumbnails of the images. Built once
 * and kept until the send lands, so a Retry re-sends exactly this — never
 * re-encrypting, and never falling back to plaintext.
 */
export interface PreparedUpload {
  files: File[];
  attachmentsMeta?: AttachmentMeta[];
  thumbs?: (File | null)[];
}

export type SendMessageRequest = Parameters<RestClient['sendMessage']>[1];

/**
 * The request for one try of a send: the WHOLE input every time. Retry used
 * to re-send only the text, the reply and the files, so a retried voice note
 * arrived as a plain file ("voice-….webm.zke") and a retried encrypted photo
 * lost its thumbnail and dims. The nonce is the placeholder's id: the server
 * echoes it on MESSAGE_CREATE so this client can swap the placeholder for the
 * real row, and stores it, so a try whose answer was lost and is then retried
 * is answered with the message it already posted instead of posting twice.
 * `attemptId` names this try (newAttemptId), fresh even when the nonce
 * repeats: a server with features.send_attempts echoes it on the message
 * this try stored.
 */
export function buildSendRequest(
  input: SendInput,
  upload: PreparedUpload,
  nonce: string,
  attemptId?: string,
): SendMessageRequest {
  return {
    content: input.content,
    replyToId: input.replyToId,
    files: upload.files,
    nonce,
    ...(attemptId ? { attemptId } : {}),
    ...(input.poll ? { poll: input.poll } : {}),
    ...(input.forwardFromMessageId ? { forwardFromMessageId: input.forwardFromMessageId } : {}),
    ...(input.stickerId ? { stickerId: input.stickerId } : {}),
    ...(input.voiceMessage ? { voiceMessage: input.voiceMessage } : {}),
    ...(upload.attachmentsMeta ? { attachmentsMeta: upload.attachmentsMeta } : {}),
    ...(upload.thumbs ? { thumbs: upload.thumbs } : {}),
  };
}

/**
 * Whether a send that failed this way may still have stored its message: no
 * answer came (the connection dropped, a proxy's 408), the server failed
 * after taking it (5xx), a success whose body couldn't be read (a 2xx that
 * isn't its JSON), or it couldn't confirm the send ("already_sent"). Not a
 * refusal (any other 4xx, the server's or a proxy's page alike: nothing
 * stored), not "deleted" (stored, then deleted: nothing stays sent), not a
 * failure before the request went out.
 */
export function mayHaveStored(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  if (err.code === 'NETWORK') return true;
  if (err.status >= 500 || err.status === 408) return true;
  if (err.code === 'CONFLICT') {
    return (err.details as { reason?: string } | undefined)?.reason === 'already_sent';
  }
  if (err.code === 'BAD_RESPONSE') return err.status >= 200 && err.status < 300;
  return false;
}

/**
 * The server refused something readable because the chat is encrypted, or
 * something encrypted because the chat is supervised: news to this tab, or it
 * would have sent the other.
 */
export function isEncryptionNews(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  return err.details?.reason === 'encrypted' || err.details?.supervisionRestricted === 'e2ee';
}

/** The server has this very message, and it was deleted since: the same nonce
    gets this answer for good. */
export function isDeletedSince(err: unknown): boolean {
  return err instanceof ApiError && err.code === 'CONFLICT' && err.details?.reason === 'deleted';
}

/** A fresh id for one try of a send (buildSendRequest): letters, digits and
    `-` only, as the server requires (it ignores anything else). */
export function newAttemptId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * The multipart body's parts in order, for each attachment's progress ring
 * (state/uploadProgress setUploadParts): payload_json (counted as nothing —
 * it's a few hundred bytes, absorbed with the multipart overhead), each file,
 * then each thumbnail; and which of those parts are the files.
 */
export function uploadParts(upload: PreparedUpload): { partSizes: number[]; fileParts: number[] } {
  const partSizes = [0, ...upload.files.map((f) => f.size)];
  const fileParts = upload.files.map((_, i) => i + 1);
  for (const t of upload.thumbs ?? []) if (t) partSizes.push(t.size);
  return { partSizes, fileParts };
}

/**
 * How long a text send waits for the one before it in the same channel
 * (AppState's sendChainRef) before it goes anyway. The chain keeps quick
 * messages in order; it must never hold them hostage: a request stuck on a
 * dead connection (after a laptop wakes, or a network switch) can stay
 * pending for minutes with no error, and every message typed after it sat as
 * "sending", with no Retry, behind it. Past this, a later message may land
 * before a stuck one, which beats not landing at all.
 */
export const SEND_CHAIN_MAX_WAIT_MS = 15_000;

/** Settles when `prev` does (either way) or after `ms`, whichever is first. */
export function afterOrTimeout(prev: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    prev.then(done, done);
  });
}

/** A send's failure worth a toast, and how to word it. */
export interface SendFailureToast {
  message: string;
  kind: 'error' | 'info';
}

/**
 * The toast for a failed send, or null to fail it quietly (the bubble's
 * Retry / Discard is the signal — a network blip, a 5xx). A cancel
 * (ABORTED) is never a failure. `formatUntil` words a timeout's end.
 */
export function sendFailureToast(
  err: unknown,
  formatUntil: (iso: string) => string | null = defaultUntil,
): SendFailureToast | null {
  if (!(err instanceof ApiError)) return null;
  switch (err.code) {
    case 'ABORTED':
      return null;
    case 'TIMED_OUT': {
      // The most confusing failure to leave unexplained: say until when,
      // so they know they're muted rather than offline.
      const until = (err.details as { until?: string } | undefined)?.until;
      const friendly = until ? formatUntil(until) : null;
      return {
        message: friendly ? `You're timed out until ${friendly}` : "You're timed out in this server",
        kind: 'error',
      };
    }
    case 'AUTOMOD_BLOCKED': {
      // Name the rule so they know what tripped, and say if it also timed
      // them out (the member update fills the composer banner in later).
      const details = err.details as { ruleName?: string; timeoutApplied?: boolean } | undefined;
      const rule = details?.ruleName ?? 'server rule';
      return {
        message: details?.timeoutApplied ? `Blocked by "${rule}" — you've been timed out` : `Blocked by "${rule}"`,
        kind: 'error',
      };
    }
    case 'PENDING_ACKNOWLEDGMENT':
      return { message: 'Read and accept the server rules to participate', kind: 'info' };
    case 'MISSING_PERMISSIONS':
      return { message: "You don't have permission to send this here.", kind: 'error' };
    case 'CONFLICT': {
      // "This message was sent, then deleted": a Retry of a send that landed
      // and whose message is gone since. Say why; the bubble stays failed, and
      // another Retry sends it as a new message. The other 409 (reason
      // "already_sent": the send couldn't be confirmed) is left to the bubble:
      // a Retry gets the stored message, or stores it afresh.
      const reason = (err.details as { reason?: string } | undefined)?.reason;
      if (reason === 'already_sent') return null;
      return { message: err.message, kind: 'error' };
    }
    case 'VALIDATION_FAILED': {
      // Its own message may be about any field: name that one too, when the
      // server says.
      const issue = (err.details as { issues?: Array<{ path?: unknown; message?: unknown }> } | undefined)
        ?.issues?.[0];
      const field = Array.isArray(issue?.path) ? issue.path.join('.') : '';
      const what = typeof issue?.message === 'string' ? issue.message : '';
      return {
        message: what
          ? `Couldn't send this message: ${field ? `${field} — ` : ''}${what}`
          : "Couldn't send this message: the server refused it.",
        kind: 'error',
      };
    }
    default:
      // Too large for the server or the proxy in front of it (Cloudflare's
      // 413 page carries no JSON, so it can come with any code).
      if (err.status === 413) return { message: err.message, kind: 'error' };
      // Any other refusal the server explains ("Voice message attachment must
      // be an audio file", a mute, an archived thread, a chat that is encrypted
      // now): these used to fail silently. A session that is over has a screen
      // of its own.
      return err.status >= 400 && err.status < 500 && err.status !== 401 && err.code !== 'BAD_RESPONSE'
        ? { message: err.message, kind: 'error' }
        : null;
  }
}

function defaultUntil(iso: string): string | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString(undefined, { hour: 'numeric', minute: '2-digit', month: 'short', day: 'numeric' });
}
