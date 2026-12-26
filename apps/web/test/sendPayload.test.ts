import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, RestClient } from '@zekktris/client';
import {
  afterOrTimeout,
  buildSendRequest,
  isDeletedSince,
  isEncryptionNews,
  mayHaveStored,
  newAttemptId,
  SEND_CHAIN_MAX_WAIT_MS,
  sendFailureToast,
  uploadParts,
  type PreparedUpload,
  type SendInput,
} from '../src/lib/sendPayload';

const file = (name: string, bytes: number, type = 'application/octet-stream') =>
  new File([new Uint8Array(bytes)], name, { type });

describe('a send and its Retry carry the whole input', () => {
  const voice = { durationSeconds: 12, waveform: 'AAEC' };

  it('keeps the voice flag, the encrypted thumbnails and the dims', () => {
    const input: SendInput = {
      content: '',
      replyToId: '77',
      files: [file('voice-1.m4a', 10, 'audio/mp4')],
      voiceMessage: voice,
      encryptAttachmentsForDm: '42',
    };
    const thumb = file('thumb.zke', 3);
    const upload: PreparedUpload = {
      files: [file('voice-1.m4a.zke', 38, 'audio/mp4')],
      attachmentsMeta: [{ width: 640, height: 480, hasThumbnail: true }],
      thumbs: [thumb],
    };
    const req = buildSendRequest(input, upload, 'local-1');
    expect(req).toEqual({
      content: '',
      replyToId: '77',
      files: upload.files,
      nonce: 'local-1',
      voiceMessage: voice,
      attachmentsMeta: upload.attachmentsMeta,
      thumbs: [thumb],
    });
    // The upload's files go up, never the plaintext originals.
    expect(req.files).not.toContain(input.files![0]);
  });

  it('keeps a poll, a sticker and a forward', () => {
    const poll = { question: 'Lunch?', options: ['Yes', 'No'], durationHours: 24 };
    expect(buildSendRequest({ content: 'q', poll }, { files: [] }, 'local-2')).toMatchObject({ poll, nonce: 'local-2' });
    expect(buildSendRequest({ content: '', stickerId: '9' }, { files: [] }, 'local-3')).toMatchObject({ stickerId: '9' });
    expect(buildSendRequest({ content: 'fw', forwardFromMessageId: '5' }, { files: [] }, 'local-4')).toMatchObject({
      forwardFromMessageId: '5',
    });
  });

  it('puts the voice flag, dims and thumbnails in the multipart body the server reads', async () => {
    const bodies: FormData[] = [];
    const client = new RestClient({
      baseUrl: 'https://example.test/api',
      getToken: () => 't',
      fetch: (async (_url: string, init?: RequestInit) => {
        bodies.push(init?.body as FormData);
        return new Response(JSON.stringify({ message: { id: '1' } }), { status: 201 });
      }) as typeof fetch,
    });
    const thumb = file('thumb.zke', 3);
    const upload: PreparedUpload = {
      files: [file('a.png.zke', 50), file('voice.m4a.zke', 20, 'audio/mp4')],
      attachmentsMeta: [{ width: 10, height: 20, hasThumbnail: true }, null],
      thumbs: [thumb, null],
    };
    await client.sendMessage('42', buildSendRequest({ content: '', voiceMessage: voice }, upload, 'local-5'));
    const fd = bodies[0]!;
    const payload = JSON.parse(fd.get('payload_json') as string);
    expect(payload).toMatchObject({
      voiceMessage: voice,
      nonce: 'local-5',
      attachments: [{ width: 10, height: 20, hasThumbnail: true }, null],
    });
    expect((fd.get('files[1]') as File).type).toBe('audio/mp4');
    expect(fd.get('thumbs[0]')).toBeInstanceOf(File);
    expect(fd.get('thumbs[1]')).toBeNull();
  });

  it("names each try (attemptId) beside the nonce every try shares, in both bodies", async () => {
    const bodies: unknown[] = [];
    const client = new RestClient({
      baseUrl: 'https://example.test/api',
      getToken: () => 't',
      fetch: (async (_url: string, init?: RequestInit) => {
        bodies.push(init?.body);
        return new Response(JSON.stringify({ message: { id: '1' } }), { status: 201 });
      }) as typeof fetch,
    });
    // Text: the JSON body.
    await client.sendMessage('42', buildSendRequest({ content: 'hi' }, { files: [] }, 'local-6', 'try-a'));
    expect(JSON.parse(bodies[0] as string)).toMatchObject({ nonce: 'local-6', attemptId: 'try-a' });
    // Files: payload_json.
    await client.sendMessage('42', buildSendRequest({ content: '' }, { files: [file('a.png', 5)] }, 'local-6', 'try-b'));
    const payload = JSON.parse((bodies[1] as FormData).get('payload_json') as string);
    expect(payload).toMatchObject({ nonce: 'local-6', attemptId: 'try-b' });
    // Without one, the key is left out (what every send looked like before).
    expect(buildSendRequest({ content: 'x' }, { files: [] }, 'local-7')).not.toHaveProperty('attemptId');
  });

  it('makes attempt ids the server accepts, a new one each time', () => {
    const a = newAttemptId();
    const b = newAttemptId();
    expect(a).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(a).not.toBe(b);
  });
});

describe('the upload body for the progress rings', () => {
  it('lists payload_json, each file, then each thumbnail, and which parts are the files', () => {
    const parts = uploadParts({
      files: [file('a', 100), file('b', 300)],
      thumbs: [file('t', 7), null],
    });
    expect(parts).toEqual({ partSizes: [0, 100, 300, 7], fileParts: [1, 2] });
    expect(uploadParts({ files: [file('a', 5)] })).toEqual({ partSizes: [0, 5], fileParts: [1] });
  });
});

describe('a failed send says why when the server did', () => {
  it('toasts a 400 with the server’s own words (they used to fail silently)', () => {
    const err = new ApiError(400, 'BAD_REQUEST', 'Voice message attachment must be an audio file');
    expect(sendFailureToast(err)).toEqual({ message: 'Voice message attachment must be an audio file', kind: 'error' });
  });

  it('names the field a validation failure is about', () => {
    const err = new ApiError(400, 'VALIDATION_FAILED', 'Request validation failed', {
      issues: [{ path: ['voiceMessage', 'durationSeconds'], message: 'Number must be less than or equal to 300' }],
    });
    expect(sendFailureToast(err)).toEqual({
      message: "Couldn't send this message: voiceMessage.durationSeconds — Number must be less than or equal to 300",
      kind: 'error',
    });
    expect(sendFailureToast(new ApiError(400, 'VALIDATION_FAILED', 'Request validation failed'))?.message).toBe(
      "Couldn't send this message: the server refused it.",
    );
  });

  it('keeps the timeout, automod and rules toasts', () => {
    const until = '2026-12-09T10:00:00.000Z';
    expect(sendFailureToast(new ApiError(403, 'TIMED_OUT', 'x', { until }), () => 'Dec 9, 10:00')).toEqual({
      message: "You're timed out until Dec 9, 10:00",
      kind: 'error',
    });
    expect(sendFailureToast(new ApiError(403, 'TIMED_OUT', 'x'))?.message).toBe("You're timed out in this server");
    expect(
      sendFailureToast(new ApiError(403, 'AUTOMOD_BLOCKED', 'x', { ruleName: 'No links', timeoutApplied: true }))?.message,
    ).toBe('Blocked by "No links" — you\'ve been timed out');
    expect(sendFailureToast(new ApiError(403, 'PENDING_ACKNOWLEDGMENT', 'x'))).toEqual({
      message: 'Read and accept the server rules to participate',
      kind: 'info',
    });
  });

  it('says any other refusal in the server\'s words', () => {
    for (const [status, code, words] of [
      [403, 'FORBIDDEN', 'This thread is archived'],
      [403, 'INSTANCE_MUTED', "You're muted and can't post or talk."],
      [404, 'NOT_FOUND', 'Channel not found'],
    ] as const) {
      expect(sendFailureToast(new ApiError(status, code, words))).toEqual({ message: words, kind: 'error' });
    }
    expect(sendFailureToast(new ApiError(403, 'MISSING_PERMISSIONS', 'Missing required permissions'))?.message).toBe(
      "You don't have permission to send this here.",
    );
    // A session that is over has a screen of its own; a proxy's page says nothing.
    expect(sendFailureToast(new ApiError(401, 'TOKEN_EXPIRED', 'Access token has expired'))).toBeNull();
    expect(sendFailureToast(new ApiError(403, 'BAD_RESPONSE', 'Request failed (403).'))).toBeNull();
  });

  it('knows by a refusal that a chat is encrypted now, or supervised', () => {
    const encrypted = new ApiError(403, 'FORBIDDEN', 'This conversation is encrypted now.', { reason: 'encrypted' });
    const supervised = new ApiError(403, 'FORBIDDEN', 'Encrypted messages are unavailable.', {
      supervisionRestricted: 'e2ee',
    });
    for (const err of [encrypted, supervised]) expect(isEncryptionNews(err)).toBe(true);
    for (const err of [
      new ApiError(403, 'FORBIDDEN', 'No'),
      new ApiError(403, 'FORBIDDEN', 'Restricted', { supervisionRestricted: 'dm' }),
      new ApiError(0, 'NETWORK', 'x'),
      new Error('encrypted'),
      undefined,
    ]) {
      expect(isEncryptionNews(err)).toBe(false);
    }
  });

  it('says why a Retry of a send that landed, then was deleted, is refused', () => {
    expect(
      sendFailureToast(new ApiError(409, 'CONFLICT', 'This message was sent, then deleted', { reason: 'deleted' })),
    ).toEqual({ message: 'This message was sent, then deleted', kind: 'error' });
    // From here on only a new message goes out, not after any other conflict.
    expect(isDeletedSince(new ApiError(409, 'CONFLICT', 'x', { reason: 'deleted' }))).toBe(true);
    expect(isDeletedSince(new ApiError(409, 'CONFLICT', 'x', { reason: 'already_sent' }))).toBe(false);
    // already_sent (the send couldn't be confirmed) is settled by Retry: left
    // to the bubble, no toast.
    expect(
      sendFailureToast(
        new ApiError(
          409,
          'CONFLICT',
          "Couldn't tell if this message was sent. Check the conversation before sending it again.",
          { reason: 'already_sent' },
        ),
      ),
    ).toBeNull();
  });

  it('says when it was too large, even from a proxy page with no JSON', () => {
    expect(sendFailureToast(new ApiError(413, 'BAD_RESPONSE', 'That was too large to upload.'))?.message).toBe(
      'That was too large to upload.',
    );
  });

  it('leaves a cancel, a network blip or a 5xx to the bubble', () => {
    expect(sendFailureToast(new ApiError(0, 'ABORTED', 'The upload was cancelled.'))).toBeNull();
    expect(sendFailureToast(new ApiError(0, 'NETWORK', "Can't reach the server."))).toBeNull();
    expect(sendFailureToast(new ApiError(503, 'BAD_RESPONSE', 'unavailable'))).toBeNull();
    expect(sendFailureToast(new Error('boom'))).toBeNull();
  });
});

describe('a text send waits for the one before it, but not forever', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Whether `p` has settled, without waiting for it. */
  async function settled(p: Promise<unknown>): Promise<boolean> {
    let done = false;
    void p.then(() => {
      done = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    return done;
  }

  it('goes as soon as the previous send finishes, landed or failed', async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const prev = new Promise<void>((r) => {
      finish = r;
    });
    const next = afterOrTimeout(prev, SEND_CHAIN_MAX_WAIT_MS);
    expect(await settled(next)).toBe(false);
    finish();
    expect(await settled(next)).toBe(true);

    const failed = afterOrTimeout(Promise.reject(new Error('lost')), SEND_CHAIN_MAX_WAIT_MS);
    expect(await settled(failed)).toBe(true);
  });

  it('goes anyway once the previous one has hung for the limit', async () => {
    vi.useFakeTimers();
    const hung = new Promise<void>(() => undefined);
    const next = afterOrTimeout(hung, SEND_CHAIN_MAX_WAIT_MS);
    await vi.advanceTimersByTimeAsync(SEND_CHAIN_MAX_WAIT_MS - 1);
    expect(await settled(next)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await settled(next)).toBe(true);
  });

  it('bounds the wait in seconds, not minutes', () => {
    expect(SEND_CHAIN_MAX_WAIT_MS).toBeGreaterThanOrEqual(5_000);
    expect(SEND_CHAIN_MAX_WAIT_MS).toBeLessThanOrEqual(30_000);
  });
});

describe('a failed try that may still have stored its message', () => {
  it('is one with no answer, a server failure, or an unconfirmed send', () => {
    expect(mayHaveStored(new ApiError(0, 'NETWORK', 'x'))).toBe(true);
    expect(mayHaveStored(new ApiError(502, 'BAD_RESPONSE', 'x'))).toBe(true);
    expect(mayHaveStored(new ApiError(500, 'INTERNAL', 'x'))).toBe(true);
    expect(mayHaveStored(new ApiError(408, 'BAD_RESPONSE', 'x'))).toBe(true);
    expect(mayHaveStored(new ApiError(409, 'CONFLICT', 'x', { reason: 'already_sent' }))).toBe(true);
    // A success whose body couldn't be read: it was stored.
    expect(mayHaveStored(new ApiError(201, 'BAD_RESPONSE', 'x'))).toBe(true);
  });

  it('is not a refusal, a cancel, "sent, then deleted" or a failure before sending', () => {
    expect(mayHaveStored(new ApiError(409, 'CONFLICT', 'x', { reason: 'deleted' }))).toBe(false);
    expect(mayHaveStored(new ApiError(413, 'PAYLOAD_TOO_LARGE', 'x'))).toBe(false);
    expect(mayHaveStored(new ApiError(429, 'RATE_LIMITED', 'x'))).toBe(false);
    expect(mayHaveStored(new ApiError(403, 'AUTOMOD_BLOCKED', 'x'))).toBe(false);
    // A proxy's own page (Cloudflare's 413, 429 or WAF 403 carry no JSON): the
    // request never reached the server.
    expect(mayHaveStored(new ApiError(413, 'BAD_RESPONSE', 'x'))).toBe(false);
    expect(mayHaveStored(new ApiError(429, 'BAD_RESPONSE', 'x'))).toBe(false);
    expect(mayHaveStored(new ApiError(0, 'ABORTED', 'x'))).toBe(false);
    expect(mayHaveStored(new Error('attachment-encryption-failed'))).toBe(false);
  });
});
