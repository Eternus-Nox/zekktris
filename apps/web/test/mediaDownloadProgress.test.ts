import { describe, expect, it } from 'vitest';
import {
  getMediaDownloadProgress,
  mediaDownloadKey,
  readBodyWithProgress,
  setMediaDownloadProgress,
} from '../src/lib/mediaDownloadProgress';

/** A streamed response: `chunks` arrive one read at a time. */
function streamed(chunks: number[], contentLength?: number): Response {
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i >= chunks.length) {
        controller.close();
        return;
      }
      const n = chunks[i]!;
      controller.enqueue(new Uint8Array(n).fill(i + 1));
      i += 1;
    },
  });
  const headers = new Headers();
  if (contentLength !== undefined) headers.set('Content-Length', String(contentLength));
  return new Response(body, { headers });
}

describe('reading an encrypted download with progress', () => {
  it('reports each chunk against the Content-Length and returns every byte in order', async () => {
    const seen: Array<[number, number | null]> = [];
    const bytes = await readBodyWithProgress(streamed([4, 3, 3], 10), (loaded, total) => seen.push([loaded, total]));
    expect(seen).toEqual([
      [0, 10],
      [4, 10],
      [7, 10],
      [10, 10],
    ]);
    expect(Array.from(bytes)).toEqual([1, 1, 1, 1, 2, 2, 2, 3, 3, 3]);
  });

  it('reports bytes only without a length, and stops claiming one a body overruns', async () => {
    const noLength: Array<number | null> = [];
    const a = await readBodyWithProgress(streamed([2, 2]), (_l, total) => noLength.push(total));
    expect(noLength.every((t) => t === null)).toBe(true);
    expect(a.byteLength).toBe(4);

    // Said 3, sent 5 (a compressed transfer counts the compressed size):
    // no total rather than past 100%.
    const totals: Array<number | null> = [];
    const b = await readBodyWithProgress(streamed([2, 3], 3), (_l, total) => totals.push(total));
    expect(totals.at(-1)).toBeNull();
    expect(Array.from(b)).toEqual([1, 1, 2, 2, 2]);
  });

  it('returns a short body as it is', async () => {
    const b = await readBodyWithProgress(streamed([2], 10), () => {});
    expect(Array.from(b)).toEqual([1, 1]);
  });
});

describe('download progress for the card', () => {
  const key = mediaDownloadKey('42', '/cdn/x.zke');

  it('is keyed like the decrypted-media cache, so callers sharing a download share it', () => {
    expect(mediaDownloadKey('42', '/cdn/x.zke')).toBe(`42\u0000/cdn/x.zke`);
  });

  it('publishes a new whole percent or a phase change, nothing in between', () => {
    setMediaDownloadProgress(key, { phase: 'downloading', loaded: 100, total: 1000 });
    const at10 = getMediaDownloadProgress(key);
    setMediaDownloadProgress(key, { phase: 'downloading', loaded: 105, total: 1000 });
    expect(getMediaDownloadProgress(key)).toBe(at10);
    setMediaDownloadProgress(key, { phase: 'downloading', loaded: 110, total: 1000 });
    expect(getMediaDownloadProgress(key)).toMatchObject({ loaded: 110 });
    setMediaDownloadProgress(key, { phase: 'decrypting', loaded: 1000, total: 1000 });
    expect(getMediaDownloadProgress(key)).toMatchObject({ phase: 'decrypting' });
    setMediaDownloadProgress(key, undefined);
    expect(getMediaDownloadProgress(key)).toBeUndefined();
  });
});
