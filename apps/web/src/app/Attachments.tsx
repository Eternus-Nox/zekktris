/**
 * Attachments
 * -----------
 * Renders the `attachments` array of a message. Images get displayed inline
 * with a max bound; clicking an image opens it in a full-screen lightbox
 * with a download link to the original. Non-image files become a small
 * card with name + size + a download link.
 *
 * For v1 we don't show video/audio inline — they'd require us to handle
 * playback controls correctly across formats, which is its own pass.
 * Other types just get the file-card treatment.
 *
 * Media retention: when the server has aged out an attachment's full-size
 * original (`blobExpiredAt` set), `url` is still populated but no longer
 * resolves. Every branch below therefore gates on `isBlobExpired` BEFORE
 * touching `url`: the kept thumbnail renders with a small badge, the tile
 * stops being a button, and the attachment is dropped from the lightbox
 * set entirely so no click can reach a dead path. See lib/mediaRetention.
 *
 * Our own message still uploading (`uploadId`, while it has progress)
 * draws its files with their progress instead — rings, bars, the ×
 * (UploadProgressViews.PendingUploadAttachments).
 */

import { useEffect, useRef, useState } from 'react';
import type { Attachment } from '@zekktris/client';
import { Download, Lock, Paperclip } from '../lib/icons';
import { decryptedMediaURL, getKeyVersion, hasLocalKey, subscribeToKeyChanges } from '../lib/e2ee';
import { useMediaDownloadProgress } from '../lib/mediaDownloadProgress';
import { downloadStatusLabel } from '../lib/transferProgress';
import {
  EXPIRED_TITLE,
  ExpiredBadge,
  ExpiredMediaCard,
  isBlobExpired,
} from '../lib/mediaRetention';
import { ImageLightbox } from './ImageLightbox';
import { VoiceMessagePlayer } from './VoiceMessagePlayer';
import { PendingUploadAttachments, TransferBar } from './UploadProgressViews';
import { useUploadInFlight } from '../state/uploadProgress';

const IMAGE_TYPES = /^image\/(png|jpeg|jpg|gif|webp|avif|svg\+xml)$/i;
const VIDEO_TYPES = /^video\//i;
/** Inner-filename (post-.zke-strip) extensions treated as images for the
    encrypted gallery. */
const ENC_IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|heic|heif)$/i;
const VIDEO_EXT = /\.(mp4|mov|m4v|webm|ogv|qt)$/i;

/** Recover a video MIME from a (decrypted) filename so a blob URL plays in
    a <video> element — the encrypted attachment's own type is octet-stream. */
function videoMimeFromName(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase();
  if (ext === 'webm') return 'video/webm';
  if (ext === 'ogv') return 'video/ogg';
  if (ext === 'mov' || ext === 'qt') return 'video/quicktime';
  if (ext === 'm4v') return 'video/x-m4v';
  return 'video/mp4';
}

export function Attachments({
  attachments,
  channelId,
  uploadId,
}: {
  attachments: Attachment[];
  /** Needed to decrypt `.zke` E2EE attachments (channel-key lookup). */
  channelId?: string;
  /** The message is our own send still on its way (its local id): while
      it uploads, its files draw their progress (PendingUploadAttachments). */
  uploadId?: string;
}) {
  const uploading = useUploadInFlight(uploadId);
  if (attachments.length === 0) return null;
  if (uploadId && uploading) return <PendingUploadAttachments localId={uploadId} attachments={attachments} />;
  return <AttachmentList attachments={attachments} channelId={channelId} />;
}

function AttachmentList({
  attachments,
  channelId,
}: {
  attachments: Attachment[];
  channelId?: string;
}) {
  // Track WHICH image opened the lightbox so prev/next can start from
  // there. null = closed.
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);

  // Voice messages get their own custom player FIRST, regardless of
  // encryption: an encrypted voice note (.zke) must route to the player
  // (which decrypts) rather than the generic encrypted-file card.
  const voices = attachments.filter((a) => a.isVoiceMessage);
  const nonVoice = attachments.filter((a) => !a.isVoiceMessage);

  // E2EE attachments (.zke suffix; iOS + web encrypt as iv||ct||tag with
  // the shared channel key) render through a decrypting card. Encrypted
  // IMAGES are grouped into a decrypting gallery (grid + swipeable lightbox),
  // mirroring plain images; encrypted videos/files stay as individual cards.
  const encrypted = nonVoice.filter((a) => a.filename.endsWith('.zke'));
  const encImages = encrypted.filter((a) => ENC_IMAGE_EXT.test(a.filename.replace(/\.zke$/, '')));
  const encOther = encrypted.filter((a) => !ENC_IMAGE_EXT.test(a.filename.replace(/\.zke$/, '')));
  const plain = nonVoice.filter((a) => !a.filename.endsWith('.zke'));
  const images = plain.filter((a) => IMAGE_TYPES.test(a.contentType));
  const videos = plain.filter(
    (a) => !IMAGE_TYPES.test(a.contentType) && VIDEO_TYPES.test(a.contentType),
  );
  const others = plain.filter(
    (a) => !IMAGE_TYPES.test(a.contentType) && !VIDEO_TYPES.test(a.contentType),
  );
  // The lightbox opens the FULL-SIZE original, so images whose original has
  // aged out are excluded from the set (and their tiles aren't buttons).
  // Indices below are into THIS array, not `images`.
  const openable = images.filter((a) => !isBlobExpired(a));

  return (
    <div className="mt-1 space-y-1">
      {encImages.length > 0 && (
        <EncryptedImageGallery attachments={encImages} channelId={channelId} />
      )}
      {encOther.length > 0 && (
        <div className="flex flex-col gap-1">
          {encOther.map((a) => (
            <EncryptedAttachment key={a.id} attachment={a} channelId={channelId} />
          ))}
        </div>
      )}
      {voices.length > 0 && (
        <div className="flex flex-col gap-1">
          {voices.map((v) => (
            <VoiceMessagePlayer key={v.id} attachment={v} channelId={channelId} />
          ))}
        </div>
      )}
      {images.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {images.map((img) => {
            if (isBlobExpired(img)) {
              // Original gone. Render the kept thumbnail, unclickable — the
              // lightbox would only have the dead `url` to open.
              return img.thumbnailUrl ? (
                <span key={img.id} className="relative inline-block" title={EXPIRED_TITLE}>
                  <img
                    src={img.thumbnailUrl}
                    alt={img.filename}
                    width={img.width ?? undefined}
                    height={img.height ?? undefined}
                    loading="lazy"
                    decoding="async"
                    className="rounded-md max-w-sm max-h-80 border border-line object-contain"
                  />
                  <ExpiredBadge />
                </span>
              ) : (
                // No thumbnail survived either (only reachable when the
                // operator opted into reaping un-thumbnailed originals).
                <ExpiredMediaCard
                  key={img.id}
                  filename={img.filename}
                  subtitle={formatSize(img.size)}
                />
              );
            }
            return (
              <button
                key={img.id}
                type="button"
                onClick={() => setLightboxIndex(openable.indexOf(img))}
                className="block group/img"
                title={img.filename}
                aria-label={`Open ${img.filename}`}
              >
                <img
                  // Inline loads the small server thumbnail when present; the
                  // lightbox (below) opens the full image.
                  src={img.thumbnailUrl ?? img.url}
                  alt={img.filename}
                  width={img.width ?? undefined}
                  height={img.height ?? undefined}
                  loading="lazy"
                  decoding="async"
                  className="rounded-md max-w-sm max-h-80 border border-line group-hover/img:border-accent/60 transition-colors object-contain cursor-zoom-in"
                />
              </button>
            );
          })}
        </div>
      )}
      {videos.length > 0 && (
        <div className="flex flex-col gap-1">
          {videos.map((v) =>
            isBlobExpired(v) ? (
              // Never hand a dead url to <video> — it would 404 on play (or
              // immediately, on browsers that ignore preload="none").
              v.thumbnailUrl ? (
                <span key={v.id} className="relative block w-full max-w-sm" title={EXPIRED_TITLE}>
                  <img
                    src={v.thumbnailUrl}
                    alt={v.filename}
                    loading="lazy"
                    decoding="async"
                    className="rounded-md w-full aspect-video object-contain border border-line bg-black"
                  />
                  <ExpiredBadge />
                </span>
              ) : (
                <ExpiredMediaCard key={v.id} filename={v.filename} subtitle={formatSize(v.size)} />
              )
            ) : (
              <video
                key={v.id}
                src={v.url}
                controls
                // preload="none" + a reserved aspect box: scrolling past a video
                // no longer fires a metadata range-fetch, and the row height is
                // stable before/after load (no reflow that jars the virtual list).
                preload="none"
                className="rounded-md w-full max-w-sm aspect-video object-contain border border-line bg-black"
              />
            ),
          )}
        </div>
      )}
      {others.length > 0 && (
        <div className="flex flex-col gap-1">
          {others.map((f) => (
            <FileCard key={f.id} attachment={f} />
          ))}
        </div>
      )}
      {lightboxIndex !== null && (
        <ImageLightbox
          images={openable.map((img) => ({ src: img.url, filename: img.filename }))}
          initialIndex={lightboxIndex}
          onClose={() => setLightboxIndex(null)}
        />
      )}
    </div>
  );
}

/**
 * EncryptedImageGallery — decrypts a message's encrypted (.zke) images and
 * renders them grouped (same flex-wrap as plain images), opening the shared
 * ImageLightbox across the WHOLE decrypted set so you can page/swipe between
 * them. Mirrors the plain-image grouping; the decrypted bytes only ever live
 * in local blob URLs (revoked on unmount).
 */
/** Reserve an encrypted image's slot from its (plaintext) dims so the row
 *  doesn't reflow when it decrypts. undefined when dims are unknown (old
 *  messages / non-image) → falls back to the fixed placeholder + natural img. */
function encSlotStyle(
  a: Attachment,
  maxW = 384,
  maxH = 320,
): { width: number; height: number } | undefined {
  if (!a.width || !a.height) return undefined;
  const s = Math.min(maxW / a.width, maxH / a.height, 1);
  return { width: Math.round(a.width * s), height: Math.round(a.height * s) };
}

function EncryptedImageGallery({
  attachments,
  channelId,
}: {
  attachments: Attachment[];
  channelId?: string;
}) {
  const [urls, setUrls] = useState<(string | null)[]>(() => attachments.map(() => null));
  // Full-resolution decrypted URLs for the lightbox (decrypted lazily on open;
  // inline uses the small thumbnails so scrolling never downloads full blobs).
  const [fullUrls, setFullUrls] = useState<(string | null)[]>(() => attachments.map(() => null));
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [keyVersion, setKeyVersion] = useState(getKeyVersion());

  useEffect(() => subscribeToKeyChanges(() => setKeyVersion(getKeyVersion())), []);

  // Key the decrypt effect on the concrete URLs (thumb + full, stable across
  // re-renders) + expiry + the channel key version, not the array identity.
  const urlKey = attachments
    .map((a) => `${a.thumbnailUrl ?? ''}|${a.url}|${a.blobExpiredAt ?? ''}`)
    .join('||');
  useEffect(() => {
    if (!channelId) {
      setUrls(attachments.map(() => null));
      return;
    }
    let cancelled = false;
    void (async () => {
      // Object URLs are owned + cached by the shared decrypted-media cache
      // (keyed by channel+url, invalidated on key change) — do NOT revoke
      // them here, or a sibling/gallery view reusing the same cached URL
      // would break. Inline loads the THUMBNAIL when present (tiny download +
      // decrypt); falls back to the full image for old messages — but NOT
      // when the original has aged out, since that fetch would 404.
      const out = await Promise.all(
        attachments.map((a) => {
          const src = a.thumbnailUrl ?? (isBlobExpired(a) ? null : a.url);
          return src ? decryptedMediaURL(src, channelId) : Promise.resolve(null);
        }),
      );
      if (cancelled) return;
      setUrls(out);
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlKey, channelId, keyVersion]);

  // Decrypt FULL images only once the lightbox is opened — keeps inline scroll
  // cheap (thumbnails) while the full-screen view shows full resolution.
  useEffect(() => {
    if (lightboxIndex === null || !channelId) return;
    let cancelled = false;
    void (async () => {
      const out = await Promise.all(
        // Expired originals are skipped — they're not in the lightbox set
        // either, so there is nothing to decrypt and the fetch would 404.
        attachments.map((a) =>
          isBlobExpired(a) ? Promise.resolve(null) : decryptedMediaURL(a.url, channelId),
        ),
      );
      if (!cancelled) setFullUrls(out);
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lightboxIndex, urlKey, channelId, keyVersion]);

  // The lightbox set is the successfully-decrypted images (with real names)
  // whose full-size original still exists — it opens `a.url`, so an expired
  // attachment must never make it in.
  const ready = attachments
    .map((a, i) => ({ a, url: isBlobExpired(a) ? null : urls[i] }))
    .filter((x): x is { a: Attachment; url: string } => !!x.url);

  return (
    <>
      <div className="flex flex-wrap gap-2">
        {attachments.map((a, i) => {
          const url = urls[i];
          const realName = a.filename.replace(/\.zke$/, '');
          // Reserve the exact slot up front (when dims are known) so decrypt
          // doesn't shove the rest of the conversation. The placeholder takes
          // the image's own max-w-sm / max-h-80 caps along with the slot: they
          // are rem (360x300 at the 15px root) where encSlotStyle caps at
          // 384x320, so without them a portrait or square photo's row came out
          // 20px taller as the placeholder than as the picture, and changed
          // height every time the row was rebuilt (the virtual list remounts
          // rows as they scroll back in).
          const slot = encSlotStyle(a);
          if (isBlobExpired(a)) {
            // The kept thumbnail decrypts exactly as before (own row, own
            // IV, own key lookup) — it just isn't clickable any more.
            if (url) {
              return (
                <span key={a.id} className="relative inline-block" title={EXPIRED_TITLE}>
                  <img
                    src={url}
                    alt={realName}
                    loading="lazy"
                    decoding="async"
                    style={slot}
                    className="rounded-md max-w-sm max-h-80 border border-line object-contain"
                  />
                  <ExpiredBadge />
                </span>
              );
            }
            // Still decrypting the preview → hold the slot; no preview at
            // all → say so rather than spinning forever on nothing.
            return a.thumbnailUrl ? (
              <span
                key={a.id}
                className={`relative rounded-md border border-line bg-bg-2 flex items-center justify-center text-ink-3 ${slot ? 'max-w-sm max-h-80' : 'w-40 h-40'}`}
                style={slot}
                title={EXPIRED_TITLE}
              >
                <Lock size={16} />
                <ExpiredBadge />
              </span>
            ) : (
              <ExpiredMediaCard key={a.id} filename={realName} subtitle={formatSize(a.size)} />
            );
          }
          if (!url) {
            return (
              <span
                key={a.id}
                className={`rounded-md border border-line bg-bg-2 flex items-center justify-center text-ink-3 ${slot ? 'max-w-sm max-h-80' : 'w-40 h-40'}`}
                style={slot}
                title="Encrypted image"
              >
                <Lock size={16} />
              </span>
            );
          }
          const readyIdx = ready.findIndex((x) => x.a.id === a.id);
          return (
            <button
              key={a.id}
              type="button"
              onClick={() => setLightboxIndex(readyIdx)}
              className="block group/img"
              title={realName}
              aria-label={`Open ${realName}`}
            >
              <img
                src={url}
                alt={realName}
                loading="lazy"
                decoding="async"
                style={slot}
                className="rounded-md max-w-sm max-h-80 border border-line group-hover/img:border-accent/60 transition-colors object-contain cursor-zoom-in"
              />
            </button>
          );
        })}
      </div>
      {lightboxIndex !== null && lightboxIndex >= 0 && (
        <ImageLightbox
          images={ready.map((x) => {
            // Full-res for the lightbox; fall back to the inline thumb until the
            // full image finishes decrypting.
            const ai = attachments.indexOf(x.a);
            return {
              src: (ai >= 0 ? fullUrls[ai] : null) ?? x.url,
              filename: x.a.filename.replace(/\.zke$/, ''),
            };
          })}
          initialIndex={lightboxIndex}
          onClose={() => setLightboxIndex(null)}
        />
      )}
    </>
  );
}

function FileCard({ attachment }: { attachment: Attachment }) {
  if (isBlobExpired(attachment)) {
    // Downloading would 404 — drop the link entirely rather than offer it.
    return (
      <ExpiredMediaCard
        filename={attachment.filename}
        subtitle={formatSize(attachment.size)}
        className="max-w-md"
      />
    );
  }
  return (
    <a
      href={attachment.url}
      target="_blank"
      rel="noopener noreferrer"
      download
      className="inline-flex items-center gap-3 max-w-md bg-bg-2 border border-line hover:border-accent/60 rounded-md px-3 py-2 transition-colors"
    >
      <span className="w-8 h-8 flex items-center justify-center bg-bg-3 rounded text-ink-2 shrink-0" aria-hidden>
        <Paperclip size={16} />
      </span>
      <span className="flex-1 min-w-0">
        <span className="block truncate text-ink-1">{attachment.filename}</span>
        <span className="block text-xs text-ink-3">{formatSize(attachment.size)}</span>
      </span>
      <span className="text-ink-2 text-sm shrink-0">↓</span>
    </a>
  );
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}


/**
 * EncryptedAttachment — downloads the `.zke` payload, decrypts it with the
 * channel's shared key (same layout as iOS: iv(12) || ciphertext || tag),
 * and renders an inline image or video, or a download card with the real
 * filename. Without the key it shows a locked placeholder; entering the key
 * elsewhere re-renders via the key-version subscription.
 *
 * Images and videos fetch when the row mounts, with the card saying how far
 * the download has got ("Downloading 42% · 14.7 of 35.0 MB", then
 * "Decrypting…" — lib/mediaDownloadProgress). Any other file waits for a
 * tap, like iOS's AttachmentFileChip: it used to download the whole .zke the
 * moment its row scrolled into view, for a PDF nobody opened.
 */
function EncryptedAttachment({
  attachment,
  channelId,
}: {
  attachment: Attachment;
  channelId?: string;
}) {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  // Full-res decrypted URL for the lightbox (inline objectUrl is the thumbnail).
  const [fullUrl, setFullUrl] = useState<string | null>(null);
  const realName = attachment.filename.replace(/\.zke$/, '');
  const looksImage = /\.(png|jpe?g|gif|webp|avif)$/i.test(realName);
  const looksVideo = VIDEO_EXT.test(realName);
  // Server-side retention removed the full-size original. `attachment.url`
  // still reads like a valid path but no longer resolves, so every fetch
  // below has to fall back to the (kept) thumbnail or to nothing at all.
  const expired = isBlobExpired(attachment);
  // A document (neither image nor video): fetched and decrypted on a tap.
  const onDemand = !looksImage && !looksVideo && !expired;
  // 'idle': a document not asked for yet (key present).
  const [state, setState] = useState<'idle' | 'loading' | 'locked' | 'failed' | 'ready'>(
    onDemand ? 'idle' : 'loading',
  );
  const [keyVersion, setKeyVersion] = useState(getKeyVersion());
  const [lightboxOpen, setLightboxOpen] = useState(false);

  useEffect(() => subscribeToKeyChanges(() => setKeyVersion(getKeyVersion())), []);

  // What the inline view fetches. Images load the small thumbnail when
  // present; the lightbox decrypts the full image on open (see below).
  // Videos and documents use the full url. Once the original has expired
  // the thumbnail is the ONLY thing we may fetch, whatever the media type —
  // and if there isn't one, nothing.
  const inlineSrc = expired
    ? attachment.thumbnailUrl
    : looksImage && attachment.thumbnailUrl
      ? attachment.thumbnailUrl
      : attachment.url;
  // The download under way, shared with anyone else fetching the same file.
  const progress = useMediaDownloadProgress(channelId, state === 'loading' ? inlineSrc : null);

  // Whether the card is still mounted, for a tap's download that outlives it.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (onDemand) {
      // Nothing to fetch until it's asked for. A key change drops what was
      // decrypted under the old one (the cache revoked its url).
      setObjectUrl(null);
      setState(channelId && hasLocalKey(channelId) ? 'idle' : 'locked');
      return;
    }
    let cancelled = false;
    (async () => {
      if (!channelId) {
        setState('locked');
        return;
      }
      if (!inlineSrc) {
        setObjectUrl(null);
        setState('failed');
        return;
      }
      setState('loading');
      try {
        // Cached + owned by the shared decrypted-media cache — do not revoke.
        const url = await decryptedMediaURL(
          inlineSrc,
          channelId,
          // The thumbnail is an image even when the attachment is a video —
          // only tag the mime when we're actually fetching the video itself.
          !expired && looksVideo ? videoMimeFromName(realName) : undefined,
        );
        if (cancelled) return;
        if (!url) {
          setState('locked');
          return;
        }
        setObjectUrl(url);
        setState('ready');
      } catch {
        if (!cancelled) setState('failed');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [inlineSrc, channelId, expired, looksVideo, realName, onDemand, keyVersion]);

  // Decrypt the FULL image only when the lightbox opens (inline is the thumb).
  // Never runs for an expired original — that lightbox is never opened.
  useEffect(() => {
    if (!lightboxOpen || !channelId || !looksImage || !attachment.thumbnailUrl || expired) return;
    let cancelled = false;
    void (async () => {
      const url = await decryptedMediaURL(attachment.url, channelId);
      if (!cancelled && url) setFullUrl(url);
    })();
    return () => {
      cancelled = true;
    };
  }, [
    lightboxOpen,
    attachment.url,
    attachment.thumbnailUrl,
    channelId,
    expired,
    looksImage,
    keyVersion,
  ]);

  // A document's tap: download + decrypt (with progress), then save it
  // under its real name. Tapping a decrypted one saves it again.
  async function downloadDocument() {
    if (!channelId || state === 'loading' || state === 'locked') return;
    if (objectUrl) {
      saveObjectUrl(objectUrl, realName);
      return;
    }
    setState('loading');
    const url = await decryptedMediaURL(attachment.url, channelId).catch(() => null);
    if (!mountedRef.current) return;
    if (!url) {
      // No key any more (relocked meanwhile), or the fetch / the decrypt
      // failed — the card says which, and a failure can be tapped again.
      setState(hasLocalKey(channelId) ? 'failed' : 'locked');
      return;
    }
    setObjectUrl(url);
    setState('ready');
    saveObjectUrl(url, realName);
  }

  // Expired original — decide BEFORE the image/video branches below, which
  // would otherwise put a decrypted *thumbnail* into a <video> element or
  // wire a lightbox onto bytes that no longer exist.
  if (expired) {
    if (state === 'ready' && objectUrl) {
      return (
        <span className="relative inline-block" title={EXPIRED_TITLE}>
          <img
            src={objectUrl}
            alt={realName}
            loading="lazy"
            decoding="async"
            style={encSlotStyle(attachment, 320, 280)}
            className="max-w-[320px] max-h-[280px] rounded-lg border border-line object-contain"
          />
          <ExpiredBadge />
        </span>
      );
    }
    if (state === 'loading' && attachment.thumbnailUrl) {
      // Preview still decrypting — hold the slot rather than flashing the
      // "no preview" card and then replacing it.
      return (
        <span
          className="relative inline-flex items-center justify-center rounded-lg border border-line bg-bg-2 text-ink-3 w-40 h-40"
          title={EXPIRED_TITLE}
        >
          <Lock size={16} />
          <ExpiredBadge />
        </span>
      );
    }
    return <ExpiredMediaCard filename={realName} subtitle={formatSize(attachment.size)} />;
  }

  if (onDemand) {
    const downloading = state === 'loading';
    const subtitle = downloading
      ? progress
        ? downloadStatusLabel(progress)
        : 'Downloading…'
      : state === 'locked'
        ? 'Encrypted — unlock this conversation to download'
        : state === 'failed'
          ? "Couldn't download or decrypt it — tap to try again"
          : formatSize(attachment.size);
    const fraction =
      downloading && progress?.phase === 'downloading' && progress.total
        ? progress.loaded / progress.total
        : downloading && progress?.phase === 'decrypting'
          ? 1
          : null;
    return (
      <button
        type="button"
        onClick={() => void downloadDocument()}
        disabled={downloading || state === 'locked'}
        title={state === 'locked' ? undefined : `Download ${realName}`}
        aria-busy={downloading || undefined}
        className="inline-flex items-center gap-3 max-w-md w-full sm:w-auto text-left bg-bg-2 border border-line enabled:hover:border-accent/60 rounded-lg px-3 py-2 transition-colors disabled:cursor-default"
      >
        <span className="w-8 h-8 flex items-center justify-center bg-bg-3 rounded text-accent shrink-0" aria-hidden>
          <Lock size={14} />
        </span>
        <span className="flex-1 min-w-0">
          <span className="block truncate text-sm text-ink-1">{realName}</span>
          <span
            className={`block truncate text-xs tabular-nums ${state === 'failed' ? 'text-red-300' : 'text-ink-3'}`}
            role={downloading ? 'status' : undefined}
          >
            {subtitle}
          </span>
          {fraction !== null && <TransferBar fraction={fraction} />}
        </span>
        {!downloading && state !== 'locked' && (
          <span className="text-ink-2 shrink-0" aria-hidden>
            <Download size={14} />
          </span>
        )}
      </button>
    );
  }

  if (state === 'ready' && objectUrl && looksImage) {
    // No per-image E2EE lock — like iOS, the decrypted image shows no badge;
    // the conversation-level lock by the DM (DMList) is the only E2EE signal.
    // Clicking opens the same full-screen lightbox as a normal image — it just
    // takes the decrypted object URL.
    return (
      <>
        <button
          type="button"
          onClick={() => setLightboxOpen(true)}
          className="block group/img"
          title={realName}
          aria-label={`Open ${realName}`}
        >
          <img
            src={objectUrl}
            alt={realName}
            loading="lazy"
            decoding="async"
            style={encSlotStyle(attachment, 320, 280)}
            className="max-w-[320px] max-h-[280px] rounded-lg border border-line object-contain group-hover/img:border-accent/60 transition-colors cursor-zoom-in"
          />
        </button>
        {lightboxOpen && (
          <ImageLightbox
            src={fullUrl ?? objectUrl}
            filename={realName}
            onClose={() => setLightboxOpen(false)}
          />
        )}
      </>
    );
  }

  if (state === 'ready' && objectUrl && looksVideo) {
    // Decrypted video plays inline from the local object URL — the plaintext
    // bytes never round-trip through a server-hosted URL.
    return (
      <video
        src={objectUrl}
        controls
        preload="metadata"
        className="rounded-lg max-w-[320px] max-h-[280px] border border-line bg-black"
      />
    );
  }

  const loadingLine = progress ? downloadStatusLabel(progress) : 'Decrypting…';
  const loadingFraction =
    progress?.phase === 'downloading' && progress.total ? progress.loaded / progress.total : null;
  return (
    <span className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-bg-2 border border-line text-sm max-w-[320px]">
      <Lock size={14} className="text-accent shrink-0" />
      {state === 'ready' && objectUrl ? (
        <a href={objectUrl} download={realName} className="text-ink-1 hover:underline truncate">
          {realName}
        </a>
      ) : state === 'loading' ? (
        // "Downloading 42% · 14.7 of 35.0 MB", then "Decrypting…".
        <span className="min-w-0 flex-1" role="status">
          <span className="block text-ink-3 truncate tabular-nums">{loadingLine}</span>
          {loadingFraction !== null && <TransferBar fraction={loadingFraction} />}
        </span>
      ) : (
        <span className="text-ink-3 truncate">
          {state === 'locked'
            ? 'Encrypted attachment — unlock this conversation to view'
            : "Couldn't decrypt attachment"}
        </span>
      )}
    </span>
  );
}

/** Save a (decrypted) blob: url under `name` — the browser's own download. */
function saveObjectUrl(url: string, name: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
}
