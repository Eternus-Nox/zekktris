import { describe, expect, it } from 'vitest';
import {
  MB,
  bytesPair,
  bytesText,
  desktopDownloadToast,
  downloadStatusLabel,
  fileUploadLabel,
  partFractions,
  percentOf,
  screenNewAttachments,
  uploadLimitsForHost,
  uploadStatusLabel,
  type UploadStatus,
} from '../src/lib/transferProgress';

describe('each attachment’s share of one upload (partFractions)', () => {
  // Shared vectors: Android's TransferProgress.partFractions takes the same
  // (part sizes, bytes sent, body size) and must give the same answers.
  // (iOS records each part's exact byte range instead.)
  const close = (a: number[], b: number[]) => {
    expect(a.length).toBe(b.length);
    a.forEach((v, i) => expect(v).toBeCloseTo(b[i]!, 4));
  };

  it('is all zeros until the body size is known, all ones once it is all sent', () => {
    expect(partFractions([0, 100, 200], 50, null)).toEqual([0, 0, 0]);
    expect(partFractions([0, 100, 200], 50, 0)).toEqual([0, 0, 0]);
    expect(partFractions([0, 100, 200], 400, 400)).toEqual([1, 1, 1]);
    expect(partFractions([0, 100, 200], 999, 400)).toEqual([1, 1, 1]);
  });

  it('walks the bytes through the parts in body order', () => {
    // No multipart overhead: 50 of 400 is half of the first file.
    close(partFractions([0, 100, 300], 50, 400), [1, 0.5, 0]);
    close(partFractions([0, 100, 300], 250, 400), [1, 1, 0.5]);
    // Nothing sent: even the empty payload_json part isn't done.
    close(partFractions([0, 100, 300], 0, 400), [0, 0, 0]);
  });

  it('scales the count down by the multipart headers’ share first', () => {
    // 800 bytes of parts in a 1000-byte body: 500 sent is 400 into the parts.
    close(partFractions([0, 600, 200], 500, 1000), [1, 2 / 3, 0]);
    close(partFractions([0, 600, 200], 900, 1000), [1, 1, 0.6]);
  });

  it('counts an E2EE image’s thumbnail after the files, as the body has it', () => {
    // payload, file 0 (100), file 1 (100), thumb 0 (50): 225 of 250.
    close(partFractions([0, 100, 100, 50], 225, 250), [1, 1, 1, 0.5]);
  });
});

describe('progress words (iOS TransferText)', () => {
  it('counts whole percents rounded down, so 100 means done', () => {
    expect(percentOf(0, 100)).toBe(0);
    expect(percentOf(999, 1000)).toBe(99);
    expect(percentOf(1000, 1000)).toBe(100);
    expect(percentOf(5, null)).toBeNull();
    expect(percentOf(5, 0)).toBeNull();
  });

  it('reads sizes like iOS: B and KB whole, MB and GB to one place, a pair in the total’s unit', () => {
    expect(bytesText(512)).toBe('512 B');
    expect(bytesText(2048)).toBe('2 KB');
    expect(bytesText(29.1 * MB)).toBe('29.1 MB');
    expect(bytesText(1.5 * 1024 * MB)).toBe('1.5 GB');
    expect(bytesPair(12.3 * MB, 29.1 * MB)).toBe('12.3 of 29.1 MB');
    // Not "980 KB of 1.2 MB".
    expect(bytesPair(980 * 1024, 1.2 * MB)).toBe('1.0 of 1.2 MB');
    expect(bytesPair(50 * MB, 10 * MB)).toBe('10.0 of 10.0 MB');
  });

  const status = (patch: Partial<UploadStatus>): UploadStatus => ({
    phase: 'uploading',
    encrypting: null,
    loaded: 0,
    total: null,
    ...patch,
  });

  it('words each phase of a send', () => {
    expect(uploadStatusLabel(status({ phase: 'preparing' }))).toBe('Preparing…');
    expect(uploadStatusLabel(status({ phase: 'encrypting', encrypting: { index: 2, count: 3 } }))).toBe('Encrypting 2/3…');
    expect(uploadStatusLabel(status({ phase: 'encrypting', encrypting: { index: 1, count: 1 } }))).toBe('Encrypting…');
    expect(uploadStatusLabel(status({}))).toBe('Uploading…');
    expect(uploadStatusLabel(status({ loaded: 12.3 * MB, total: 29.1 * MB }))).toBe('Uploading 42% · 12.3 of 29.1 MB');
    expect(uploadStatusLabel(status({ phase: 'processing' }))).toBe('Processing…');
  });

  it('gives a file card its own share while uploading, the phase otherwise', () => {
    const s = status({ loaded: 5 * MB, total: 20 * MB });
    expect(fileUploadLabel(s, 0.42, 9.9 * MB)).toBe('Uploading 42% · 4.2 of 9.9 MB');
    expect(fileUploadLabel(status({ phase: 'processing' }), 1, 9.9 * MB)).toBe('Processing…');
    expect(fileUploadLabel(status({}), 0, 9.9 * MB)).toBe('Uploading…');
  });

  it('words an encrypted download, with or without its size', () => {
    expect(downloadStatusLabel({ phase: 'downloading', loaded: 14.7 * MB, total: 35 * MB })).toBe(
      'Downloading 42% · 14.7 of 35.0 MB',
    );
    expect(downloadStatusLabel({ phase: 'downloading', loaded: 0, total: null })).toBe('Downloading…');
    expect(downloadStatusLabel({ phase: 'downloading', loaded: 3 * MB, total: null })).toBe('Downloading · 3.0 MB');
    expect(downloadStatusLabel({ phase: 'decrypting', loaded: 1, total: 1 })).toBe('Decrypting…');
  });
});

describe('size checks when adding files', () => {
  it('caps the default host at 100 MB a file and a message (its tunnel 413s past that), nobody else', () => {
    for (const host of ['zekktris.com', 'app.zekktris.com', 'ZEKKTRIS.COM.']) {
      expect(uploadLimitsForHost(host)).toEqual({ perFileBytes: 100 * MB, perMessageBytes: 100 * MB });
    }
    for (const host of ['localhost', 'chat.example.org', 'zekktris.com.evil.test', 'notzekktris.com']) {
      expect(uploadLimitsForHost(host)).toEqual({ perFileBytes: null, perMessageBytes: null });
    }
  });

  const f = (name: string, mb: number) => ({ name, size: mb * MB }) as File;
  const limits = { perFileBytes: 100 * MB, perMessageBytes: 100 * MB };

  it('turns away a file over the cap on its own and keeps the rest', () => {
    const r = screenNewAttachments([], [f('big.mov', 150), f('a.png', 2)], limits, 10);
    expect(r.accepted.map((x) => x.name)).toEqual(['a.png']);
    expect(r.notes).toEqual(["big.mov is over 100 MB, so it wasn't added."]);
  });

  it('stops a message’s files totalling over the cap, letting a smaller one after through', () => {
    const r = screenNewAttachments([f('held.mp4', 60)], [f('b.mp4', 50), f('c.png', 30)], limits, 10);
    expect(r.accepted.map((x) => x.name)).toEqual(['c.png']);
    expect(r.notes).toEqual(["b.mp4 wasn't added: a message's attachments can total at most 100 MB."]);
  });

  it('keeps the file-count limit, and says how many were left out', () => {
    const held = Array.from({ length: 9 }, (_, i) => f(`h${i}`, 1));
    const r = screenNewAttachments(held, [f('x', 1), f('y', 1), f('z', 1)], limits, 10);
    expect(r.accepted.map((x) => x.name)).toEqual(['x']);
    expect(r.notes).toEqual(['A message holds at most 10 attachments, so 2 files were left out.']);
  });

  it('checks nothing but the count on a host without caps', () => {
    const r = screenNewAttachments([], [f('huge.iso', 4000)], { perFileBytes: null, perMessageBytes: null }, 10);
    expect(r.accepted).toHaveLength(1);
    expect(r.notes).toEqual([]);
  });
});

describe('desktop download toasts', () => {
  const base = { id: 'dl-1', filename: 'report.pdf', received: 3.1 * MB, total: 7.4 * MB };
  it('shows the running download until it ends, then a short result', () => {
    expect(desktopDownloadToast({ ...base, state: 'progressing' })).toEqual({
      message: 'report.pdf — Downloading 41% · 3.1 of 7.4 MB',
      kind: 'info',
      ttlMs: 0,
    });
    expect(desktopDownloadToast({ ...base, total: 0, state: 'progressing' }).message).toBe('report.pdf — Downloading · 3.1 MB');
    expect(desktopDownloadToast({ ...base, state: 'completed' })).toMatchObject({ message: 'Downloaded report.pdf', kind: 'success' });
    expect(desktopDownloadToast({ ...base, state: 'cancelled' }).kind).toBe('info');
    expect(desktopDownloadToast({ ...base, state: 'interrupted' })).toMatchObject({
      message: 'Download failed: report.pdf',
      kind: 'error',
    });
  });
});
