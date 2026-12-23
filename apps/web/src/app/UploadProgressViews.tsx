/**
 * Upload progress views
 * ---------------------
 * What a message still on its way up draws, the web twin of iOS
 * TransferViews.swift:
 *
 *   - PendingUploadAttachments: the message's own files from this device —
 *     each photo under a ring with its percentage and a ×, each video or
 *     document as a card with a bar, a voice note playable as it is — laid
 *     out like the sent message will be, so the real one lands without a
 *     jump.
 *   - UploadStatusLine: the line under the bubble, "Encrypting 2/3…",
 *     "Uploading 42% · 12.3 of 29.1 MB", "Processing…".
 *
 * Each subscribes to its own send's progress (state/uploadProgress), so a
 * tick redraws a ring and a label — never the message row around it, which
 * stays memoized. Numbers and words come from lib/transferProgress.
 *
 * The × (cancelUpload) is offered until Processing: past that the server
 * already has the whole body and may post the message whatever we do.
 */

import type { Attachment } from '@zekktris/client';
import { Paperclip, Video, X } from '../lib/icons';
import { fileUploadLabel, percentOf, uploadStatusLabel } from '../lib/transferProgress';
import { cancelUpload, useUploadProgress, type UploadProgress } from '../state/uploadProgress';
import { VoiceMessagePlayer } from './VoiceMessagePlayer';

/**
 * A progress ring. `fraction` 0…1 draws the determinate arc from 12
 * o'clock; null spins an indeterminate one (Preparing, Encrypting,
 * Processing — no byte count to show). Colour is `currentColor`, so the
 * caller's text class tints it; the track is the same colour, faded.
 */
export function TransferRing({
  fraction,
  size = 40,
  strokeWidth = 3,
  className = 'text-white',
}: {
  fraction: number | null;
  size?: number;
  strokeWidth?: number;
  className?: string;
}) {
  const r = (size - strokeWidth) / 2;
  const c = 2 * Math.PI * r;
  const mid = size / 2;
  if (fraction === null) {
    return (
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className={`animate-spin shrink-0 ${className}`} aria-hidden>
        <circle cx={mid} cy={mid} r={r} fill="none" stroke="currentColor" strokeOpacity={0.28} strokeWidth={strokeWidth} />
        <circle
          cx={mid}
          cy={mid}
          r={r}
          fill="none"
          stroke="currentColor"
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={`${c * 0.28} ${c}`}
        />
      </svg>
    );
  }
  // A sliver even at 0%, so a ring that's started reads as started.
  const f = Math.max(0.02, Math.min(1, fraction));
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className={`-rotate-90 shrink-0 ${className}`} aria-hidden>
      <circle cx={mid} cy={mid} r={r} fill="none" stroke="currentColor" strokeOpacity={0.28} strokeWidth={strokeWidth} />
      <circle
        cx={mid}
        cy={mid}
        r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - f)}
        className="transition-[stroke-dashoffset] duration-150 ease-linear"
      />
    </svg>
  );
}

/** A thin determinate bar for the file / video cards. */
export function TransferBar({ fraction, className = 'bg-accent' }: { fraction: number; className?: string }) {
  const f = Math.max(0, Math.min(1, fraction));
  return (
    <span className="mt-1 block h-[3px] w-full overflow-hidden rounded-full bg-ink-3/30" aria-hidden>
      <span
        className={`block h-full rounded-full transition-[width] duration-150 ease-linear ${className}`}
        style={{ width: `${Math.max(2, f * 100)}%` }}
      />
    </span>
  );
}

/** The × that cancels a send: a 32px target around a small disc. */
function UploadCancelButton({ localId, onMedia }: { localId: string; onMedia: boolean }) {
  return (
    <button
      type="button"
      onClick={(e) => {
        // Not the row's tap-to-show-actions.
        e.stopPropagation();
        cancelUpload(localId);
      }}
      className="w-8 h-8 flex items-center justify-center shrink-0 group/cancel"
      title="Cancel upload"
      aria-label="Cancel upload"
    >
      <span
        className={`w-5 h-5 rounded-full flex items-center justify-center transition-colors ${
          onMedia
            ? 'bg-black/55 text-white group-hover/cancel:bg-black/75'
            : 'bg-bg-3 text-ink-2 group-hover/cancel:text-ink-1'
        }`}
      >
        <X size={12} />
      </span>
    </button>
  );
}

/** A file's own line: its share of the upload while uploading, else the
    send's phase (fileUploadLabel). */
function fileLine(p: UploadProgress, index: number, bytes: number): string {
  return fileUploadLabel(p, p.perFile[index] ?? 0, bytes);
}

/**
 * The attachments of a message still uploading. Without a progress entry —
 * a send that failed (its Retry shows below) or one that just ended — it
 * returns null and the caller draws the attachments as usual.
 */
export function PendingUploadAttachments({
  localId,
  attachments,
}: {
  localId: string;
  attachments: Attachment[];
}) {
  const p = useUploadProgress(localId);
  if (!p) return null;
  // Uploading with a byte count to show. Until the browser reports the
  // body's size the rings spin rather than sit at 0%.
  const uploading = p.phase === 'uploading' && p.total !== null;
  const items = attachments.map((a, index) => ({ a, index }));
  const photos = items.filter(({ a }) => a.contentType.startsWith('image/') && !a.isVoiceMessage);
  const voices = items.filter(({ a }) => a.isVoiceMessage);
  const others = items.filter(({ a }) => !a.contentType.startsWith('image/') && !a.isVoiceMessage);

  return (
    <div className="mt-1 space-y-1">
      {photos.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {photos.map(({ a, index }) => {
            const fraction = p.perFile[index] ?? 0;
            const line = fileLine(p, index, a.size);
            return (
              <span
                key={a.id}
                className="relative self-start max-w-[min(100%,24rem)] overflow-hidden rounded-md border border-line"
                title={line}
              >
                {/* The picked file itself (a blob: url): the same box the
                    sent image will take (lib/pictureBox). */}
                <img
                  src={a.url}
                  alt=""
                  decoding="async"
                  className="block max-w-full max-h-80 object-contain"
                />
                {/* The progressbar is the overlay alone: its children are
                    presentational, so the × stays a sibling. */}
                <span
                  className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-black/35"
                  role="progressbar"
                  aria-label={a.filename}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={uploading ? Math.floor(fraction * 100) : undefined}
                  aria-valuetext={line}
                >
                  <TransferRing fraction={uploading ? fraction : null} />
                  {uploading && (
                    <span className="text-[11px] font-semibold text-white tabular-nums">
                      {Math.floor(fraction * 100)}%
                    </span>
                  )}
                </span>
                {p.canCancel && (
                  <span className="absolute top-0 right-0">
                    <UploadCancelButton localId={localId} onMedia />
                  </span>
                )}
              </span>
            );
          })}
        </div>
      )}
      {voices.length > 0 && (
        <div className="flex flex-col gap-1">
          {voices.map(({ a }) => (
            // Plays the local recording at once; the line under the
            // bubble says how the upload is going.
            <VoiceMessagePlayer key={a.id} attachment={a} />
          ))}
        </div>
      )}
      {others.length > 0 && (
        <div className="flex flex-col gap-1">
          {others.map(({ a, index }) => {
            const isVideo = a.contentType.startsWith('video/');
            const fraction = p.perFile[index] ?? 0;
            const line = fileLine(p, index, a.size);
            return (
              <div
                key={a.id}
                className="flex items-center gap-3 max-w-md bg-bg-2 border border-line rounded-md pl-3 pr-1 py-2"
              >
                <span className="w-8 h-8 flex items-center justify-center bg-bg-3 rounded text-ink-2 shrink-0" aria-hidden>
                  {isVideo ? <Video size={16} /> : <Paperclip size={16} />}
                </span>
                <span
                  className="flex-1 min-w-0"
                  role="progressbar"
                  aria-label={a.filename}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={uploading ? Math.floor(fraction * 100) : undefined}
                  aria-valuetext={line}
                >
                  <span className="block truncate text-sm text-ink-1">{a.filename}</span>
                  <span className="block truncate text-xs text-ink-3 tabular-nums">{line}</span>
                  {uploading ? (
                    <TransferBar fraction={fraction} />
                  ) : p.phase === 'processing' ? (
                    <TransferBar fraction={1} />
                  ) : null}
                </span>
                {p.canCancel ? <UploadCancelButton localId={localId} onMedia={false} /> : <span className="w-2 shrink-0" />}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * The footer under a message whose attachments are uploading: the send's
 * phase and bytes (iOS UploadStatusLine). Renders nothing without a
 * progress entry (a text send, or a send that has ended).
 */
export function UploadStatusLine({ localId }: { localId: string }) {
  const p = useUploadProgress(localId);
  if (!p) return null;
  const label = uploadStatusLabel(p);
  const pct = p.phase === 'uploading' ? percentOf(p.loaded, p.total) : null;
  return (
    <div
      className="mt-1 flex items-center gap-1.5 text-[11px] text-ink-3 tabular-nums"
      role="progressbar"
      aria-label="Sending"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct ?? undefined}
      aria-valuetext={label}
    >
      <TransferRing fraction={pct === null ? null : pct / 100} size={12} strokeWidth={1.75} className="text-ink-3" />
      <span className="truncate">{label}</span>
    </div>
  );
}
