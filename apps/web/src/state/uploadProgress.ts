/**
 * Upload progress
 * ---------------
 * The live state of each attachment send, keyed by its optimistic
 * placeholder's local id (also the request's nonce), plus the AbortController
 * that cancels it. AppState's send pipeline writes it; the placeholder bubble
 * reads it (useUploadProgress): the ring on each image tile, the bar card of
 * each other file, the status line under the bubble.
 *
 * Kept OUT of the AppState reducer on purpose (lib/progressStore): progress
 * ticks many times a second, and a dispatch re-runs every selector of the
 * message list. Published values change only on a phase change or a new
 * whole percent, and listeners hear at most once a frame.
 *
 * Phases, as iOS words them (lib/transferProgress uploadStatusLabel):
 *   preparing   reading image sizes (and, under E2EE, before the first file)
 *   encrypting  file i of n (E2EE: each file is encrypted whole first)
 *   uploading   the request body is going up — XMLHttpRequest's byte count
 *   processing  the body is all up; the server is storing it, making
 *               thumbnails — no byte count, until the answer lands
 * then the entry goes: sent (the real message replaces the placeholder),
 * failed (the bubble shows Retry) or cancelled (the bubble goes).
 *
 * Cancel is offered until Processing. Past that the server may already have
 * the message, and it doesn't de-duplicate by nonce — a cancel then would
 * only hide a message that sends anyway.
 */

import { useCallback, useSyncExternalStore } from 'react';
import { partFractions, percentOf, type UploadPhase } from '../lib/transferProgress';
import { createProgressStore, useProgressValue } from '../lib/progressStore';

export type { UploadPhase };

export interface UploadProgress {
  phase: UploadPhase;
  /** Encrypting: which file (1-based) of how many. */
  encrypting: { index: number; count: number } | null;
  /** Request-body bytes sent so far, and the body's size (null until the
      browser reports one). */
  loaded: number;
  total: number | null;
  /** Each attachment's share sent, 0..1, positional to the message's files. */
  perFile: readonly number[];
  /** The × is offered (not once the body is all up). */
  canCancel: boolean;
}

interface Job {
  controller: AbortController;
  fileCount: number;
  /** Multipart parts in body order and which of them are the files
      (setUploadParts); null until the request is built. */
  parts: readonly number[] | null;
  fileParts: readonly number[];
  /** The whole percent last published while uploading (-1: none yet). */
  lastPercent: number;
}

const jobs = new Map<string, Job>();
const store = createProgressStore<UploadProgress>();

function publish(localId: string, patch: Partial<UploadProgress>): void {
  const prev = store.get(localId);
  if (!prev || !jobs.has(localId)) return;
  const next: UploadProgress = { ...prev, ...patch };
  next.canCancel = next.phase !== 'processing';
  store.set(localId, next);
}

/**
 * Start tracking a send of `fileCount` attachments (Preparing). Returns the
 * signal that cancelUpload aborts: the send checks it between steps and
 * hands it to the request. Starting again under the same id (a Retry)
 * replaces the old entry and its controller.
 */
export function beginUpload(localId: string, fileCount: number): AbortSignal {
  const controller = new AbortController();
  jobs.set(localId, { controller, fileCount, parts: null, fileParts: [], lastPercent: -1 });
  store.set(localId, {
    phase: 'preparing',
    encrypting: null,
    loaded: 0,
    total: null,
    perFile: new Array<number>(fileCount).fill(0),
    canCancel: true,
  });
  return controller.signal;
}

/** Move to a phase. `encrypting` is the file being encrypted (1-based). */
export function setUploadPhase(
  localId: string,
  phase: UploadPhase,
  encrypting: { index: number; count: number } | null = null,
): void {
  const job = jobs.get(localId);
  if (!job) return;
  if (phase === 'uploading') job.lastPercent = -1;
  publish(localId, {
    phase,
    encrypting: phase === 'encrypting' ? encrypting : null,
    ...(phase === 'processing' ? { perFile: new Array<number>(job.fileCount).fill(1) } : {}),
  });
}

/**
 * The request body's layout, for each attachment's own share: `partSizes`
 * in body order (payload_json, files[0..n], thumbs…) and the indices of the
 * parts that are the attachments, in attachment order.
 */
export function setUploadParts(localId: string, partSizes: readonly number[], fileParts: readonly number[]): void {
  const job = jobs.get(localId);
  if (!job) return;
  job.parts = partSizes;
  job.fileParts = fileParts;
}

/**
 * Bytes sent so far (XMLHttpRequest upload progress). Published only when
 * the whole percent changes — a 100 MB upload is 100 updates, not 10 000 —
 * or the total first becomes known. A drop back to 0 (a 401 refresh
 * replaying the request) publishes at once.
 */
export function setUploadBytes(localId: string, loaded: number, total: number | null): void {
  const job = jobs.get(localId);
  const prev = store.get(localId);
  if (!job || !prev) return;
  const knownTotal = total ?? prev.total;
  const pct = percentOf(loaded, knownTotal) ?? -1;
  const restarted = loaded < prev.loaded && loaded === 0;
  if (pct === job.lastPercent && knownTotal === prev.total && prev.phase === 'uploading' && !restarted) return;
  job.lastPercent = pct;
  const fractions = job.parts ? partFractions(job.parts, loaded, knownTotal) : null;
  publish(localId, {
    phase: 'uploading',
    encrypting: null,
    loaded,
    total: knownTotal,
    perFile: fractions
      ? job.fileParts.map((i) => fractions[i] ?? 0)
      : new Array<number>(job.fileCount).fill(knownTotal ? Math.min(1, loaded / knownTotal) : 0),
  });
}

/** The send is over (sent, failed or cancelled): drop its entry. */
export function endUpload(localId: string): void {
  jobs.delete(localId);
  store.set(localId, undefined);
}

/**
 * The × on a sending bubble: abort the send. False — nothing done — once
 * it's Processing (or already over).
 */
export function cancelUpload(localId: string): boolean {
  const job = jobs.get(localId);
  const p = store.get(localId);
  if (!job || !p || !p.canCancel) return false;
  job.controller.abort();
  return true;
}

/** Abort every send in flight (sign-out). */
export function cancelAllUploads(): void {
  for (const [id, job] of [...jobs]) {
    job.controller.abort();
    endUpload(id);
  }
}

export function getUploadProgress(localId: string): UploadProgress | undefined {
  return store.get(localId);
}

export function subscribeUploadProgress(listener: () => void): () => void {
  return store.subscribe(listener);
}

/** Deliver any pending notification now (tests). */
export function flushUploadProgress(): void {
  store.flush();
}

/** A send's progress (undefined when it has none: not sending, or a text
    message), re-rendering only when it changes. */
export function useUploadProgress(localId: string | undefined): UploadProgress | undefined {
  return useProgressValue(store, localId);
}

/** Whether a send is in flight with progress to show — re-rendering only
    when that flips, not on every tick (the attachment list switches between
    its uploading and its plain layout on it). */
export function useUploadInFlight(localId: string | undefined): boolean {
  const getSnapshot = useCallback(() => localId !== undefined && store.get(localId) !== undefined, [localId]);
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}
