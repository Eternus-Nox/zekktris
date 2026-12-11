import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProgressStore } from '../src/lib/progressStore';
import {
  beginUpload,
  cancelAllUploads,
  cancelUpload,
  endUpload,
  flushUploadProgress,
  getUploadProgress,
  setUploadBytes,
  setUploadParts,
  setUploadPhase,
  subscribeUploadProgress,
} from '../src/state/uploadProgress';

describe('progress store', () => {
  it('coalesces a burst of updates into one notification per frame', () => {
    const frames: Array<() => void> = [];
    const store = createProgressStore<number>((cb) => frames.push(cb));
    const heard = vi.fn();
    store.subscribe(heard);
    store.set('a', 1);
    store.set('a', 2);
    store.set('b', 3);
    expect(frames).toHaveLength(1);
    expect(heard).not.toHaveBeenCalled();
    frames.shift()!();
    expect(heard).toHaveBeenCalledTimes(1);
    expect(store.get('a')).toBe(2);
  });

  it('stays quiet with nobody listening, for an unchanged value, and for removing nothing', () => {
    const frames: Array<() => void> = [];
    const store = createProgressStore<{ n: number }>((cb) => frames.push(cb));
    const v = { n: 1 };
    store.set('a', v);
    expect(frames).toHaveLength(0);
    const heard = vi.fn();
    store.subscribe(heard);
    store.set('a', v);
    store.set('missing', undefined);
    expect(frames).toHaveLength(0);
    store.set('a', undefined);
    expect(frames).toHaveLength(1);
  });

  it('keeps telling the other listeners when one throws', () => {
    const store = createProgressStore<number>((cb) => cb());
    const good = vi.fn();
    store.subscribe(() => {
      throw new Error('bug');
    });
    store.subscribe(good);
    store.set('a', 1);
    expect(good).toHaveBeenCalledTimes(1);
  });
});

describe('upload progress', () => {
  afterEach(() => cancelAllUploads());

  it('starts Preparing with a × and a zero ring per file', () => {
    const signal = beginUpload('local-a', 2);
    expect(signal.aborted).toBe(false);
    expect(getUploadProgress('local-a')).toEqual({
      phase: 'preparing',
      encrypting: null,
      loaded: 0,
      total: null,
      perFile: [0, 0],
      canCancel: true,
    });
  });

  it('says which file it is encrypting', () => {
    beginUpload('local-b', 3);
    setUploadPhase('local-b', 'encrypting', { index: 2, count: 3 });
    expect(getUploadProgress('local-b')).toMatchObject({ phase: 'encrypting', encrypting: { index: 2, count: 3 } });
  });

  it('turns the byte count into each file’s ring, publishing a new whole percent only', () => {
    beginUpload('local-c', 2);
    // payload_json, a 600-byte file, a 400-byte file; a 1000-byte body.
    setUploadParts('local-c', [0, 600, 400], [1, 2]);
    setUploadPhase('local-c', 'uploading');
    setUploadBytes('local-c', 300, 1000);
    const at30 = getUploadProgress('local-c')!;
    expect(at30).toMatchObject({ phase: 'uploading', loaded: 300, total: 1000, canCancel: true });
    expect(at30.perFile[0]).toBeCloseTo(0.5);
    expect(at30.perFile[1]).toBe(0);
    // 30.4% is still 30%: no new value, so no re-render.
    setUploadBytes('local-c', 304, 1000);
    expect(getUploadProgress('local-c')).toBe(at30);
    setUploadBytes('local-c', 800, 1000);
    const at80 = getUploadProgress('local-c')!;
    expect(at80.perFile[0]).toBe(1);
    expect(at80.perFile[1]).toBeCloseTo(0.5);
  });

  it('fills every ring and takes the × away once the body is all up (Processing)', () => {
    beginUpload('local-d', 2);
    setUploadPhase('local-d', 'uploading');
    setUploadBytes('local-d', 1000, 1000);
    setUploadPhase('local-d', 'processing');
    expect(getUploadProgress('local-d')).toMatchObject({ phase: 'processing', perFile: [1, 1], canCancel: false });
    // Past that the server may post it anyway: a cancel is refused.
    expect(cancelUpload('local-d')).toBe(false);
  });

  it('starts the count over when a 401 refresh replays the request', () => {
    beginUpload('local-e', 1);
    setUploadParts('local-e', [0, 1000], [1]);
    setUploadPhase('local-e', 'uploading');
    setUploadBytes('local-e', 900, 1000);
    setUploadPhase('local-e', 'processing');
    // RestClient emits (0, null) before the replay.
    setUploadBytes('local-e', 0, null);
    expect(getUploadProgress('local-e')).toMatchObject({ phase: 'uploading', loaded: 0, total: 1000, canCancel: true });
    expect(getUploadProgress('local-e')!.perFile[0]).toBe(0);
  });

  it('cancels through the signal the send holds, and forgets the send when it ends', () => {
    const signal = beginUpload('local-f', 1);
    expect(cancelUpload('local-f')).toBe(true);
    expect(signal.aborted).toBe(true);
    endUpload('local-f');
    expect(getUploadProgress('local-f')).toBeUndefined();
    // Late progress for an ended send is dropped.
    setUploadBytes('local-f', 10, 100);
    expect(getUploadProgress('local-f')).toBeUndefined();
    expect(cancelUpload('local-f')).toBe(false);
  });

  it('gives a Retry a fresh entry and signal under the same id', () => {
    const first = beginUpload('local-g', 1);
    setUploadPhase('local-g', 'processing');
    const second = beginUpload('local-g', 1);
    expect(second).not.toBe(first);
    expect(getUploadProgress('local-g')).toMatchObject({ phase: 'preparing', canCancel: true });
  });

  it('aborts every send on sign-out', () => {
    const a = beginUpload('local-h', 1);
    const b = beginUpload('local-i', 1);
    cancelAllUploads();
    expect([a.aborted, b.aborted]).toEqual([true, true]);
    expect(getUploadProgress('local-h')).toBeUndefined();
  });

  it('tells subscribers at most once a frame', () => {
    const heard = vi.fn();
    const unsubscribe = subscribeUploadProgress(heard);
    beginUpload('local-j', 1);
    setUploadPhase('local-j', 'uploading');
    setUploadBytes('local-j', 10, 100);
    flushUploadProgress();
    expect(heard).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
});
