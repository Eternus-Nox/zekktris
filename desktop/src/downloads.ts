/**
 * Download progress — the pure half
 * ---------------------------------
 * Electron saves the files the page downloads (an attachment's `<a
 * download>`, a decrypted E2EE file's blob: link) with its own handling,
 * which showed no progress anywhere: a 90 MB video just appeared in the
 * Downloads folder at some point. main.ts wires session `will-download` to
 * these: one taskbar / dock bar across every download in flight, and a
 * throttled progress event to the page (preload onDownloadProgress), which
 * draws a small card. Pure, so test/downloads.test.ts holds the numbers.
 */

/** One download in flight: bytes so far, and its size (0 = unknown). */
export interface DownloadEntry {
  received: number;
  total: number;
}

/** What the page hears (IPC 'zk:download-progress'). Never the save path. */
export interface DownloadProgressEvent {
  id: string;
  filename: string;
  received: number;
  /** 0 when the server sent no size. */
  total: number;
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted';
}

/**
 * The value for BrowserWindow.setProgressBar covering every download in
 * flight: the combined fraction 0..1 of those with a known size; 2 —
 * Electron's "indeterminate" (anything over 1) — when none has one; -1
 * (removes the bar) when nothing is downloading.
 */
export function aggregateProgress(entries: Iterable<DownloadEntry>): number {
  let count = 0;
  let received = 0;
  let total = 0;
  for (const e of entries) {
    count += 1;
    if (e.total > 0) {
      received += Math.max(0, Math.min(e.received, e.total));
      total += e.total;
    }
  }
  if (count === 0) return -1;
  if (total === 0) return 2;
  return Math.max(0, Math.min(1, received / total));
}

/** Least time between two progress events to the page for one download. */
export const PROGRESS_EVENT_MIN_MS = 250;

/**
 * Whether a download's progress is worth an event now: its first one, an
 * end state, or a quarter-second since the last — a fast download fires
 * Electron's `updated` many times a second, and the page needs a few.
 */
export function shouldSendProgress(
  lastSentAt: number | null,
  now: number,
  state: DownloadProgressEvent['state'],
): boolean {
  if (state !== 'progressing') return true;
  return lastSentAt === null || now - lastSentAt >= PROGRESS_EVENT_MIN_MS;
}
