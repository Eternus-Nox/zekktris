/**
 * Transfer progress — the pure parts
 * ----------------------------------
 * Numbers and words for attachment uploads and E2EE downloads, with no React
 * and no DOM so the vitest suite can hold them (test/transferProgress.test.ts).
 * The live state lives in state/uploadProgress.ts (uploads) and
 * lib/mediaDownloadProgress.ts (downloads); the UI in app/Attachments.tsx.
 *
 * The phases and wording follow iOS (TransferProgress.swift TransferText):
 * Preparing… → Encrypting 2/3… → Uploading 42% · 12.3 of 29.1 MB →
 * Processing… for a send; Downloading 42% · 14.7 of 35.0 MB → Decrypting…
 * for an encrypted download.
 */

/** Bytes in one MB as the app counts them (iOS's 100 MB caps are MiB too). */
export const MB = 1024 * 1024;

/**
 * Each part's share of one multipart upload, 0..1, from the request's byte
 * count. `partSizes` are the parts in body order (payload_json, files[0..n],
 * thumbs…); `sent` / `total` are what XMLHttpRequest reports for the whole
 * body, which also counts the multipart headers and boundaries. Those aren't
 * known part by part, so `sent` is scaled down by the overhead's share
 * before it is walked through the parts' offsets: an estimate (iOS knows the
 * exact ranges), plenty for a ring. A part of size 0 counts as done once the
 * upload has reached it. All zeros until the total is known.
 */
export function partFractions(
  partSizes: readonly number[],
  sent: number,
  total: number | null,
): number[] {
  if (!total || total <= 0 || !Number.isFinite(sent)) return partSizes.map(() => 0);
  if (sent >= total) return partSizes.map(() => 1);
  const content = partSizes.reduce((sum, n) => sum + Math.max(0, n), 0);
  const scaled = Math.max(0, sent) * (Math.min(content, total) / total);
  let offset = 0;
  return partSizes.map((raw) => {
    const size = Math.max(0, raw);
    const start = offset;
    offset += size;
    if (size === 0) return scaled >= start && scaled > 0 ? 1 : 0;
    return Math.min(1, Math.max(0, (scaled - start) / size));
  });
}

/** Whole percent, 0..100, rounded down so 100 means really done. null
    while the total isn't known. */
export function percentOf(loaded: number, total: number | null): number | null {
  if (!total || total <= 0) return null;
  return Math.max(0, Math.min(100, Math.floor((loaded / total) * 100)));
}

type ByteUnit = { divisor: number; label: string; decimals: number };

/** The unit a byte count reads in: B / KB with no decimals, MB / GB with
    one (iOS TransferText's style). */
function unitFor(n: number): ByteUnit {
  if (n >= 1024 * MB) return { divisor: 1024 * MB, label: 'GB', decimals: 1 };
  if (n >= MB) return { divisor: MB, label: 'MB', decimals: 1 };
  if (n >= 1024) return { divisor: 1024, label: 'KB', decimals: 0 };
  return { divisor: 1, label: 'B', decimals: 0 };
}

function inUnit(n: number, u: ByteUnit): string {
  return (Math.max(0, n) / u.divisor).toFixed(u.decimals);
}

/** "29.1 MB" (iOS TransferText.bytes). */
export function bytesText(n: number): string {
  const u = unitFor(n);
  return `${inUnit(n, u)} ${u.label}`;
}

/** "12.3 of 29.1 MB": both numbers in the TOTAL's unit, so the pair reads at
    a glance (not "980 KB of 1.2 MB") — iOS TransferText.bytesPair. */
export function bytesPair(done: number, total: number): string {
  const u = unitFor(total);
  return `${inUnit(Math.min(done, total), u)} of ${inUnit(total, u)} ${u.label}`;
}

export type UploadPhase = 'preparing' | 'encrypting' | 'uploading' | 'processing';

/** What the status line needs from an upload (state/uploadProgress's
    UploadProgress has more). */
export interface UploadStatus {
  phase: UploadPhase;
  encrypting: { index: number; count: number } | null;
  loaded: number;
  total: number | null;
}

/**
 * The line under a sending bubble, as iOS words it (TransferText.uploadStatus):
 * "Preparing…", "Encrypting 2/3…", "Uploading 42% · 12.3 of 29.1 MB"
 * ("Uploading…" until the browser reports a size), and "Processing…" once
 * the whole body is up and the server is storing it.
 */
export function uploadStatusLabel(p: UploadStatus): string {
  switch (p.phase) {
    case 'preparing':
      return 'Preparing…';
    case 'encrypting':
      return p.encrypting && p.encrypting.count > 1
        ? `Encrypting ${p.encrypting.index}/${p.encrypting.count}…`
        : 'Encrypting…';
    case 'uploading': {
      const pct = percentOf(p.loaded, p.total);
      return pct === null || !p.total ? 'Uploading…' : `Uploading ${pct}% · ${bytesPair(p.loaded, p.total)}`;
    }
    case 'processing':
      return 'Processing…';
  }
}

/** A placeholder card's line for ONE attachment of a send: its own share of
    the upload, "Uploading 42% · 4.2 of 9.9 MB". Other phases read as the
    status line does. */
export function fileUploadLabel(p: UploadStatus, fraction: number, fileBytes: number): string {
  if (p.phase !== 'uploading') return uploadStatusLabel(p);
  if (!p.total || fileBytes <= 0) return 'Uploading…';
  const f = Math.max(0, Math.min(1, fraction));
  return `Uploading ${Math.floor(f * 100)}% · ${bytesPair(f * fileBytes, fileBytes)}`;
}

/** An encrypted download: fetching the ciphertext, then decrypting it. */
export interface DownloadStatus {
  phase: 'downloading' | 'decrypting';
  loaded: number;
  total: number | null;
}

/** "Downloading 42% · 14.7 of 35.0 MB" — just the bytes so far while the
    size is unknown — then "Decrypting…" (iOS TransferText.downloadStatus). */
export function downloadStatusLabel(p: DownloadStatus): string {
  if (p.phase === 'decrypting') return 'Decrypting…';
  const pct = percentOf(p.loaded, p.total);
  if (pct === null || !p.total) return p.loaded > 0 ? `Downloading · ${bytesText(p.loaded)}` : 'Downloading…';
  return `Downloading ${pct}% · ${bytesPair(p.loaded, p.total)}`;
}

// ── Size limits when adding files ──────────────────────────────────────────

/** null = no client-side cap (the server's own limits answer). */
export interface UploadLimits {
  perFileBytes: number | null;
  perMessageBytes: number | null;
}

/** The instance the apps connect to by default. */
const DEFAULT_HOST = 'zekktris.com';

/**
 * The caps to check files against as they're added, mirroring iOS
 * (PickedFileReader.maxBytes / maxTotalBytes: 100 MB a file, 100 MB a
 * message). They're the default host's: zekktris.com is reached through a
 * Cloudflare Tunnel that turns away any request body over 100 MB with its
 * own 413 before the server sees it, so a bigger send would run its bar to
 * the end and then fail. A self-hosted server sets its own limits
 * (MAX_UPLOAD_SIZE_MB, its proxy) and says so itself, so it isn't capped
 * here.
 */
export function uploadLimitsForHost(hostname: string): UploadLimits {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (host === DEFAULT_HOST || host.endsWith(`.${DEFAULT_HOST}`)) {
    return { perFileBytes: 100 * MB, perMessageBytes: 100 * MB };
  }
  return { perFileBytes: null, perMessageBytes: null };
}

/**
 * Which of `incoming` the composer takes, given what it holds already
 * (`existing`), the caps and the file count limit — and the notes to show
 * for the rest, worded as iOS words them. Files are taken in order while
 * they fit; one that doesn't is turned away on its own, so a smaller file
 * after it can still fit.
 */
export function screenNewAttachments(
  existing: ReadonlyArray<{ size: number }>,
  incoming: ReadonlyArray<File>,
  limits: UploadLimits,
  maxFiles: number,
): { accepted: File[]; notes: string[] } {
  const accepted: File[] = [];
  const tooBig: string[] = [];
  const overTotal: string[] = [];
  let leftOut = 0;
  let room = Math.max(0, maxFiles - existing.length);
  let total = existing.reduce((sum, f) => sum + f.size, 0);
  for (const f of incoming) {
    if (limits.perFileBytes !== null && f.size > limits.perFileBytes) {
      tooBig.push(f.name);
    } else if (room === 0) {
      leftOut += 1;
    } else if (limits.perMessageBytes !== null && total + f.size > limits.perMessageBytes) {
      overTotal.push(f.name);
    } else {
      accepted.push(f);
      room -= 1;
      total += f.size;
    }
  }
  const cap = (bytes: number | null) => `${Math.round((bytes ?? 0) / MB)} MB`;
  const notes: string[] = [];
  if (tooBig.length === 1) {
    notes.push(`${tooBig[0]} is over ${cap(limits.perFileBytes)}, so it wasn't added.`);
  } else if (tooBig.length > 1) {
    notes.push(`${tooBig.length} files are over ${cap(limits.perFileBytes)}, so they weren't added.`);
  }
  if (overTotal.length === 1) {
    notes.push(`${overTotal[0]} wasn't added: a message's attachments can total at most ${cap(limits.perMessageBytes)}.`);
  } else if (overTotal.length > 1) {
    notes.push(
      `${overTotal.length} files weren't added: a message's attachments can total at most ${cap(limits.perMessageBytes)}.`,
    );
  }
  if (leftOut > 0) {
    const which = leftOut === 1 ? '1 file was' : `${leftOut} files were`;
    notes.push(`A message holds at most ${maxFiles} attachments, so ${which} left out.`);
  }
  return { accepted, notes };
}

// ── Desktop downloads ──────────────────────────────────────────────────────

/** A download the desktop shell is saving (its preload's onDownloadProgress;
    desktop/src/downloads.ts DownloadProgressEvent). */
export interface DesktopDownloadEvent {
  id: string;
  filename: string;
  received: number;
  /** 0 when the server sent no size. */
  total: number;
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted';
}

/**
 * The toast for a desktop download's latest event, replaced in place under
 * one key per download (state/Toasts `key`): "report.pdf — Downloading 42% ·
 * 3.1 of 7.4 MB" for as long as it runs (no expiry), then a short
 * "Downloaded report.pdf", a note when it was cancelled, an error when it
 * failed.
 */
export function desktopDownloadToast(e: DesktopDownloadEvent): {
  message: string;
  kind: 'info' | 'success' | 'error';
  /** 0 = stays until replaced; undefined = the kind's default. */
  ttlMs: number | undefined;
} {
  switch (e.state) {
    case 'progressing':
      return {
        message: `${e.filename} — ${downloadStatusLabel({
          phase: 'downloading',
          loaded: e.received,
          total: e.total > 0 ? e.total : null,
        })}`,
        kind: 'info',
        ttlMs: 0,
      };
    case 'completed':
      return { message: `Downloaded ${e.filename}`, kind: 'success', ttlMs: 4000 };
    case 'cancelled':
      return { message: `Download cancelled: ${e.filename}`, kind: 'info', ttlMs: 3000 };
    case 'interrupted':
      return { message: `Download failed: ${e.filename}`, kind: 'error', ttlMs: undefined };
  }
}
