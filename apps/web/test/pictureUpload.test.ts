import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@zekktris/client';
import { compressImage, pictureKind } from '../src/lib/compressImage';
import { pictureToSend } from '../src/lib/pictureUpload';

// Real pictures of 2 by 2 pixels, written by ffmpeg and by the server's own
// zk-media: one frame, or a red and a blue one.
const STILL_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAEElEQVR4nGP8zwACLGCSAQANKwEFFy/MTAAAAABJRU5ErkJggg==';
const MOVING_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAABAAAAAQBPJcTWAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAACAAAAAgAAAAAAAAAAAAEAAgAA5keNuAAAABBJREFUeJxj/M8AAixgkgEADSsBBRcvzEwAAAAaZmNUTAAAAAEAAAACAAAAAgAAAAAAAAAAAAEAAgAAfTRnbAAAABZmZEFUAAAAAnicY2Rg+M/AwMDCAAYACy0BBS2DwjIAAAAASUVORK5CYII=';
const STILL_WEBP =
  'UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAIAAUAmJaACdLoB+AADsAD+8ut//NgVzXPv9//S4P0uD9Lg/9KQAAA=';
const MOVING_WEBP =
  'UklGRoYAAABXRUJQVlA4WAoAAAACAAAAAQAAAAAAQU5JTQYAAAD/////AABBTk1GKAAAAAAAAAAAAAEAAAAAAPQBAAJWUDhMDwAAAC8BAAAABxDlj/4HIqL/AQBBTk1GKgAAAAAAAAAAAAEAAAAAAPQBAABWUDhMEQAAAC8BAAAADxDx1f/5j0FG9D8AAA==';
const STILL_LOSSLESS_WEBP = btoa('RIFF\x1a\x00\x00\x00WEBPVP8L\x0d\x00\x00\x00/\x01\x00\x00\x00');
const GIF = btoa('GIF89a\x02\x00\x02\x00\x00\x00\x00;');
const JPEG = btoa('\xff\xd8\xff\xe0\x00\x10JFIF\x00');
const HEIC = btoa('\x00\x00\x00\x18ftypheic\x00\x00\x00\x00');

const MB = 1024 * 1024;

/** A file with those first bytes, filled up with zeros to `size`. */
function file(name: string, type: string, start: string, size = 0): File {
  const bytes = Buffer.from(start, 'base64');
  return new File([bytes, new Uint8Array(Math.max(0, size - bytes.length))], name, { type });
}

// The browser's part: what it decodes, and what it writes.
let picture: { width: number; height: number } | null;
let alpha: number;
let writes: string[];
let written: number;
let decoded: ReturnType<typeof vi.fn>;
let canvases: Array<{ width: number; height: number; type?: string; quality?: number; drawn?: unknown[] }>;

beforeEach(() => {
  picture = { width: 1254, height: 1254 };
  alpha = 255;
  writes = ['image/png', 'image/jpeg', 'image/webp'];
  written = 1000;
  canvases = [];
  decoded = vi.fn(async () => {
    if (!picture) throw new DOMException('The source image could not be decoded.', 'InvalidStateError');
    return { ...picture, close() {} };
  });
  vi.stubGlobal('createImageBitmap', decoded);
  vi.stubGlobal('document', {
    createElement() {
      const canvas = {
        width: 0,
        height: 0,
        type: undefined as string | undefined,
        quality: undefined as number | undefined,
        drawn: undefined as unknown[] | undefined,
        getContext: () => ({
          canvas,
          drawImage(...args: unknown[]) {
            canvas.drawn = args.slice(1);
          },
          // Only the last pixel, in the far corner, shows anything through.
          getImageData(x: number, y: number, w: number, h: number) {
            const data = new Uint8ClampedArray(w * h * 4).fill(255);
            if (x + w >= canvas.width && y + h >= canvas.height) data[data.length - 1] = alpha;
            return { data };
          },
        }),
        toBlob(done: (b: Blob) => void, type: string, quality: number) {
          canvas.type = type;
          canvas.quality = quality;
          done(new Blob([new Uint8Array(written)], { type: writes.includes(type) ? type : 'image/png' }));
        },
      };
      canvases.push(canvas);
      return canvas;
    },
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('what a picture is', () => {
  const kind = (start: string, size = 0) => pictureKind(file('x', '', start, size));

  it('goes by the bytes, and knows which ones move', async () => {
    expect(await kind(STILL_PNG)).toEqual({ type: 'image/png', moves: false });
    expect(await kind(MOVING_PNG)).toEqual({ type: 'image/png', moves: true });
    expect(await kind(STILL_WEBP)).toEqual({ type: 'image/webp', moves: false });
    expect(await kind(STILL_LOSSLESS_WEBP)).toEqual({ type: 'image/webp', moves: false });
    expect(await kind(MOVING_WEBP)).toEqual({ type: 'image/webp', moves: true });
    expect(await kind(JPEG)).toEqual({ type: 'image/jpeg', moves: false });
    expect(await kind(GIF)).toEqual({ type: 'image/gif', moves: true });
  });

  it('is none of them for anything else, or for a file that stops early', async () => {
    expect(await kind(HEIC)).toBeNull();
    expect(await kind(btoa('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(await kind('')).toBeNull();
    expect(await kind(MOVING_PNG.slice(0, 12))).toEqual({ type: 'image/png', moves: false });
    expect(await kind(MOVING_WEBP.slice(0, 20))).toEqual({ type: 'image/webp', moves: false });
  });

  it('finds the mark behind a colour profile, and not among the pixels', async () => {
    const png = Buffer.from(MOVING_PNG, 'base64');
    const chunk = (name: string, length: number) => {
      const c = Buffer.alloc(length + 12);
      c.writeUInt32BE(length);
      c.write(name, 4, 'latin1');
      return c;
    };
    // The signature and the first chunk (IHDR) take 33 bytes.
    const withProfile = Buffer.concat([png.subarray(0, 33), chunk('iCCP', 600_000), png.subarray(33)]);
    expect(await pictureKind(new Blob([withProfile]))).toEqual({ type: 'image/png', moves: true });
    const late = Buffer.concat([Buffer.from(STILL_PNG, 'base64').subarray(0, 33), chunk('IDAT', 20), chunk('acTL', 8)]);
    expect(await pictureKind(new Blob([late]))).toEqual({ type: 'image/png', moves: false });
  });
});

describe('pictures in messages', () => {
  it('leaves alone what moves, whatever its name says, and what isn’t a picture', async () => {
    for (const f of [
      file('clip.mp4', 'video/mp4', btoa('\x00\x00\x00\x18ftypmp42'), MB),
      file('a.gif', 'image/gif', GIF, MB),
      file('b.webp', 'image/webp', MOVING_WEBP, MB),
      file('c.png', 'image/png', MOVING_PNG, MB),
      file('really-a-gif.png', 'image/png', GIF, MB),
    ]) {
      expect(await compressImage(f), f.name).toBe(f);
    }
    expect(decoded).not.toHaveBeenCalled();
  });

  it('makes a still one a smaller WebP', async () => {
    picture = { width: 4000, height: 3000 };
    for (const [type, start] of [['image/png', STILL_PNG], ['image/webp', STILL_WEBP], ['image/jpeg', JPEG]] as const) {
      const out = await compressImage(file('holiday.photo.x', type, start, MB));
      expect([out.name, out.type, out.size]).toEqual(['holiday.photo.webp', 'image/webp', 1000]);
      expect(canvases.at(-1)).toMatchObject({ width: 1920, height: 1440, type: 'image/webp', quality: 0.82 });
      // All of it, not just a corner.
      expect(canvases.at(-1)!.drawn).toEqual([0, 0, 1920, 1440]);
    }
  });

  it('sends the original when it is small already, gets no smaller or can’t be read', async () => {
    const small = file('a.png', 'image/png', STILL_PNG, 200 * 1024);
    expect(await compressImage(small)).toBe(small);
    const f = file('b.png', 'image/png', STILL_PNG, MB);
    written = MB;
    expect(await compressImage(f)).toBe(f);
    picture = null;
    expect(await compressImage(f)).toBe(f);
  });

  it('says PNG when the browser wrote one instead (Safari has no WebP)', async () => {
    writes = ['image/png', 'image/jpeg'];
    const out = await compressImage(file('a.jpg', 'image/jpeg', JPEG, MB));
    expect([out.name, out.type]).toEqual(['a.png', 'image/png']);
  });
});

describe('profile pictures, server pictures and banners', () => {
  const refusal = async (f: File) => {
    const e = await pictureToSend(f).then(
      () => null,
      (e: unknown) => e,
    );
    expect(e).toBeInstanceOf(ApiError);
    return (e as ApiError).message;
  };

  it('go up as they were picked', async () => {
    for (const f of [
      file('a.png', 'image/png', STILL_PNG, 3 * MB),
      file('b.jpg', 'image/jpeg', JPEG, 8 * MB),
      file('c.webp', 'image/webp', STILL_WEBP),
    ]) {
      expect(await pictureToSend(f), f.name).toBe(f);
    }
    picture = { width: 4096, height: 2304 };
    const f = file('d.png', 'image/png', STILL_PNG);
    expect(await pictureToSend(f)).toBe(f);
    expect(canvases).toEqual([]);
  });

  it('that move are never touched, up to the most the server takes', async () => {
    for (const f of [
      file('a.gif', 'image/gif', GIF, 25 * MB),
      file('b.webp', 'image/webp', MOVING_WEBP, 9 * MB),
      file('c.png', 'image/png', MOVING_PNG, 9 * MB),
    ]) {
      expect(await pictureToSend(f), f.name).toBe(f);
    }
    expect(decoded).not.toHaveBeenCalled();
    expect(await refusal(file('d.gif', 'image/gif', GIF, 25 * MB + 1))).toMatch(/over 25 MB/);
  });

  it('are made again when they are too large, close to what they were', async () => {
    const heavy = await pictureToSend(file('heavy.png', 'image/png', STILL_PNG, 8 * MB + 1));
    expect([heavy.name, heavy.type]).toEqual(['heavy.jpeg', 'image/jpeg']);
    expect(canvases[0]).toMatchObject({ width: 1254, height: 1254, type: 'image/jpeg', quality: 0.95 });

    picture = { width: 8000, height: 4500 };
    await pictureToSend(file('wide.jpg', 'image/jpeg', JPEG, 3 * MB));
    expect(canvases[1]).toMatchObject({ width: 2880, height: 1620, drawn: [0, 0, 2880, 1620] });

    // Few bytes, many pixels: also when the result has more bytes.
    picture = { width: 3000, height: 4097 };
    written = 2 * MB;
    const flat = await pictureToSend(file('flat.png', 'image/png', STILL_PNG, 1000));
    expect(flat.size).toBe(2 * MB);
    expect(canvases[2]).toMatchObject({ width: 2109, height: 2880 });
  });

  it('stay see-through', async () => {
    picture = { width: 5000, height: 5000 };
    alpha = 254;
    expect((await pictureToSend(file('logo.png', 'image/png', STILL_PNG))).type).toBe('image/webp');
    writes = ['image/png', 'image/jpeg'];
    expect((await pictureToSend(file('logo.png', 'image/png', STILL_PNG))).type).toBe('image/png');
  });

  it('in another format are made again, if the browser can read them', async () => {
    picture = { width: 4032, height: 3024 };
    const out = await pictureToSend(file('IMG_0042.HEIC', 'image/heic', HEIC, 2 * MB));
    expect([out.name, out.type]).toEqual(['IMG_0042.jpeg', 'image/jpeg']);
    expect(canvases[0]).toMatchObject({ width: 2880, height: 2160 });

    picture = null;
    expect(await refusal(file('IMG_0042.HEIC', 'image/heic', HEIC, 2 * MB))).toMatch(/PNG, JPEG, GIF, or WebP/);
    expect(await refusal(file('notes.png', 'image/png', btoa('just some text')))).toMatch(/PNG, JPEG, GIF, or WebP/);
  });

  it('over 25 MB are refused only when they couldn’t be made smaller', async () => {
    const f = file('scan.png', 'image/png', STILL_PNG, 30 * MB);
    expect((await pictureToSend(f)).size).toBe(1000);
    picture = null;
    expect(await refusal(f)).toMatch(/over 25 MB/);
  });

  it('that this browser can’t read are left for the server to judge', async () => {
    picture = null;
    const f = file('odd.jpg', 'image/jpeg', JPEG, 9 * MB);
    expect(await pictureToSend(f)).toBe(f);
    vi.stubGlobal('createImageBitmap', undefined);
    expect(await pictureToSend(f)).toBe(f);
  });

  it('are declared as what they are', async () => {
    const f = file('dance.png', 'image/png', GIF, 1000);
    const out = await pictureToSend(f);
    expect(out.type).toBe('image/gif');
    expect(new Uint8Array(await out.arrayBuffer())).toEqual(new Uint8Array(await f.arrayBuffer()));
  });

  it('all go through here, wherever they are picked, and no refusal is dropped', () => {
    const dir = new URL('../src/app/', import.meta.url);
    const uploads: Record<string, string[]> = {};
    for (const name of readdirSync(dir)) {
      const code = readFileSync(new URL(name, dir), 'utf8');
      const calls = [...code.matchAll(/\b(uploadAvatar|uploadBanner|uploadGuildIcon|uploadGuildBanner)\(/g)]
        .map((m) => m.index)
        .filter((at) => /rest\.$/.test(code.slice(0, at)));
      if (calls.length) uploads[name.replace('.tsx', '')] = calls.map((at) => code.slice(at).match(/^[^;\n]*/)![0]);
      // Whoever uploads one prepares it, and says what went wrong.
      if (calls.length) expect(code, name).toMatch(/await pictureToSend\(/);
    }
    expect(Object.keys(uploads).sort()).toEqual(['CreateServerView', 'GuildSettingsModal', 'SettingsView']);
    const text = (name: string) => readFileSync(new URL(`${name}.tsx`, dir), 'utf8');
    // The file that is sent is the one that was prepared.
    expect(text('SettingsView').match(/rest\.upload(?:Avatar|Banner)\(await pictureToSend\(file\)\)/g)).toHaveLength(2);
    expect(text('GuildSettingsModal')).toContain('onUpload(await pictureToSend(file))');
    expect(text('GuildSettingsModal')).toContain("setError(e instanceof ApiError ? e.message : 'Upload failed')");
    expect(text('CreateServerView')).toMatch(/const f = await pictureToSend\(/);
    expect(text('CreateServerView').match(/\.catch\(notSaved\(/g)).toHaveLength(2);
  });
});
