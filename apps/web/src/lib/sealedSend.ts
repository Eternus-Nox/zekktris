/**
 * What goes into a one-to-one chat
 * --------------------------------
 * Encrypted with the chat's password where the chat is encrypted, as typed
 * where it isn't. One place decides, for the composer, a Retry and a scheduled
 * message, by what the chat is at that moment.
 */

import type { Channel, FamilySummary } from '@zekktris/client';
import { encryptForDm, hasLocalKey } from './e2ee';
import { e2eeSupported, E2EE_INSECURE_MESSAGE } from './e2eeSupport';
import type { SendInput } from './sendPayload';

/** The most the server takes in one message. */
const MAX_CONTENT = 4000;

/**
 * Whether a 1:1 DM's E2EE must be suppressed because the current user is
 * a supervised child and the peer is NOT one of their parents. A
 * supervised child's DMs are plaintext so the parent can review them;
 * DMs with the parent themselves stay encrypted and private. Returns
 * false for everyone who isn't a supervised child.
 */
export function dmE2eeSuppressed(
  supervision: FamilySummary | null,
  channel: Channel,
): boolean {
  if (!supervision || supervision.supervisedBy.length === 0) return false;
  const peerId =
    channel.recipients && channel.recipients[0] ? channel.recipients[0].id : null;
  // Unknown peer → suppress (safer: keeps it monitorable rather than
  // silently encrypting around supervision).
  if (!peerId) return true;
  const parentIds = new Set(supervision.supervisedBy.map((p) => p.id));
  return !parentIds.has(peerId);
}

/** What a chat's messages are encrypted with just now: the mark of its
    password (`''` in a chat that has none), or null where they go as typed. */
export function sealOf(channel: Channel, supervision: FamilySummary | null): string | null {
  if (channel.type !== 'dm' || !channel.e2eeEnabled || dmE2eeSuppressed(supervision, channel)) return null;
  return channel.e2eeVerifier ?? '';
}

/**
 * `input` the way the chat takes it now, or why it can't go there. One that
 * was encrypted before is encrypted anew, from the words as they were typed.
 */
export async function sealFor(
  channel: Channel,
  supervision: FamilySummary | null,
  input: SendInput,
): Promise<{ input: SendInput } | { refusal: string }> {
  const words = input.seal?.words ?? input.content;
  const key = sealOf(channel, supervision);
  if (key !== null && input.poll) return { refusal: "Polls can't be sent in an encrypted chat." };
  // Nothing in it that is read (a sticker) goes as it is, too.
  if (key === null || (words === '' && !input.files?.length)) {
    return { input: { ...input, content: words, seal: { words, key }, encryptAttachmentsForDm: undefined } };
  }
  if (!e2eeSupported()) return { refusal: E2EE_INSECURE_MESSAGE };
  // Without words, too: it drops a password that isn't the chat's any more,
  // which would lock the files for everyone.
  const sealed = await encryptForDm(words, channel.id, key);
  if (sealed === null) {
    return {
      refusal: hasLocalKey(channel.id)
        ? 'Encryption failed — message not sent.'
        : 'Enter the conversation password to send encrypted messages.',
    };
  }
  // A third longer than what was typed: said here, the server's own words for
  // it are cryptic.
  if (sealed.length > MAX_CONTENT) {
    return { refusal: 'This message is too long for an encrypted chat. Shorten it and try again.' };
  }
  return {
    input: {
      ...input,
      content: words === '' ? '' : sealed,
      seal: { words, key },
      encryptAttachmentsForDm: input.files?.length ? channel.id : undefined,
    },
  };
}
