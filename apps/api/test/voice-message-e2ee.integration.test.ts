/**
 * Encrypted voice notes (integration).
 *
 * iOS and web have encrypted voice notes in E2EE DMs since June: the clip is
 * encrypted on the device and uploaded as `<name>.zke`, its part declared as
 * application/octet-stream (it IS ciphertext). The send route demanded an
 * audio/* part for every voice message, so every one of them was refused with
 * a 400 and no encrypted voice note was ever delivered. These pin the fix:
 *
 *   - a `.zke` voice part in a DM is accepted whatever type it declares
 *     (octet-stream from current apps, audio/* from newer ones so OLDER
 *     servers take it too), stored as octet-stream like every `.zke`, and
 *     keeps its duration and waveform;
 *   - plaintext voice still has to be audio/*, and so does a `.zke` outside a
 *     DM (there is no E2EE in a guild channel);
 *   - a supervised pair still can't send ciphertext of any kind;
 *   - a browser's codec-qualified `audio/webm;codecs=opus` voice note is filed
 *     as audio/webm, not video/webm.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { messagesRouter } from '../src/routes/messages';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import {
  createUser,
  createDmChannel,
  createGuild,
  addMember,
  createChannel,
  addRelationship,
  cleanupAll,
  Permissions as P,
} from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping encrypted voice-message tests — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/channels', messagesRouter);

async function tokenFor(userId: bigint): Promise<string> {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  return signAccessToken({ userId, sessionId: session.id });
}

const VOICE = { durationSeconds: 7, waveform: 'AAEC/wABAgP/' };

/** POST a voice message whose single part is `name`, declared `type`. */
async function sendVoice(
  userId: bigint,
  channelId: bigint,
  file: { name: string; type: string },
): Promise<{ status: number; json: any }> {
  const form = new FormData();
  form.append('payload_json', JSON.stringify({ content: '', voiceMessage: VOICE }));
  // Bytes are opaque to the route (ciphertext for a `.zke`), so any will do.
  form.append('files[0]', new File([new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2, 1])], file.name, { type: file.type }));
  const res = await app.request(`/channels/${channelId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${await tokenFor(userId)}` },
    body: form,
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

async function attachmentRows(messageId: string) {
  return db
    .select()
    .from(schema.attachments)
    .where(eq(schema.attachments.messageId, BigInt(messageId)));
}

function dobForAge(years: number): string {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - years);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

async function dmPair() {
  const a = await createUser();
  const b = await createUser();
  const dm = await createDmChannel([a, b]);
  return { a, b, dm };
}

describe.runIf(dbReady)('encrypted voice messages (integration)', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('accepts a .zke voice note declared application/octet-stream, as a voice note', async () => {
    const { a, dm } = await dmPair();
    const r = await sendVoice(a, dm, { name: 'voice-message.m4a.zke', type: 'application/octet-stream' });
    expect(r.status).toBe(201);

    const att = r.json.message.attachments[0];
    expect(att).toMatchObject({
      filename: 'voice-message.m4a.zke',
      contentType: 'application/octet-stream',
      isVoiceMessage: true,
      durationSeconds: VOICE.durationSeconds,
      waveform: VOICE.waveform,
    });
    const rows = await attachmentRows(r.json.message.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      contentType: 'application/octet-stream',
      isVoiceMessage: true,
      durationSeconds: VOICE.durationSeconds,
      waveform: VOICE.waveform,
    });
  });

  it('accepts a .zke voice note declared audio/* (what newer apps send, so older servers take it too)', async () => {
    const { a, dm } = await dmPair();
    const r = await sendVoice(a, dm, { name: 'voice-1700000000.webm.zke', type: 'audio/mp4' });
    expect(r.status).toBe(201);
    // The declared type reveals nothing: a `.zke` is stored as octet-stream.
    const [row] = await attachmentRows(r.json.message.id);
    expect(row).toMatchObject({ contentType: 'application/octet-stream', isVoiceMessage: true });
  });

  it('still requires plaintext voice to be audio/*', async () => {
    const { a, dm } = await dmPair();
    const notAudio = await sendVoice(a, dm, { name: 'voice.m4a', type: 'application/octet-stream' });
    expect(notAudio.status).toBe(400);
    expect(notAudio.json.error.message).toMatch(/must be an audio file/);
    const bin = await sendVoice(a, dm, { name: 'voice.bin', type: 'application/octet-stream' });
    expect(bin.status).toBe(400);

    const ok = await sendVoice(a, dm, { name: 'voice.ogg', type: 'audio/ogg' });
    expect(ok.status).toBe(201);
    expect(ok.json.message.attachments[0]).toMatchObject({ contentType: 'audio/ogg', isVoiceMessage: true });
  });

  it('files a codec-qualified browser recording (audio/webm;codecs=opus) as audio/webm', async () => {
    const { a, dm } = await dmPair();
    const r = await sendVoice(a, dm, { name: 'voice-1700000000.webm', type: 'audio/webm;codecs=opus' });
    expect(r.status).toBe(201);
    const [row] = await attachmentRows(r.json.message.id);
    expect(row).toMatchObject({ contentType: 'audio/webm', isVoiceMessage: true });
  });

  it('does not take a .zke as a voice note outside a DM (no E2EE in a guild channel)', async () => {
    const owner = await createUser();
    const member = await createUser();
    const guild = await createGuild(
      owner,
      P.VIEW_CHANNEL | P.SEND_MESSAGES | P.READ_MESSAGE_HISTORY | P.ATTACH_FILES,
    );
    await addMember(guild, member);
    const channel = await createChannel(guild);
    const r = await sendVoice(member, channel, { name: 'voice.m4a.zke', type: 'application/octet-stream' });
    expect(r.status).toBe(400);
    expect(r.json.error.message).toMatch(/must be an audio file/);
  });

  it('still refuses an encrypted voice note in a supervised pair (403, e2ee)', async () => {
    const parent = await createUser({ dateOfBirth: dobForAge(40) });
    const child = await createUser({ dateOfBirth: dobForAge(15) });
    await db.insert(schema.parentChildLinks).values({
      parentId: parent,
      childId: child,
      status: 'active',
      initiatedBy: 'parent',
    });
    // A guardian-linked minor may DM a mutual friend (friends-only default),
    // but never encrypted.
    const friend = await createUser({ dateOfBirth: dobForAge(30) });
    await addRelationship(child, friend, 'friend');
    await addRelationship(friend, child, 'friend');
    const dm = await createDmChannel([child, friend]);

    for (const [from, type] of [
      [friend, 'application/octet-stream'],
      [child, 'audio/mp4'],
    ] as const) {
      const r = await sendVoice(from, dm, { name: 'voice-message.m4a.zke', type });
      expect(r.status).toBe(403);
      expect(r.json.error.details).toEqual({ supervisionRestricted: 'e2ee' });
    }
    // Plaintext voice is still fine between them.
    expect((await sendVoice(child, dm, { name: 'voice.m4a', type: 'audio/mp4' })).status).toBe(201);
    const rows = await db.select().from(schema.messages).where(eq(schema.messages.channelId, dm));
    expect(rows).toHaveLength(1);
  });
});
