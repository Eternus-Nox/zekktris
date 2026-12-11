/**
 * Encrypted-download progress
 * ---------------------------
 * How far an E2EE (.zke) attachment's download has got: lib/e2ee's
 * decryptedMediaURL streams the ciphertext and writes here, the attachment
 * card reads it (useMediaDownloadProgress) to say "Downloading 42% · 14.7 of
 * 35.0 MB", then "Decrypting…".
 *
 * Keyed like the decrypted-media cache — by channel + url — because callers
 * asking for the same attachment share one in-flight download, so they share
 * its progress too. Published on a new whole percent or a phase change only,
 * through the frame-coalesced progress store (lib/progressStore).
 */

import { percentOf, type DownloadStatus } from './transferProgress';
import { createProgressStore, useProgressValue } from './progressStore';

export type MediaDownloadProgress = DownloadStatus;

const store = createProgressStore<MediaDownloadProgress>();

/** The key of one attachment's download: its channel and its url (the same
    pair the decrypted-media cache is keyed by). */
export function mediaDownloadKey(channelId: string, url: string): string {
  return `${channelId}\u0000${url}`;
}

/** Record progress (`undefined`: the download is over, either way). Skips
    an update that wouldn't change what the card says. */
export function setMediaDownloadProgress(key: string, next: MediaDownloadProgress | undefined): void {
  if (next === undefined) {
    store.set(key, undefined);
    return;
  }
  const prev = store.get(key);
  if (
    prev &&
    prev.phase === next.phase &&
    prev.total === next.total &&
    percentOf(prev.loaded, prev.total) === percentOf(next.loaded, next.total) &&
    // Without a total the label shows megabytes: publish each new tenth.
    (next.total !== null || Math.floor(prev.loaded / 104_858) === Math.floor(next.loaded / 104_858))
  ) {
    return;
  }
  store.set(key, next);
}

export function getMediaDownloadProgress(key: string): MediaDownloadProgress | undefined {
  return store.get(key);
}

/** Deliver any pending notification now (tests). */
export function flushMediaDownloadProgress(): void {
  store.flush();
}

/** One attachment's download progress, while it downloads or decrypts. */
export function useMediaDownloadProgress(
  channelId: string | undefined,
  url: string | null | undefined,
): MediaDownloadProgress | undefined {
  return useProgressValue(store, channelId && url ? mediaDownloadKey(channelId, url) : undefined);
}

/**
 * Read a response body to the end, reporting bytes as they arrive. The total
 * is the Content-Length when the server sends one (CDN files always do) and
 * it is honest: a body that turns out longer (a compressed transfer counts
 * the compressed size) reports no total rather than past 100%. Falls back to
 * arrayBuffer() where the body can't be streamed.
 */
export async function readBodyWithProgress(
  res: Response,
  onProgress: (loaded: number, total: number | null) => void,
): Promise<Uint8Array> {
  const header = Number(res.headers.get('Content-Length'));
  let total: number | null = Number.isFinite(header) && header > 0 ? header : null;
  const reader = res.body?.getReader?.();
  if (!reader) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    onProgress(bytes.byteLength, bytes.byteLength);
    return bytes;
  }
  onProgress(0, total);
  // With a known size the chunks go straight into one buffer (no second
  // whole-file copy at the end); past it, or without one, they're collected.
  let buffer: Uint8Array | null = total !== null ? new Uint8Array(total) : null;
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value || value.byteLength === 0) continue;
    if (buffer && loaded + value.byteLength <= buffer.byteLength) {
      buffer.set(value, loaded);
    } else {
      if (buffer) {
        // Longer than it said: keep what's in the buffer as the first chunk
        // and stop claiming a total.
        chunks.push(buffer.subarray(0, loaded));
        buffer = null;
        total = null;
      }
      chunks.push(value);
    }
    loaded += value.byteLength;
    onProgress(loaded, total);
  }
  if (buffer) return loaded === buffer.byteLength ? buffer : buffer.subarray(0, loaded);
  const out = new Uint8Array(loaded);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}
