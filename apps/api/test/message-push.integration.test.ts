/**
 * Message push payloads through the real send route (integration): upload
 * messages into DMs — plaintext and encrypted (`files[0]` `.zke` + its
 * `thumbs[0]`) — and look at what each recipient's push would say. The push
 * transports are mocked to capture `payloadFor(recipient)` (the same shape
 * as call-decline-push.integration.test.ts); services/messagePush.ts has the
 * exhaustive unit tests, this pins the route's wiring of it:
 *
 *   - a plaintext photo carries `imageUrl` (the server's thumbnail);
 *   - an uncaptioned encrypted photo / voice note counts as ENCRYPTED: hidden
 *     by default with no sender, and `isE2EE: true` — so a notification
 *     Reply encrypts instead of leaking plaintext into the encrypted DM;
 *   - with previews on, an encrypted photo carries `e2eeImageUrl` (its
 *     encrypted thumbnail), never `imageUrl`;
 *   - a forward into an encrypted DM is still an encrypted conversation, and
 *     a plaintext send where supervision suppresses E2EE for the pair isn't.
 */
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { env } from '../src/env';
import { messagesRouter } from '../src/routes/messages';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { enableE2ee } from '../src/services/dms';
import { canShrinkPictures } from '../src/lib/media';
import type { PushPayload } from '../src/services/push';
import * as push from '../src/services/push';
import { createUser, createDmChannel, createMessage, addRelationship, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

// Capture each recipient's payload instead of sending it.
const captured = vi.hoisted(() => [] as Array<{ userId: bigint; payload: PushPayload }>);
vi.mock('../src/services/push', async (orig) => ({
  ...(await orig<typeof import('../src/services/push')>()),
  sendToUsers: vi.fn(async (userIds: bigint[], payloadFor: (u: bigint) => PushPayload) => {
    for (const u of userIds) captured.push({ userId: u, payload: payloadFor(u) });
    return userIds.length;
  }),
  sendToUser: vi.fn(async () => 0),
}));

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping message-push tests — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/channels', messagesRouter);

// A 1×1 PNG (the server makes a webp thumbnail of it).
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const SALT = 'c2FsdHNhbHRzYWx0c2FsdA==';
const VERIFIER = 'Q29ycmVjdFZlcmlmaWVyMDAwMDAwMDAwMDAwMDAwMD0=';

async function sendForm(userId: bigint, dm: bigint, form: FormData) {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  const token = await signAccessToken({ userId, sessionId: session.id });
  const res = await app.request(`/channels/${dm}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: form,
  });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}
function form(payload: Record<string, unknown>, parts: Record<string, File> = {}): FormData {
  const f = new FormData();
  f.append('payload_json', JSON.stringify(payload));
  for (const [k, v] of Object.entries(parts)) f.append(k, v);
  return f;
}
const zke = (name: string, bytes = 16) =>
  new File([new Uint8Array(bytes).fill(7)], name, { type: 'application/octet-stream' });

/** The push captured for `userId` (the send's fan-out is fire-and-forget). */
async function pushFor(userId: bigint): Promise<PushPayload> {
  await vi.waitFor(() => {
    expect(captured.some((c) => c.userId === userId)).toBe(true);
  });
  return captured.find((c) => c.userId === userId)!.payload;
}
async function setPreview(userId: bigint, channelId: bigint, showContent: boolean) {
  await db.insert(schema.dmNotificationPrefs).values({ userId, channelId, showContent });
}
async function pair(opts: { e2ee?: boolean } = {}) {
  const a = await createUser();
  const b = await createUser();
  await db.update(schema.users).set({ displayName: 'Ari' }).where(eq(schema.users.id, a));
  const dm = await createDmChannel([a, b]);
  if (opts.e2ee) await enableE2ee(dm, SALT, VERIFIER);
  return { a, b, dm };
}
function dobForAge(years: number): string {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - years);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

describe.runIf(dbReady)('message push payloads through the send route (integration)', () => {
  afterEach(() => {
    captured.length = 0;
  });
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it.runIf(canShrinkPictures())('a plaintext photo with a caption: the caption, and imageUrl = the server thumbnail', async () => {
    const { a, b, dm } = await pair();
    const r = await sendForm(a, dm, form({ content: 'look' }, { 'files[0]': new File([PNG], 'dot.png', { type: 'image/png' }) }));
    expect(r.status).toBe(201);
    const att = r.json.message.attachments[0];
    // Under its own id and random storage key (uploads.saveUploadedFile).
    expect(att.thumbnailUrl).toMatch(/^\/cdn\/\d+\/[A-Za-z0-9_-]{22}\/thumb\.webp$/);
    const p = await pushFor(b);
    expect(p).toMatchObject({
      title: 'Ari',
      body: 'look',
      kind: 'message',
      mutableContent: true,
      data: {
        channelId: dm.toString(),
        messageId: r.json.message.id,
        authorName: 'Ari',
        isE2EE: false,
        imageUrl: `${env.PUBLIC_URL}${att.thumbnailUrl}`,
        imageCount: 1,
      },
    });
    expect(captured.some((c) => c.userId === a)).toBe(false);
  });

  it('an uncaptioned encrypted photo, default settings: hidden, no sender, isE2EE true, no image address', async () => {
    const { a, b, dm } = await pair({ e2ee: true });
    const r = await sendForm(
      a,
      dm,
      form(
        { content: '', attachments: [{ width: 4, height: 4, hasThumbnail: true }] },
        { 'files[0]': zke('IMG_1.jpg.zke'), 'thumbs[0]': zke('thumb.webp.zke', 8) },
      ),
    );
    expect(r.status).toBe(201);
    expect(await pushFor(b)).toEqual({
      title: 'New message',
      body: 'Open app to see message.',
      url: `/channels/@me/${dm}`,
      tag: dm.toString(),
      kind: 'message',
      // One notification per message on iOS; only the id, already in data.
      collapseId: `msg-${r.json.message.id}`,
      badge: expect.any(Number),
      data: { channelId: dm.toString(), messageId: r.json.message.id, isE2EE: true },
    });
  });

  it('with previews on, an encrypted photo carries its ENCRYPTED thumbnail as e2eeImageUrl, never imageUrl', async () => {
    const { a, b, dm } = await pair({ e2ee: true });
    await setPreview(b, dm, true);
    const caption = 'zkE2EE/3:' + 'Q'.repeat(64);
    const r = await sendForm(
      a,
      dm,
      form(
        { content: caption, attachments: [{ width: 4, height: 4, hasThumbnail: true }] },
        { 'files[0]': zke('IMG_1.jpg.zke'), 'thumbs[0]': zke('thumb.webp.zke', 8) },
      ),
    );
    expect(r.status).toBe(201);
    const att = r.json.message.attachments.find((x: any) => x.filename === 'IMG_1.jpg.zke');
    expect(att.thumbnailUrl).toMatch(/thumb\.webp\.zke$/);
    const p = await pushFor(b);
    expect(p).toMatchObject({
      title: 'Ari',
      body: 'Encrypted message',
      mutableContent: true,
      data: {
        isE2EE: true,
        e2ee: caption,
        e2eeImageUrl: `${env.PUBLIC_URL}${att.thumbnailUrl}`,
        imageCount: 1,
      },
    });
    expect(p.data).not.toHaveProperty('imageUrl');
  });

  it('an encrypted voice note counts as encrypted (hidden, isE2EE true); with previews on it says so', async () => {
    const { a, b, dm } = await pair({ e2ee: true });
    const voice = form(
      { content: '', voiceMessage: { durationSeconds: 3, waveform: 'AAEC' } },
      { 'files[0]': zke('voice-message.m4a.zke') },
    );
    expect((await sendForm(a, dm, voice)).status).toBe(201);
    expect((await pushFor(b)).data).toMatchObject({ isE2EE: true });
    expect((await pushFor(b)).data).not.toHaveProperty('authorName');

    captured.length = 0;
    await setPreview(b, dm, true);
    const again = form(
      { content: '', voiceMessage: { durationSeconds: 3, waveform: 'AAEC' } },
      { 'files[0]': zke('voice-message.m4a.zke') },
    );
    expect((await sendForm(a, dm, again)).status).toBe(201);
    expect(await pushFor(b)).toMatchObject({ title: 'Ari', body: '🎤 Voice message', data: { isE2EE: true } });
  });

  it('a forward into an encrypted DM: still an encrypted conversation (hidden, isE2EE true)', async () => {
    const { a, b, dm } = await pair({ e2ee: true });
    const { dm: elsewhere } = await pair();
    await db.insert(schema.dmRecipients).values({ channelId: elsewhere, userId: a });
    const source = await createMessage(elsewhere, { authorId: a, content: 'plain words' });
    const forward = form({ content: '', forwardFromMessageId: source.toString() });
    expect((await sendForm(a, dm, forward)).status).toBe(201);
    expect((await pushFor(b)).data).toEqual({ channelId: dm.toString(), messageId: expect.any(String), isE2EE: true });
  });

  it('a supervised pair whose DM is still flagged encrypted: plaintext, so isE2EE false and the preview shows', async () => {
    const parent = await createUser({ dateOfBirth: dobForAge(40) });
    const child = await createUser({ dateOfBirth: dobForAge(15) });
    await db.insert(schema.parentChildLinks).values({
      parentId: parent,
      childId: child,
      status: 'active',
      initiatedBy: 'parent',
    });
    const friend = await createUser({ dateOfBirth: dobForAge(30) });
    await addRelationship(child, friend, 'friend');
    await addRelationship(friend, child, 'friend');
    const dm = await createDmChannel([child, friend]);
    // Encryption was turned on before supervision began: the flag stays,
    // but E2EE is suppressed for the pair (they must send plaintext).
    await enableE2ee(dm, SALT, VERIFIER);
    expect((await sendForm(friend, dm, form({ content: 'homework done?' }))).status).toBe(201);
    expect(await pushFor(child)).toMatchObject({ body: 'homework done?', data: { isE2EE: false } });
  });
  it("a second reaction to the same message replaces the first one's notification", async () => {
    const author = await createUser();
    const reactor = await createUser();
    await addRelationship(author, reactor, 'friend');
    await addRelationship(reactor, author, 'friend');
    const dm = await createDmChannel([author, reactor]);
    const sent = await sendForm(author, dm, form({ content: 'react to me' }));
    expect(sent.status).toBe(201);
    const messageId = (sent.json as { message: { id: string } }).message.id;

    const { session } = await createSession({ userId: reactor, userAgent: 'test', ipAddress: null });
    const bearer = await signAccessToken({ userId: reactor, sessionId: session.id });
    const res = await app.request(
      `/channels/${dm}/messages/${messageId}/reactions/${encodeURIComponent('👍')}/@me`,
      { method: 'PUT', headers: { authorization: `Bearer ${bearer}` } },
    );
    expect(res.status).toBeLessThan(300);

    const sendToUser = vi.mocked(push.sendToUser);
    await vi.waitFor(() => {
      expect(sendToUser.mock.calls.some(([u]) => u === author)).toBe(true);
    });
    const [, payload] = sendToUser.mock.calls.find(([u]) => u === author)!;
    // tag replaces it on web and Android, the collapse id on iPhone.
    expect(payload).toMatchObject({
      tag: `reaction-${messageId}`,
      collapseId: `reaction-${messageId}`,
      data: { kind: 'reaction', messageId },
    });
  });
});
