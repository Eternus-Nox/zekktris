/**
 * Uploads bigger than the 8 MB every other request gets still go through on
 * the upload routes, whether the client declares a Content-Length or streams
 * the body without one. The body limit now counts bytes as the route reads
 * them (middleware/bodyLimit.ts) instead of buffering the whole body before
 * routing, and only the upload routes get the upload ceiling. Past that
 * ceiling the request is a 413 and nothing is stored.
 */
import { describe, it, expect, afterAll, vi } from 'vitest';
import { eq } from 'drizzle-orm';

// Upload ceiling = 10 MB × 1 file + 4 MB framing = 14 MB, so a 9 MB file is
// over the 8 MB ceiling and under the upload one. Set before src/env is
// imported, which reads them once.
vi.hoisted(() => {
  process.env.MAX_UPLOAD_SIZE_MB = '10';
  process.env.MAX_FILES_PER_MESSAGE = '1';
});

import { createApp } from '../src/server';
import { db, schema } from '../src/db';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { createUser, createDmChannel, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const MB = 1024 * 1024;
const CHUNK = 64 * 1024;

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping upload-ceiling tests — no database reachable');
}

const app = createApp();

async function tokenFor(userId: bigint): Promise<string> {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  return `Bearer ${await signAccessToken({ userId, sessionId: session.id })}`;
}

/** A message with one attachment as the web app builds it, serialized. */
async function messageBody(content: string, file: Buffer): Promise<{ bytes: Buffer; contentType: string }> {
  const fd = new FormData();
  fd.append('payload_json', JSON.stringify({ content }));
  fd.append('files[0]', new File([file], 'big.bin', { type: 'application/octet-stream' }));
  const res = new Response(fd);
  return { bytes: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get('content-type')! };
}

/** `bytes` in 64 KB chunks: a body whose length isn't known up front. */
function streamOf(bytes: Buffer): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(new Uint8Array(bytes.subarray(at, at + CHUNK)));
      at += CHUNK;
    },
  });
}

async function send(
  channelId: bigint,
  authorization: string,
  body: Buffer | ReadableStream<Uint8Array>,
  headers: Record<string, string>,
): Promise<{ status: number; json: any }> {
  const res = await app.request(`/api/v1/channels/${channelId}/messages`, {
    method: 'POST',
    headers: { authorization, ...headers },
    body,
    duplex: 'half',
  } as RequestInit);
  return { status: res.status, json: await res.json() };
}

const messagesIn = (channelId: bigint) =>
  db
    .select({ id: schema.messages.id })
    .from(schema.messages)
    .where(eq(schema.messages.channelId, channelId));

describe.runIf(dbReady)('upload ceiling through createApp()', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('a 9 MB attachment is stored, with a Content-Length or streamed without one', async () => {
    const a = await createUser();
    const dm = await createDmChannel([a, await createUser()]);
    const auth = await tokenFor(a);
    const file = Buffer.alloc(9 * MB, 0xab);

    const declaredBody = await messageBody('declared', file);
    const declared = await send(dm, auth, declaredBody.bytes, {
      'content-type': declaredBody.contentType,
      'content-length': String(declaredBody.bytes.length),
    });
    expect(declared.status).toBe(201);
    expect(declared.json.message.attachments[0].size).toBe(file.length);

    const streamedBody = await messageBody('streamed', file);
    const streamed = await send(dm, auth, streamOf(streamedBody.bytes), {
      'content-type': streamedBody.contentType,
    });
    expect(streamed.status).toBe(201);
    expect(streamed.json.message.attachments[0].size).toBe(file.length);

    expect(await messagesIn(dm)).toHaveLength(2);
  });

  it('past the upload ceiling it is a 413 and nothing is stored', async () => {
    const a = await createUser();
    const dm = await createDmChannel([a, await createUser()]);
    const auth = await tokenFor(a);
    const { bytes, contentType } = await messageBody('too big', Buffer.alloc(15 * MB, 0xcd));

    // Declared: refused from the header, before anything is read.
    const declared = await send(dm, auth, bytes, {
      'content-type': contentType,
      'content-length': String(bytes.length),
    });
    expect(declared.status).toBe(413);
    expect(declared.json.error.message).toBe('Request body too large');

    // Streamed: the read fails at the ceiling (the per-file check would say
    // which file, so the message shows which limit refused it).
    const streamed = await send(dm, auth, streamOf(bytes), { 'content-type': contentType });
    expect(streamed.status).toBe(413);
    expect(streamed.json.error.message).toBe('Request body too large');

    expect(await messagesIn(dm)).toHaveLength(0);
  });
});
