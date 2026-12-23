/**
 * compressImage — client-side image downscale + re-encode.
 * --------------------------------------------------------
 * For the pictures in messages. Runs in the browser BEFORE upload, which
 * cuts upload bandwidth/time and on-disk storage at the source. Profile
 * pictures and banners are made small by the server instead, and only go
 * through redraw() when they have to: see lib/pictureUpload.
 *
 * Behavior:
 *   - Only touches still raster images (jpeg / png / webp). Pictures that
 *     move (GIFs, and the WebPs and PNGs that do) and non-images pass
 *     through untouched: a canvas would keep a single frame of them.
 *   - Skips files already under `MIN_BYTES` — not worth the work.
 *   - Downscales so the longest side is at most `MAX_SIDE`, then
 *     re-encodes to WebP (which keeps PNG transparency, unlike JPEG)
 *     at `QUALITY`.
 *   - If the result isn't actually smaller (already-optimized image),
 *     returns the ORIGINAL so we never make a file bigger.
 *   - Any failure (decode error, no canvas, etc.) returns the original
 *     so uploads never break because of compression.
 */

const COMPRESSIBLE = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MIN_BYTES = 256 * 1024;
const MAX_SIDE = 1920;
const QUALITY = 0.82;

export async function compressImage(file: File): Promise<File> {
  if (!COMPRESSIBLE.has(file.type)) return file;
  if (file.size < MIN_BYTES) return file;
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') {
    return file;
  }

  try {
    if ((await pictureKind(file))?.moves) return file;
    const smaller = await redraw(await createImageBitmap(file), file.name, {
      side: MAX_SIDE,
      type: 'image/webp',
      quality: QUALITY,
    });
    // No size win → keep the original untouched.
    return smaller && smaller.size < file.size ? smaller : file;
  } catch {
    return file;
  }
}

export interface PictureKind {
  type: 'image/gif' | 'image/jpeg' | 'image/png' | 'image/webp';
  /** Every GIF counts as one that does. */
  moves: boolean;
}

/** What a picture is by its first bytes (a name or a type can be wrong), and
    whether it moves. Null for anything that isn't one of the four. */
export async function pictureKind(file: Blob): Promise<PictureKind | null> {
  const start = new Uint8Array(await file.slice(0, 21).arrayBuffer());
  const says = (at: number, what: string) =>
    String.fromCharCode(...start.subarray(at, at + what.length)) === what;
  if (says(0, 'GIF8')) return { type: 'image/gif', moves: true };
  if (says(0, '\xff\xd8\xff')) return { type: 'image/jpeg', moves: false };
  // A WebP that moves begins with this header, and a bit in it says so.
  if (says(0, 'RIFF') && says(8, 'WEBP')) {
    return { type: 'image/webp', moves: says(12, 'VP8X') && (start[20] & 2) !== 0 };
  }
  if (says(0, '\x89PNG\r\n\x1a\n')) return { type: 'image/png', moves: await pngMoves(file) };
  return null;
}

/** A PNG is made of chunks: a length, a name, that many bytes, a checksum.
    One that moves says so ('acTL') before its first pixels ('IDAT'). */
async function pngMoves(file: Blob): Promise<boolean> {
  for (let at = 8; at + 8 <= file.size; ) {
    const head = await file.slice(at, at + 8).arrayBuffer();
    const name = String.fromCharCode(...new Uint8Array(head, 4));
    if (name === 'acTL' || name === 'IDAT') return name === 'acTL';
    at += 12 + new DataView(head).getUint32(0);
  }
  return false;
}

/**
 * The picture drawn again, with no side longer than `side`. JPEG can't be
 * see-through, so a picture that is becomes WebP instead; a browser that
 * doesn't write WebP makes it a PNG. Null when this browser can't do it.
 */
export async function redraw(
  bitmap: ImageBitmap,
  name: string,
  { side, type, quality }: { side: number; type: 'image/jpeg' | 'image/webp'; quality: number },
): Promise<File | null> {
  const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, type === 'image/jpeg' && seeThrough(ctx) ? 'image/webp' : type, quality),
  );
  if (!blob) return null;
  return new File([blob], `${name.replace(/\.[^.]+$/, '')}.${blob.type.split('/')[1]}`, { type: blob.type });
}

/** Whether anything in the drawing lets the background through. */
function seeThrough(ctx: CanvasRenderingContext2D): boolean {
  const { data } = ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height);
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return true;
  return false;
}
