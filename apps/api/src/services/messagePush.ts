/**
 * Message push payloads
 * ---------------------
 * What each recipient's notification for a new message says. Pure — no I/O:
 * the send route gathers the facts (who sent what, where, each recipient's
 * preview preference and badge) and fans the result out through push.ts.
 * Pulled out of the route so every case can be unit-tested
 * (test/message-push.test.ts).
 *
 * LAYOUT. Title = the sender's name, body = the message (cut to 230
 * characters) or a media label, plus "  ·  #channel" in a guild. iOS adds a
 * "from Zekktris" line for web pushes on its own, so the brand never goes in
 * the title:
 *
 *   Ari                    ← title
 *   from Zekktris          ← iOS-injected (web push only)
 *   hey are you free?      ← body
 *
 * ENCRYPTED DMs. The server can't read an E2EE message, and the user chose
 * encryption for privacy, so by default an encrypted DM's push says neither
 * who wrote nor what: "New message" / "Open app to see message." — and its
 * payload carries nothing the device could dress it up with (no author id or
 * name: Android built the sender's name into the notification from them).
 * A recipient who turned on previews for that DM gets the sender's name and
 * "Encrypted message", plus what the iOS Notification Service Extension needs
 * to show the real thing on-device: the caption's ciphertext (`e2ee`) and the
 * address of the photo's ENCRYPTED thumbnail (`e2eeImageUrl`), both decrypted
 * with the DM key it already holds. Clients without the extension keep the
 * fallback text.
 *
 * WHAT COUNTS AS ENCRYPTED. A message is encrypted if its text is ciphertext
 * (`zkE2EE/<v>:`) OR it carries an encrypted attachment (a `.zke` file, or an
 * image sent with its encrypted thumbnail) — a voice note or an uncaptioned
 * photo has no text at all. A CONVERSATION is encrypted if this message is,
 * or E2EE is on for the DM and supervision doesn't suppress it (the caller
 * works that out). The conversation flag drives the hidden-by-default rule,
 * the generic wording and `isE2EE`, which the apps' notification Reply (iOS,
 * Apple Watch, Android) trusts to decide whether to encrypt the reply: when
 * only the text was checked, a reply to an uncaptioned encrypted photo went
 * into the encrypted DM as PLAINTEXT.
 *
 * IMAGES. `imageUrl` keeps its meaning — the absolute address of a PLAINTEXT
 * image (its server thumbnail when there is one) — because installed iOS
 * builds download and attach it. `e2eeImageUrl` is new and only ever points
 * at ciphertext (the client-encrypted thumbnail), only when previews are on.
 * Neither is sent for an NSFW channel: the lock screen is no place for it.
 *
 * SIZE. APNs and FCM refuse a payload over 4 KB outright, so the ciphertext
 * rides along only if it fits next to everything else; the transports then
 * enforce the byte budget on the final payload (services/pushBudget.ts).
 */

import { withoutHidden } from '@zekktris/shared/hiddenText';
import type { PushPayload } from './push';
import { E2EE_CIPHERTEXT_RE } from './messageGates';

/** Body budget (characters). APNs shows ~240 characters in practice; the
 *  "  ·  #channel" suffix of a guild push comes out of it. */
export const PUSH_BODY_MAX = 230;

/**
 * The most ciphertext that rides in a push for on-device decryption. APNs
 * rejects a payload over ~4 KB outright — no notification at all — so this
 * leaves headroom for the title, body, routing data and badge, the
 * communication-notification fields (`senderAvatar` is a ~90-char absolute
 * CDN URL, plus a group name), and an encrypted thumbnail's address (which is
 * subtracted when present). Larger captions just show the fallback.
 */
export const E2EE_PUSH_MAX = 3300;

/** Room for the `"e2eeImageUrl":"…",` wrapper around the address. */
const E2EE_IMAGE_KEY_OVERHEAD = 24;

export const GENERIC_TITLE = 'New message';
export const GENERIC_BODY = 'Open app to see message.';
/** What a recipient with previews on sees for an encrypted caption until
 *  their notification extension decrypts it (and forever, without one). */
export const ENCRYPTED_BODY = 'Encrypted message';

export interface MessagePushAttachment {
  /** Stored filename: `<original>.zke` for an encrypted file. */
  filename: string;
  /** Stored (normalized) type: application/octet-stream for every `.zke`. */
  contentType: string | null;
  /** `/cdn/…` path of the file itself. */
  url: string;
  /** `/cdn/…` path of its thumbnail row: the server's webp for a plaintext
   *  image, the client's ENCRYPTED thumbnail for an E2EE image, else null. */
  thumbnailUrl: string | null;
  /** The client sent an encrypted thumbnail with it — only E2EE images get
   *  one, so this is how an encrypted (octet-stream) photo is recognised. */
  encryptedThumbnail: boolean;
}

export interface MessagePushInput {
  isDM: boolean;
  /** Three or more participants: the notification names the group. */
  isGroupDM: boolean;
  channelId: bigint;
  guildId: bigint | null;
  channelName: string | null;
  /** An NSFW guild channel: no image addresses. */
  nsfw: boolean;
  messageId: bigint;
  authorId: bigint;
  authorName: string;
  /** The author's avatar as stored (`/cdn/…`, validated on write), or null. */
  authorAvatarUrl: string | null;
  content: string;
  /** The message is a voice note (its one attachment is the audio). */
  voiceMessage: boolean;
  attachments: MessagePushAttachment[];
  /** DMs: E2EE is on for this conversation and supervision doesn't suppress
   *  it. Only needs to be right when isEncryptedMessage() is false (an
   *  encrypted message makes the conversation encrypted either way). */
  conversationE2ee: boolean;
  /** Origin the `/cdn/…` paths are joined to (env.PUBLIC_URL). */
  publicUrl: string;
}

export interface MessagePushRecipient {
  /** Their "show previews" choice for this DM; undefined = the default
   *  (shown for a plaintext DM, hidden for an encrypted one). Ignored in a
   *  guild. */
  showPreview?: boolean;
  /** App-icon badge (their total unread count). */
  badge: number;
}

const isZke = (a: MessagePushAttachment) => /\.zke$/i.test(a.filename);

/** Text is ciphertext, or any attachment is encrypted. */
export function isEncryptedMessage(content: string, attachments: MessagePushAttachment[]): boolean {
  return E2EE_CIPHERTEXT_RE.test(content) || attachments.some((a) => isZke(a) || a.encryptedThumbnail);
}

interface Media {
  label: string;
  /** Photos in the message (plaintext images + encrypted ones). */
  photoCount: number;
  /** `/cdn/…` path of the first plaintext image's thumbnail (or itself). */
  plainImagePath: string | null;
  /** `/cdn/…` path of the first encrypted image's encrypted thumbnail. */
  encryptedImagePath: string | null;
}

function describeMedia(input: MessagePushInput): Media {
  const atts = input.attachments;
  const isPlainImage = (a: MessagePushAttachment) => !isZke(a) && /^image\//i.test(a.contentType ?? '');
  const isEncImage = (a: MessagePushAttachment) => a.encryptedThumbnail;
  const photos = atts.filter((a) => isPlainImage(a) || isEncImage(a));
  const videos = atts.filter((a) => !isZke(a) && /^video\//i.test(a.contentType ?? ''));
  let label = '';
  if (input.voiceMessage && atts.length > 0) label = '🎤 Voice message';
  else if (photos.length === 1) label = '📷 Photo';
  else if (photos.length > 1) label = `📷 ${photos.length} photos`;
  else if (videos.length === 1) label = '🎥 Video';
  else if (videos.length > 1) label = `🎥 ${videos.length} videos`;
  else if (atts.length === 1) label = '📎 Attachment';
  else if (atts.length > 1) label = `📎 ${atts.length} attachments`;
  const plain = atts.find(isPlainImage);
  const enc = atts.find((a) => isEncImage(a) && a.thumbnailUrl !== null);
  return {
    label,
    photoCount: photos.length,
    plainImagePath: plain ? (plain.thumbnailUrl ?? plain.url) : null,
    encryptedImagePath: enc ? enc.thumbnailUrl : null,
  };
}

/** The iOS collapse id of a message's push: the same for every recipient and
 *  every delivery of that message, unique to it. */
export function messageCollapseId(messageId: bigint): string {
  return `msg-${messageId.toString()}`;
}

/** Not in the middle of an emoji: half of one is no text. */
function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1).replace(/[\ud800-\udbff]$/, '') + '…' : text;
}

/**
 * Build the per-recipient payload function for one new message. Call it once
 * per message; the returned function is cheap and pure, so push.ts may call
 * it per transport per recipient.
 */
export function buildMessagePush(input: MessagePushInput): (r: MessagePushRecipient) => PushPayload {
  const contentEncrypted = E2EE_CIPHERTEXT_RE.test(input.content);
  const messageEncrypted = isEncryptedMessage(input.content, input.attachments);
  const conversationEncrypted = input.isDM && (messageEncrypted || input.conversationE2ee);
  const media = describeMedia(input);
  const channelName = input.channelName ?? 'a channel';
  const cid = input.channelId.toString();

  // The body: the text (never ciphertext) or the media label.
  const suffix = input.isDM ? '' : `  ·  #${channelName}`;
  const room = Math.max(40, PUSH_BODY_MAX - suffix.length);
  const plainText = contentEncrypted ? '' : truncate(withoutHidden(input.content), room);
  const messagePart = plainText || media.label;
  const contentBody = input.isDM ? messagePart : `${messagePart}${suffix}`;

  const url = input.isDM
    ? `/channels/@me/${cid}`
    : `/channels/${(input.guildId ?? 0n).toString()}/${cid}`;
  // Sender's avatar for the iOS communication styling (the face on the lock
  // screen, the voice Siri announces). `avatarUrl` is validated `/cdn/…` on
  // write, so the join can never produce an attacker-supplied absolute URL.
  const senderAvatar = input.authorAvatarUrl ? `${input.publicUrl}${input.authorAvatarUrl}` : undefined;
  const imageUrl =
    !input.nsfw && media.plainImagePath ? `${input.publicUrl}${media.plainImagePath}` : undefined;
  const e2eeImageUrl =
    !input.nsfw && media.encryptedImagePath ? `${input.publicUrl}${media.encryptedImagePath}` : undefined;
  const imageCount = media.photoCount > 0 ? media.photoCount : undefined;

  // One notification per message on iOS (apns-collapse-id): a second delivery
  // of the same message replaces the first instead of stacking beside it.
  const collapseId = messageCollapseId(input.messageId);

  // Routing data every content-bearing push carries, so a tap can jump to the
  // exact message and, in a guild, prefill a reply to the author.
  const routeData = {
    channelId: cid,
    messageId: input.messageId.toString(),
    authorId: input.authorId.toString(),
    authorName: input.authorName,
  };

  if (!input.isDM) {
    // Guild messages are never E2EE; their per-DM preview pref doesn't apply.
    // Text that merely LOOKS like ciphertext (any text can carry the prefix)
    // still gets the generic wording rather than a "zkE2EE/…" preview.
    const title = contentEncrypted ? GENERIC_TITLE : input.authorName;
    const body = contentEncrypted ? GENERIC_BODY : contentBody;
    return (r) => ({
      title,
      body,
      url,
      tag: cid,
      kind: 'message',
      collapseId,
      badge: r.badge,
      // Always, not just for images: the extension also applies the
      // communication styling (sender's face + Siri announcement).
      mutableContent: true,
      data: {
        ...routeData,
        isE2EE: false,
        ...(senderAvatar ? { senderAvatar } : {}),
        // A guild channel IS the group conversation, so it names itself.
        groupName: `#${channelName}`,
        ...(imageUrl ? { imageUrl, imageCount } : {}),
      },
    });
  }

  // iOS COMMUNICATION NOTIFICATIONS: the extension rebuilds a content-bearing
  // push as an INSendMessageIntent (sender's face on the lock screen, Siri
  // announcing it through AirPods). Only payloads that already put the
  // sender's NAME in the title carry these; the hidden payload carries nothing
  // the extension could dress it up with (it enforces the same rule itself).
  const commData = {
    ...(senderAvatar ? { senderAvatar } : {}),
    ...(input.isGroupDM ? { groupName: input.channelName ?? 'Group' } : {}),
  };
  const common = { url, tag: cid, kind: 'message' as const, collapseId };
  // The caption's ciphertext rides along for on-device decryption only when
  // it fits beside the encrypted thumbnail's address.
  const e2eeFits =
    contentEncrypted &&
    input.content.length <=
      E2EE_PUSH_MAX - (e2eeImageUrl ? e2eeImageUrl.length + E2EE_IMAGE_KEY_OVERHEAD : 0);

  return (r) => {
    const showContent = r.showPreview ?? !conversationEncrypted;
    if (!showContent) {
      // Hidden: who and what both stay off the lock screen. channelId +
      // messageId route the tap; isE2EE tells the Reply action to encrypt.
      return {
        title: GENERIC_TITLE,
        body: GENERIC_BODY,
        ...common,
        badge: r.badge,
        data: { channelId: cid, messageId: routeData.messageId, isE2EE: conversationEncrypted },
      };
    }
    if (messageEncrypted) {
      // Previews on, encrypted message: name + "Encrypted message" (or the
      // media label for an uncaptioned voice note / photo), and the
      // extension decrypts what it can. mutable-content unconditionally: even
      // when nothing fits, the extension still applies the styling.
      return {
        title: input.authorName,
        body: contentEncrypted ? ENCRYPTED_BODY : messagePart || ENCRYPTED_BODY,
        ...common,
        badge: r.badge,
        mutableContent: true,
        data: {
          ...routeData,
          isE2EE: true,
          ...commData,
          ...(e2eeFits ? { e2ee: input.content } : {}),
          ...(e2eeImageUrl ? { e2eeImageUrl, imageCount } : {}),
        },
      };
    }
    // Previews on, plaintext message (in a plaintext DM — or a plaintext send
    // into an encrypted one, which still flags isE2EE so the reply encrypts).
    // Runs the extension for a plain text DM too: without it there is no
    // communication styling on the ordinary message, which is most of them.
    return {
      title: input.authorName,
      body: contentBody,
      ...common,
      badge: r.badge,
      mutableContent: true,
      data: {
        ...routeData,
        isE2EE: conversationEncrypted,
        ...commData,
        ...(imageUrl ? { imageUrl, imageCount } : {}),
      },
    };
  };
}
