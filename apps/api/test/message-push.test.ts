/**
 * Message push payloads (unit, no database): services/messagePush.ts and the
 * transport-side byte guards (apns.ts / fcm.ts / pushBudget.ts), the Web Push
 * body, and the FCM dead-token classifier.
 */
import { describe, it, expect } from 'vitest';
import {
  buildMessagePush,
  isEncryptedMessage,
  E2EE_PUSH_MAX,
  type MessagePushAttachment,
  type MessagePushInput,
} from '../src/services/messagePush';
import { apnsCollapseId, apnsRequestHeaders, buildApnsPayload } from '../src/services/apns';
import { buildFcmMessage, isPermanentFcmFailure } from '../src/services/fcm';
import { webPushBody, type PushPayload } from '../src/services/push';
import { APNS_MAX_PAYLOAD_BYTES, FCM_MAX_DATA_BYTES } from '../src/services/pushBudget';

const PUBLIC = 'https://chat.example.com';
const CIPHER = 'zkE2EE/3:' + 'Q'.repeat(120);

const plainImage = (n = 1): MessagePushAttachment => ({
  filename: `IMG_${n}.webp`,
  contentType: 'image/webp',
  url: `/cdn/10${n}/IMG_${n}.webp`,
  thumbnailUrl: `/cdn/20${n}/thumb.webp`,
  encryptedThumbnail: false,
});
const encImage = (n = 1): MessagePushAttachment => ({
  filename: `IMG_${n}.jpg.zke`,
  contentType: 'application/octet-stream',
  url: `/cdn/30${n}/IMG_${n}.jpg.zke`,
  thumbnailUrl: `/cdn/40${n}/thumb.webp.zke`,
  encryptedThumbnail: true,
});
const encVoice: MessagePushAttachment = {
  filename: 'voice-message.m4a.zke',
  contentType: 'application/octet-stream',
  url: '/cdn/501/voice-message.m4a.zke',
  thumbnailUrl: null,
  encryptedThumbnail: false,
};

function dm(over: Partial<MessagePushInput> = {}): MessagePushInput {
  return {
    isDM: true,
    isGroupDM: false,
    channelId: 7n,
    guildId: null,
    channelName: null,
    nsfw: false,
    messageId: 99n,
    authorId: 5n,
    authorName: 'Ari',
    authorAvatarUrl: '/cdn/1/avatar.webp',
    content: '',
    voiceMessage: false,
    attachments: [],
    conversationE2ee: false,
    publicUrl: PUBLIC,
    ...over,
  };
}
const guild = (over: Partial<MessagePushInput> = {}) =>
  dm({ isDM: false, guildId: 3n, channelName: 'general', ...over });

const DEFAULT = { badge: 2 };
const PREVIEWS_ON = { showPreview: true, badge: 2 };
const PREVIEWS_OFF = { showPreview: false, badge: 2 };

/** Every URL-ish value anywhere in the payload. */
const imageKeys = (p: PushPayload) =>
  Object.keys(p.data ?? {}).filter((k) => /image/i.test(k));

describe('buildMessagePush — plaintext DMs', () => {
  it('caption + image: the caption is the body and imageUrl is the server thumbnail', () => {
    const p = buildMessagePush(dm({ content: 'look at this', attachments: [plainImage()] }))(DEFAULT);
    expect(p).toMatchObject({
      title: 'Ari',
      body: 'look at this',
      url: '/channels/@me/7',
      tag: '7',
      kind: 'message',
      badge: 2,
      mutableContent: true,
      data: {
        channelId: '7',
        messageId: '99',
        authorId: '5',
        authorName: 'Ari',
        isE2EE: false,
        senderAvatar: `${PUBLIC}/cdn/1/avatar.webp`,
        imageUrl: `${PUBLIC}/cdn/201/thumb.webp`,
        imageCount: 1,
      },
    });
    expect(p.data).not.toHaveProperty('e2ee');
    expect(p.data).not.toHaveProperty('e2eeImageUrl');
  });

  it('a photo alone is labelled; an image without a thumbnail sends itself', () => {
    const noThumb = { ...plainImage(), thumbnailUrl: null };
    const p = buildMessagePush(dm({ attachments: [noThumb] }))(DEFAULT);
    expect(p.body).toBe('📷 Photo');
    expect(p.data?.imageUrl).toBe(`${PUBLIC}/cdn/101/IMG_1.webp`);
  });

  it('labels several photos, voice notes, videos and files', () => {
    const label = (over: Partial<MessagePushInput>) => buildMessagePush(dm(over))(DEFAULT);
    const three = label({ attachments: [plainImage(1), plainImage(2), plainImage(3)] });
    expect(three.body).toBe('📷 3 photos');
    expect(three.data?.imageCount).toBe(3);
    expect(three.data?.imageUrl).toBe(`${PUBLIC}/cdn/201/thumb.webp`);
    const voice = label({
      voiceMessage: true,
      attachments: [{ ...plainImage(), filename: 'voice.ogg', contentType: 'audio/ogg', thumbnailUrl: null }],
    });
    expect(voice.body).toBe('🎤 Voice message');
    expect(imageKeys(voice)).toEqual([]);
    const video = { filename: 'clip.mp4', contentType: 'video/mp4', url: '/cdn/6/clip.mp4', thumbnailUrl: null, encryptedThumbnail: false };
    expect(label({ attachments: [video] }).body).toBe('🎥 Video');
    expect(label({ attachments: [video, { ...video, url: '/cdn/8/b.mp4' }] }).body).toBe('🎥 2 videos');
    const pdf = { filename: 'a.pdf', contentType: 'application/pdf', url: '/cdn/9/a.pdf', thumbnailUrl: null, encryptedThumbnail: false };
    expect(label({ attachments: [pdf] }).body).toBe('📎 Attachment');
    expect(label({ attachments: [pdf, pdf] }).body).toBe('📎 2 attachments');
    // A caption wins over the label.
    expect(label({ content: 'notes', attachments: [pdf] }).body).toBe('notes');
  });

  it('cuts the body to 230 characters', () => {
    const p = buildMessagePush(dm({ content: 'x'.repeat(500) }))(DEFAULT);
    expect(p.body).toHaveLength(230);
    expect(p.body.endsWith('…')).toBe(true);
  });

  it('leaves out hidden words, also where they would be cut in the middle', () => {
    const body = (content: string) => buildMessagePush(dm({ content }))(DEFAULT).body;
    expect(body('the end: ||the cook did it||!')).toBe('the end: [hidden]!');
    expect(body(`||${'secret '.repeat(50)}||`)).toBe('[hidden]');
    expect(body(`${'x'.repeat(226)}||secret||`)).toBe(`${'x'.repeat(226)}[hi…`);
  });

  it('previews off: generic, nothing about the sender, no image address', () => {
    const p = buildMessagePush(dm({ content: 'hi', attachments: [plainImage()] }))(PREVIEWS_OFF);
    expect(p).toEqual({
      title: 'New message',
      body: 'Open app to see message.',
      url: '/channels/@me/7',
      tag: '7',
      kind: 'message',
      // Only the message id, which data already carries: nothing new shows.
      collapseId: 'msg-99',
      badge: 2,
      data: { channelId: '7', messageId: '99', isE2EE: false },
    });
  });

  it('a group DM names the group', () => {
    const p = buildMessagePush(dm({ isGroupDM: true, channelName: 'Weekend', content: 'yo' }))(DEFAULT);
    expect(p.data?.groupName).toBe('Weekend');
    const unnamed = buildMessagePush(dm({ isGroupDM: true, content: 'yo' }))(DEFAULT);
    expect(unnamed.data?.groupName).toBe('Group');
  });
});

describe('buildMessagePush — encrypted DMs', () => {
  it('detects encryption from the text OR any encrypted attachment', () => {
    expect(isEncryptedMessage(CIPHER, [])).toBe(true);
    expect(isEncryptedMessage('', [encVoice])).toBe(true);
    expect(isEncryptedMessage('', [encImage()])).toBe(true);
    expect(isEncryptedMessage('', [{ ...encImage(), filename: 'X.ZKE', encryptedThumbnail: false }])).toBe(true);
    expect(isEncryptedMessage('hi', [plainImage()])).toBe(false);
  });

  it('previews on, caption + photo: "Encrypted message", the ciphertext and the ENCRYPTED thumbnail address', () => {
    const p = buildMessagePush(
      dm({ content: CIPHER, attachments: [encImage()], conversationE2ee: true }),
    )(PREVIEWS_ON);
    expect(p).toMatchObject({
      title: 'Ari',
      body: 'Encrypted message',
      mutableContent: true,
      data: {
        isE2EE: true,
        authorName: 'Ari',
        e2ee: CIPHER,
        e2eeImageUrl: `${PUBLIC}/cdn/401/thumb.webp.zke`,
        imageCount: 1,
      },
    });
    // imageUrl keeps meaning "a plaintext image": never ciphertext.
    expect(p.data).not.toHaveProperty('imageUrl');
  });

  it('a photo alone, default settings: generic, no image address, no sender, isE2EE true', () => {
    // conversationE2ee deliberately false: the encrypted attachment alone
    // must make it an encrypted conversation (the quick-reply leak fix).
    const p = buildMessagePush(dm({ attachments: [encImage()] }))(DEFAULT);
    expect(p).toEqual({
      title: 'New message',
      body: 'Open app to see message.',
      url: '/channels/@me/7',
      tag: '7',
      kind: 'message',
      // Only the message id, which data already carries: nothing new shows.
      collapseId: 'msg-99',
      badge: 2,
      data: { channelId: '7', messageId: '99', isE2EE: true },
    });
  });

  it('an encrypted voice note: hidden by default; with previews on, the voice label (no ciphertext to ship)', () => {
    const input = dm({ voiceMessage: true, attachments: [encVoice] });
    expect(buildMessagePush(input)(DEFAULT).data).toEqual({ channelId: '7', messageId: '99', isE2EE: true });
    const on = buildMessagePush(input)(PREVIEWS_ON);
    expect(on).toMatchObject({ title: 'Ari', body: '🎤 Voice message', data: { isE2EE: true } });
    expect(on.data).not.toHaveProperty('e2ee');
    expect(imageKeys(on)).toEqual([]);
  });

  it('previews on, several encrypted photos, no caption: the label, the first encrypted thumbnail, the count', () => {
    const p = buildMessagePush(dm({ attachments: [encImage(1), encImage(2)] }))(PREVIEWS_ON);
    expect(p.body).toBe('📷 2 photos');
    expect(p.data).toMatchObject({ e2eeImageUrl: `${PUBLIC}/cdn/401/thumb.webp.zke`, imageCount: 2, isE2EE: true });
    expect(p.data).not.toHaveProperty('e2ee');
  });

  it('previews off: no image address even for an encrypted photo', () => {
    const p = buildMessagePush(
      dm({ content: CIPHER, attachments: [encImage()], conversationE2ee: true }),
    )(PREVIEWS_OFF);
    expect(imageKeys(p)).toEqual([]);
    expect(p.data).toEqual({ channelId: '7', messageId: '99', isE2EE: true });
  });

  it('a plaintext send into an encrypted conversation: hidden by default, and a reply still encrypts', () => {
    const input = dm({ content: 'oops, plaintext', conversationE2ee: true });
    expect(buildMessagePush(input)(DEFAULT).data).toEqual({ channelId: '7', messageId: '99', isE2EE: true });
    // Previews on: it IS plaintext on the server, so it shows — flagged E2EE.
    expect(buildMessagePush(input)(PREVIEWS_ON)).toMatchObject({
      title: 'Ari',
      body: 'oops, plaintext',
      data: { isE2EE: true },
    });
  });

  it('a supervised pair (E2EE suppressed): plaintext preview, isE2EE false', () => {
    const p = buildMessagePush(dm({ content: 'hi kid', conversationE2ee: false }))(DEFAULT);
    expect(p).toMatchObject({ title: 'Ari', body: 'hi kid', data: { isE2EE: false } });
  });

  it('ships the ciphertext only when it fits beside the encrypted thumbnail address', () => {
    const big = 'zkE2EE/3:' + 'A'.repeat(E2EE_PUSH_MAX - 9);
    expect(big).toHaveLength(E2EE_PUSH_MAX);
    // No image: the full allowance.
    expect(buildMessagePush(dm({ content: big }))(PREVIEWS_ON).data?.e2ee).toBe(big);
    // With one, the allowance shrinks by its address: the caption stays home
    // (the extension shows "Encrypted message") but the photo still goes.
    const withImage = buildMessagePush(dm({ content: big, attachments: [encImage()] }))(PREVIEWS_ON);
    expect(withImage.data).not.toHaveProperty('e2ee');
    expect(withImage.data?.e2eeImageUrl).toBeDefined();
    expect(withImage.body).toBe('Encrypted message');
    // Too big even alone.
    expect(buildMessagePush(dm({ content: big + 'A' }))(PREVIEWS_ON).data).not.toHaveProperty('e2ee');
  });
});

describe('buildMessagePush — guild channels', () => {
  it('names the channel, never hides, and attaches a plaintext image', () => {
    const p = buildMessagePush(guild({ content: 'gm', attachments: [plainImage()] }))(DEFAULT);
    expect(p).toMatchObject({
      title: 'Ari',
      body: 'gm  ·  #general',
      url: '/channels/3/7',
      kind: 'message',
      data: { isE2EE: false, groupName: '#general', imageUrl: `${PUBLIC}/cdn/201/thumb.webp`, authorName: 'Ari' },
    });
  });

  it('an NSFW channel gets no image address', () => {
    const p = buildMessagePush(guild({ nsfw: true, attachments: [plainImage()] }))(DEFAULT);
    expect(p.body).toBe('📷 Photo  ·  #general');
    expect(imageKeys(p)).toEqual([]);
  });

  it('text that only looks like ciphertext reads generic, not "zkE2EE/…"', () => {
    const p = buildMessagePush(guild({ content: CIPHER }))(DEFAULT);
    expect(p).toMatchObject({ title: 'New message', body: 'Open app to see message.', data: { isE2EE: false } });
  });
});

describe('one notification per message (iOS apns-collapse-id)', () => {
  // A second delivery of the same message must replace the first on the
  // iPhone, never stack beside it: every branch carries the message's id.
  const branches: Array<[string, PushPayload]> = [
    ['plaintext DM', buildMessagePush(dm({ content: 'hi' }))(DEFAULT)],
    ['DM with previews off', buildMessagePush(dm({ content: 'hi' }))(PREVIEWS_OFF)],
    ['encrypted DM, hidden by default', buildMessagePush(dm({ content: CIPHER }))(DEFAULT)],
    ['encrypted DM, previews on', buildMessagePush(dm({ content: CIPHER }))(PREVIEWS_ON)],
    ['group DM', buildMessagePush(dm({ isGroupDM: true, channelName: 'Trip', content: 'hi' }))(DEFAULT)],
    ['guild channel', buildMessagePush(guild({ content: 'gm' }))(DEFAULT)],
  ];
  it.each(branches)('%s: collapse id = the message id, sent as the header', (_name, p) => {
    expect(p.collapseId).toBe('msg-99');
    expect(apnsCollapseId(p)).toBe('msg-99');
  });

  it('is the same for every recipient of a message and differs between messages', () => {
    const pushFor = buildMessagePush(dm({ content: 'hi', isGroupDM: true }));
    expect(pushFor(PREVIEWS_ON).collapseId).toBe(pushFor(PREVIEWS_OFF).collapseId);
    const other = buildMessagePush(dm({ content: 'hi', messageId: 100n }))(DEFAULT);
    expect(other.collapseId).toBe('msg-100');
  });

  it('rides in the header only, never in the APNs JSON body', () => {
    const p = buildMessagePush(dm({ content: 'hi' }))(DEFAULT);
    expect(buildApnsPayload(p)).not.toContain('collapse');
  });

  it('is left off when absent or over Apple\'s 64-byte cap (Apple would refuse the push)', () => {
    expect(apnsCollapseId({ title: 't', body: 'b' })).toBeUndefined();
    expect(apnsCollapseId({ title: 't', body: 'b', collapseId: '' })).toBeUndefined();
    expect(apnsCollapseId({ title: 't', body: 'b', collapseId: 'x'.repeat(64) })).toBe('x'.repeat(64));
    expect(apnsCollapseId({ title: 't', body: 'b', collapseId: 'x'.repeat(65) })).toBeUndefined();
    // Bytes, not characters: 22 four-byte characters are 88 bytes.
    expect(apnsCollapseId({ title: 't', body: 'b', collapseId: '𝐀'.repeat(22) })).toBeUndefined();
    // A real message id is far inside the cap.
    expect(apnsCollapseId({ title: 't', body: 'b', collapseId: 'msg-9223372036854775807' })).toBe(
      'msg-9223372036854775807',
    );
  });
});

describe('the APNs request carries the collapse id as a header', () => {
  it('sets apns-collapse-id only when there is one', () => {
    const withId = apnsRequestHeaders('abc123', 'jwt', { topic: 'com.example.app', collapseId: 'msg-42' });
    expect(withId['apns-collapse-id']).toBe('msg-42');
    expect(withId[':path']).toBe('/3/device/abc123');
    expect(withId.authorization).toBe('bearer jwt');
    expect(withId['apns-push-type']).toBe('alert');

    const without = apnsRequestHeaders('abc123', 'jwt', { topic: 'com.example.app' });
    expect(without).not.toHaveProperty('apns-collapse-id');
    expect(apnsRequestHeaders('abc123', 'jwt', { topic: 'x', collapseId: '' })).not.toHaveProperty('apns-collapse-id');
  });

  it('a VoIP push keeps its own type and expiry, and no collapse id unless given', () => {
    const voip = apnsRequestHeaders('abc123', 'jwt', { topic: 'com.example.app.voip', pushType: 'voip', expiration: 0 });
    expect(voip['apns-push-type']).toBe('voip');
    expect(voip['apns-expiration']).toBe('0');
    expect(voip).not.toHaveProperty('apns-collapse-id');
  });
});

describe('transport byte budgets', () => {
  // 4-byte characters that aren't emoji (display names refuse emoji).
  const WIDE = '𝔄';
  const longPath = (n: number, ext: string) => `/cdn/123456789012345678/${'n'.repeat(n)}${ext}`;

  /** The biggest encrypted-DM push the builder can produce: a 32-character
   *  4-byte name, a 100-character 4-byte group name, a long avatar address,
   *  an encrypted photo with a long thumbnail address, and the largest
   *  caption ciphertext that still "fits" beside it. */
  function worstEncrypted(): PushPayload {
    const att: MessagePushAttachment = {
      ...encImage(),
      thumbnailUrl: longPath(150, '.webp.zke'),
    };
    const e2eeImageUrl = `${PUBLIC}${att.thumbnailUrl}`;
    const content = 'zkE2EE/3:' + 'B'.repeat(E2EE_PUSH_MAX - 9 - (e2eeImageUrl.length + 24));
    const p = buildMessagePush(
      dm({
        channelId: 123456789012345678n,
        messageId: 123456789012345679n,
        authorId: 123456789012345670n,
        authorName: WIDE.repeat(32),
        authorAvatarUrl: longPath(120, '.webp'),
        isGroupDM: true,
        channelName: WIDE.repeat(100),
        content,
        attachments: [att],
      }),
    )({ showPreview: true, badge: 9999 });
    // The builder did ship everything: the transports have to make it fit.
    expect(p.data).toMatchObject({ e2ee: content, e2eeImageUrl, groupName: WIDE.repeat(100) });
    return p;
  }

  it('APNs: the worst encrypted DM push fits in 4096 bytes and keeps its ciphertext', () => {
    const p = worstEncrypted();
    // As built it would NOT fit — APNs would refuse the notification.
    const unguardedAps = {
      alert: { title: p.title, body: p.body },
      sound: 'default',
      'mutable-content': 1,
      badge: p.badge,
      'thread-id': p.tag,
      category: 'message',
    };
    const unguarded = JSON.stringify({ aps: unguardedAps, ...p.data, url: p.url, kind: p.kind });
    expect(Buffer.byteLength(unguarded, 'utf8')).toBeGreaterThan(APNS_MAX_PAYLOAD_BYTES);
    const json = buildApnsPayload(p);
    expect(Buffer.byteLength(json, 'utf8')).toBeLessThanOrEqual(APNS_MAX_PAYLOAD_BYTES);
    const parsed = JSON.parse(json);
    // The decrypted caption beats the photo: the image address goes first.
    expect(parsed.e2ee).toBe(p.data!.e2ee);
    expect(parsed).not.toHaveProperty('e2eeImageUrl');
    expect(parsed).not.toHaveProperty('imageCount');
    expect(parsed).toMatchObject({
      channelId: '123456789012345678',
      messageId: '123456789012345679',
      isE2EE: true,
      kind: 'message',
      url: '/channels/@me/123456789012345678',
    });
    expect(parsed.aps).toMatchObject({ category: 'message', badge: 9999, 'mutable-content': 1 });
  });

  it('FCM: the worst encrypted DM push fits in 4096 bytes of data, every value a string', () => {
    const p = worstEncrypted();
    const msg = buildFcmMessage(p, 'tok') as { token: string; data: Record<string, unknown> };
    expect(msg.token).toBe('tok');
    expect(Buffer.byteLength(JSON.stringify(msg.data), 'utf8')).toBeLessThanOrEqual(FCM_MAX_DATA_BYTES);
    for (const v of Object.values(msg.data)) expect(typeof v).toBe('string');
    expect(msg.data.e2ee).toBe(p.data!.e2ee);
    expect(msg.data).not.toHaveProperty('e2eeImageUrl');
    expect(msg.data).toMatchObject({ title: WIDE.repeat(32), body: 'Encrypted message', kind: 'message', badge: '9999', isE2EE: 'true' });
  });

  it('a pathological payload drops every optional extra, the ciphertext last, and keeps routing', () => {
    const huge: PushPayload = {
      title: WIDE.repeat(32),
      body: '😀'.repeat(230),
      url: '/channels/@me/1',
      tag: '1',
      kind: 'message',
      data: {
        channelId: '1',
        messageId: '2',
        isE2EE: true,
        senderAvatar: `${PUBLIC}${longPath(150, '.webp')}`,
        groupName: WIDE.repeat(100),
        e2ee: 'zkE2EE/3:' + 'C'.repeat(E2EE_PUSH_MAX - 9),
        imageUrl: `${PUBLIC}${longPath(150, '.webp')}`,
      },
    };
    const apns = JSON.parse(buildApnsPayload(huge));
    expect(Buffer.byteLength(JSON.stringify(apns), 'utf8')).toBeLessThanOrEqual(APNS_MAX_PAYLOAD_BYTES);
    for (const k of ['imageUrl', 'senderAvatar', 'groupName', 'e2ee']) expect(apns).not.toHaveProperty(k);
    expect(apns).toMatchObject({ channelId: '1', messageId: '2', isE2EE: true });
    const fcm = buildFcmMessage(huge, 't') as { data: Record<string, string> };
    expect(Buffer.byteLength(JSON.stringify(fcm.data), 'utf8')).toBeLessThanOrEqual(FCM_MAX_DATA_BYTES);
    expect(fcm.data).toMatchObject({ channelId: '1', messageId: '2', body: '😀'.repeat(230) });
    expect(fcm.data).not.toHaveProperty('e2ee');
  });

  it('a payload that already fits is left whole', () => {
    const small: PushPayload = {
      title: 'Ari',
      body: 'hi',
      kind: 'message',
      data: { channelId: '1', imageUrl: `${PUBLIC}/cdn/1/a.webp`, senderAvatar: `${PUBLIC}/cdn/2/b.webp`, e2ee: CIPHER },
    };
    expect(JSON.parse(buildApnsPayload(small))).toMatchObject(small.data!);
    expect((buildFcmMessage(small, 't') as { data: Record<string, string> }).data).toMatchObject(small.data!);
  });
});

describe('Web Push body', () => {
  it('strips what only the native extensions use (ciphertext, encrypted thumbnail address)', () => {
    const body = JSON.parse(
      webPushBody({
        title: 'Ari',
        body: 'Encrypted message',
        url: '/channels/@me/7',
        data: { channelId: '7', isE2EE: true, e2ee: CIPHER, e2eeImageUrl: `${PUBLIC}/x.zke`, imageCount: 1 },
      }),
    );
    expect(body).toEqual({
      title: 'Ari',
      body: 'Encrypted message',
      url: '/channels/@me/7',
      data: { channelId: '7', isE2EE: true, imageCount: 1 },
    });
    // Nothing to strip: unchanged.
    const plain: PushPayload = { title: 'a', body: 'b', data: { imageUrl: `${PUBLIC}/i.webp` } };
    expect(webPushBody(plain)).toBe(JSON.stringify(plain));
  });
});

describe('FCM dead-token classifier', () => {
  const invalidArg = (message: string, details: unknown[] = []) => ({
    error: { code: 400, status: 'INVALID_ARGUMENT', message, details },
  });

  it('a 404 / UNREGISTERED token is dead', () => {
    expect(isPermanentFcmFailure(404, { error: { code: 404, status: 'NOT_FOUND', message: 'Requested entity was not found.' } })).toBe(true);
    expect(
      isPermanentFcmFailure(404, {
        error: { status: 'NOT_FOUND', details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }] },
      }),
    ).toBe(true);
  });

  it('INVALID_ARGUMENT about the registration token is dead', () => {
    expect(isPermanentFcmFailure(400, invalidArg('The registration token is not a valid FCM registration token'))).toBe(true);
    expect(
      isPermanentFcmFailure(
        400,
        invalidArg('Request contains an invalid argument.', [
          { '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field: 'message.token', description: 'Invalid value' }] },
        ]),
      ),
    ).toBe(true);
  });

  it('INVALID_ARGUMENT about the MESSAGE (too big, bad field) keeps the token', () => {
    expect(isPermanentFcmFailure(400, invalidArg('Message is too big'))).toBe(false);
    expect(
      isPermanentFcmFailure(
        400,
        invalidArg('Request contains an invalid argument.', [
          { '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'INVALID_ARGUMENT' },
          { '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field: 'message.data', description: 'Message payload is too large' }] },
        ]),
      ),
    ).toBe(false);
  });

  it('transient or unknown failures keep the token', () => {
    expect(isPermanentFcmFailure(500, { error: { status: 'INTERNAL' } })).toBe(false);
    expect(isPermanentFcmFailure(429, { error: { status: 'RESOURCE_EXHAUSTED' } })).toBe(false);
    expect(isPermanentFcmFailure(403, { error: { status: 'PERMISSION_DENIED', details: [{ errorCode: 'SENDER_ID_MISMATCH' }] } })).toBe(false);
    expect(isPermanentFcmFailure(400, null)).toBe(false);
    expect(isPermanentFcmFailure(400, 'not json')).toBe(false);
  });
});
