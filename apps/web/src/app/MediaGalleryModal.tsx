/**
 * MediaGalleryModal — the "all shared media & documents" view for a DM /
 * channel, mirroring the iOS MediaGalleryView. Photos and Files tabs over
 * GET /channels/:id/attachments (newest-first, paginated by attachment id).
 * Buckets client-side so encrypted (.zke) attachments classify by their inner
 * filename; encrypted photos decrypt in-browser (same path as Attachments.tsx)
 * and open in the shared ImageLightbox. Plain files download via the CDN URL.
 *
 * Attachments whose full-size original has been aged out by server-side
 * media retention (`blobExpiredAt`) keep their grid cell — rendered from the
 * preserved thumbnail — but stop being clickable, since the lightbox and the
 * file rows both open `url`, which no longer resolves.
 *
 * The list is a snapshot of the server's, so it follows the chat itself: an
 * item whose message is deleted (MESSAGE_DELETE / _BULK, the disappearing-
 * messages sweep included) or reaches its disappearing deadline (the same
 * deadline map and server clock AppState hides the chat row with) leaves
 * the grid, and a lightbox showing it closes (lib/useGoneMessages, shared
 * with the search and saved views). Dropped from `items` rather than
 * filtered per render, so it stays gone after AppState forgets a deadline
 * long past.
 */

import { useCallback, useEffect, useState } from 'react';
import type { Attachment, Channel } from '@zekktris/client';
import { useAuth } from '../auth/AuthContext';
import { useGoneMessages, withoutGone } from '../lib/useGoneMessages';
import { decryptedMediaURL, getKeyVersion, subscribeToKeyChanges } from '../lib/e2ee';
import {
  EXPIRED_TITLE,
  ExpiredBadge,
  isBlobExpired,
} from '../lib/mediaRetention';
import { ImageLightbox } from './ImageLightbox';
import { Portal } from '../lib/Portal';
import { Clock, Lock, Paperclip, X } from '../lib/icons';

const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'heif', 'bmp', 'tiff'];

/** A gallery item: an attachment and the message it belongs to. */
type GalleryItem = Attachment & { messageId: string };

/** What the lightbox shows, and whose message it is. */
type LightboxItem = { src: string; filename?: string; messageId: string };

function realName(a: Attachment): string {
  return a.filename.endsWith('.zke') ? a.filename.slice(0, -4) : a.filename;
}
function isImageAttachment(a: Attachment): boolean {
  if (a.contentType.startsWith('image/')) return true;
  const ext = realName(a).split('.').pop()?.toLowerCase() ?? '';
  return IMAGE_EXT.includes(ext);
}

export function MediaGalleryModal({ channel, onClose }: { channel: Channel; onClose: () => void }) {
  const { rest } = useAuth();
  const [items, setItems] = useState<GalleryItem[]>([]);
  const [tab, setTab] = useState<'media' | 'files'>('media');
  const [loading, setLoading] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [lightbox, setLightbox] = useState<LightboxItem | null>(null);

  // Messages deleted or past their disappearing deadline (lib/
  // useGoneMessages). Their items leave the grid and a lightbox showing one
  // closes; an encrypted photo still decrypting when its message went must
  // not open the lightbox afterwards.
  const gone = useGoneMessages(channel.id, (g) => {
    setItems((prev) => withoutGone(prev, g, (i) => i.messageId));
    setLightbox((l) => (l && g.has(l.messageId) ? null : l));
  });
  const openLightbox = useCallback(
    (x: LightboxItem) => {
      if (!gone.has(x.messageId)) setLightbox(x);
    },
    [gone],
  );

  const loadMore = useCallback(async () => {
    setLoading(true);
    try {
      const last = items.length ? items[items.length - 1].id : undefined;
      const r = await rest.channelAttachments(channel.id, last);
      const seen = new Set(items.map((i) => i.id));
      setItems((prev) => [
        ...prev,
        ...r.attachments.filter((a) => !seen.has(a.id) && !gone.has(a.messageId)),
      ]);
      setHasMore(r.attachments.length >= 60);
    } catch {
      setHasMore(false);
    } finally {
      setLoading(false);
    }
  }, [rest, channel.id, items, gone]);

  // Initial page.
  useEffect(() => {
    void loadMore();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Esc closes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const media = items.filter((a) => isImageAttachment(a) && !a.isVoiceMessage);
  const files = items.filter((a) => !isImageAttachment(a) && !a.isVoiceMessage);
  const shown = tab === 'media' ? media : files;

  return (
    <Portal>
    <div className="fixed inset-0 z-[110] flex flex-col bg-bg-1/95 backdrop-blur-sm pt-[var(--top-edge)]" role="dialog" aria-modal="true">
      <header className="flex items-center gap-2 border-b border-line px-4 py-3">
        <h2 className="text-base font-semibold text-ink-1">Shared media</h2>
        <div className="ml-2 flex gap-1">
          {(['media', 'files'] as const).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setTab(t)}
              className={`rounded px-3 py-1 text-sm font-medium ${
                tab === t ? 'bg-accent/20 text-accent' : 'text-ink-3 hover:text-ink-1'
              }`}
            >
              {t === 'media' ? 'Photos' : 'Files'}
            </button>
          ))}
        </div>
        <button onClick={onClose} className="ml-auto rounded p-1 text-ink-3 hover:text-ink-1" aria-label="Close">
          <X size={20} />
        </button>
      </header>

      <div className="flex-1 overflow-y-auto p-3">
        {tab === 'media' ? (
          <div className="grid grid-cols-3 gap-1 sm:grid-cols-4 md:grid-cols-6">
            {media.map((a) => (
              <GalleryPhoto key={a.id} a={a} channelId={channel.id} onOpen={openLightbox} />
            ))}
          </div>
        ) : (
          <div className="mx-auto flex max-w-2xl flex-col gap-1">
            {files.map((a) => (
              <GalleryFile key={a.id} a={a} />
            ))}
          </div>
        )}

        {shown.length === 0 && !loading && (
          <div className="py-16 text-center text-sm text-ink-3">
            {tab === 'media' ? 'No photos shared yet.' : 'No files shared yet.'}
          </div>
        )}
        {loading && <div className="py-6 text-center text-sm text-ink-3">Loading…</div>}
        {hasMore && !loading && items.length > 0 && (
          <button
            type="button"
            onClick={() => void loadMore()}
            className="mx-auto mt-4 block rounded-md bg-bg-3 px-4 py-2 text-sm text-ink-2 hover:text-ink-1"
          >
            Load more
          </button>
        )}
      </div>

      {lightbox && (
        // Above the gallery's own z-[110] — the lightbox portals to <body>,
        // so without a higher z it would open *behind* this modal.
        <ImageLightbox
          src={lightbox.src}
          filename={lightbox.filename}
          onClose={() => setLightbox(null)}
          overlayZClassName="z-[120]"
        />
      )}
    </div>
    </Portal>
  );
}

function GalleryPhoto({
  a,
  channelId,
  onOpen,
}: {
  a: GalleryItem;
  channelId: string;
  onOpen: (x: LightboxItem) => void;
}) {
  const encrypted = a.filename.endsWith('.zke');
  // Server-side retention aged out the full-size original: `a.url` is still
  // populated but dead, so the grid cell may only use the kept thumbnail and
  // the tile must not open the lightbox.
  const expired = isBlobExpired(a);
  // Grid cell uses the small thumbnail when present; the lightbox opens full.
  const inlineSrc = a.thumbnailUrl ?? (expired ? null : a.url);
  const [src, setSrc] = useState<string | null>(encrypted || !inlineSrc ? null : inlineSrc);
  const [keyVersion, setKeyVersion] = useState(getKeyVersion());

  useEffect(() => subscribeToKeyChanges(() => setKeyVersion(getKeyVersion())), []);

  useEffect(() => {
    if (!encrypted || !inlineSrc) return;
    let cancelled = false;
    (async () => {
      try {
        // Cached + owned by the shared decrypted-media cache — do not revoke.
        const url = await decryptedMediaURL(inlineSrc, channelId);
        if (cancelled || !url) return;
        setSrc(url);
      } catch {
        /* leave locked */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [inlineSrc, channelId, encrypted, keyVersion]);

  // Open the FULL image in the lightbox (the grid shows only the thumbnail).
  const openFull = async () => {
    if (!encrypted) {
      onOpen({ src: a.url, filename: realName(a), messageId: a.messageId });
      return;
    }
    const full = await decryptedMediaURL(a.url, channelId);
    if (full ?? src) onOpen({ src: (full ?? src)!, filename: realName(a), messageId: a.messageId });
  };

  const inner = src ? (
    <img src={src} alt={realName(a)} loading="lazy" className="h-full w-full object-cover" />
  ) : (
    <span className="flex h-full w-full items-center justify-center text-ink-4">
      {expired ? <Clock size={16} /> : <Lock size={16} />}
    </span>
  );

  if (expired) {
    // Not a button: there is no full-size image left to open.
    return (
      <div
        className="relative aspect-square overflow-hidden rounded bg-bg-3"
        title={EXPIRED_TITLE}
        role="img"
        aria-label={`${realName(a)} — original no longer stored`}
      >
        {inner}
        <ExpiredBadge />
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => void openFull()}
      className="aspect-square overflow-hidden rounded bg-bg-3"
      title={realName(a)}
    >
      {inner}
    </button>
  );
}

function GalleryFile({ a }: { a: Attachment }) {
  const encrypted = a.filename.endsWith('.zke');
  const name = realName(a);
  if (isBlobExpired(a)) {
    // No download link — the url is dead. Row stays so the file is still
    // listed with its real name.
    return (
      <div
        className="flex items-center gap-3 rounded-md bg-bg-2 px-3 py-2 text-sm"
        title={EXPIRED_TITLE}
      >
        <Clock size={16} className="text-ink-3" />
        <span className="flex-1 truncate text-ink-2">{name}</span>
        <span className="shrink-0 text-xs text-ink-3">Original no longer stored</span>
      </div>
    );
  }
  if (encrypted) {
    return (
      <div className="flex items-center gap-3 rounded-md bg-bg-2 px-3 py-2 text-sm">
        <Lock size={16} className="text-accent" />
        <span className="flex-1 truncate text-ink-1">{name}</span>
      </div>
    );
  }
  return (
    <a
      href={a.url}
      target="_blank"
      rel="noopener noreferrer"
      download
      className="flex items-center gap-3 rounded-md border border-line bg-bg-2 px-3 py-2 text-sm hover:border-accent/60"
    >
      <Paperclip size={16} className="text-ink-2" />
      <span className="flex-1 truncate text-ink-1">{name}</span>
      <span className="text-ink-3">↓</span>
    </a>
  );
}
