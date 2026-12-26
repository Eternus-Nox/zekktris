/**
 * How large a picture says it is
 * ------------------------------
 * Read from the first bytes of the file, by hand. No pixel is decoded, so a
 * file that claims 60,000 × 60,000 costs nothing to look at, and there is no
 * decoder here for it to attack.
 *
 * For what browsers show: PNG, JPEG, GIF, WebP, AVIF (and HEIC, which is built
 * the same way) and BMP. Anything else, or a file that is cut off before it
 * says, is null: nothing is known about it.
 */

export interface ImageHeader {
  /** Going by the file itself, whatever its name says. 'avif' is HEIC too. */
  format: 'png' | 'jpeg' | 'gif' | 'webp' | 'avif' | 'bmp';
  /** As it is shown: a photo taken with the camera on its side is turned. */
  width: number;
  height: number;
  /** More than one when it moves. */
  frames: number;
}

export function readImageHeader(b: Buffer): ImageHeader | null {
  const found = read(b);
  return found && found.width > 0 && found.height > 0 ? found : null;
}

function read(b: Buffer): ImageHeader | null {
  if (b.length < 12) return null;
  const start = b.toString('latin1', 0, 12);
  try {
    if (start.startsWith('\x89PNG\r\n\x1a\n')) return png(b);
    if (start.startsWith('\xff\xd8\xff')) return jpeg(b);
    if (start.startsWith('GIF87a') || start.startsWith('GIF89a')) return gif(b);
    if (start.startsWith('RIFF') && start.endsWith('WEBP')) return webp(b);
    if (start.slice(4, 8) === 'ftyp') return avif(b);
    if (start.startsWith('BM')) {
      return { format: 'bmp', width: Math.abs(b.readInt32LE(18)), height: Math.abs(b.readInt32LE(22)), frames: 1 };
    }
  } catch (e) {
    // Read past the end: the file stops before it has said.
    if (!(e instanceof RangeError)) throw e;
  }
  return null;
}

function png(b: Buffer): ImageHeader {
  const width = b.readUInt32BE(16);
  const height = b.readUInt32BE(20);
  // An animated one says how many frames before the first pixel.
  let frames = 1;
  for (let at = 8; at + 12 <= b.length; at += 12 + b.readUInt32BE(at)) {
    const type = b.toString('latin1', at + 4, at + 8);
    if (type === 'acTL') frames = Math.max(1, b.readUInt32BE(at + 8));
    if (type === 'acTL' || type === 'IDAT' || type === 'IEND') break;
  }
  return { format: 'png', width, height, frames };
}

function jpeg(b: Buffer): ImageHeader | null {
  let turned = false;
  for (let at = 2; ; ) {
    if (b.readUInt8(at) !== 0xff) return null;
    const marker = b.readUInt8(at + 1);
    if (marker === 0xff) {
      at += 1; // padding
      continue;
    }
    const size = b.readUInt16BE(at + 2);
    // The frame headers are C0 to CF without the three that are something else.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      const [height, width] = [b.readUInt16BE(at + 5), b.readUInt16BE(at + 7)];
      return { format: 'jpeg', ...(turned ? { width: height, height: width } : { width, height }), frames: 1 };
    }
    if (marker === 0xda || marker === 0xd9) return null; // the picture began, or ended
    if (marker === 0xe1) turned ||= onItsSide(b.subarray(at + 4, at + 2 + size));
    at += 2 + size;
  }
}

/** Whether an EXIF block says that width and height are swapped: orientation
    (tag 0x0112) 5 to 8. */
function onItsSide(block: Buffer): boolean {
  if (block.toString('latin1', 0, 6) !== 'Exif\0\0') return false;
  const t = block.subarray(6);
  const little = t.toString('latin1', 0, 2) === 'II';
  const u16 = (at: number) => (little ? t.readUInt16LE(at) : t.readUInt16BE(at));
  try {
    const list = little ? t.readUInt32LE(4) : t.readUInt32BE(4);
    for (let i = 0; i < u16(list); i++) {
      const entry = list + 2 + i * 12;
      if (u16(entry) === 0x0112) return u16(entry + 8) >= 5 && u16(entry + 8) <= 8;
    }
  } catch {
    // Cut off or nonsense: as if it weren't there.
  }
  return false;
}

function gif(b: Buffer): ImageHeader {
  const table = (flags: number) => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
  let [width, height, frames] = [b.readUInt16LE(6), b.readUInt16LE(8), 0];
  // Blocks of up to 255 bytes, each after its length, until an empty one.
  const skip = (at: number) => {
    while (at < b.length && b[at] !== 0) at += b[at]! + 1;
    return at + 1;
  };
  for (let at = 13 + table(b.readUInt8(10)); at < b.length; ) {
    if (b[at] === 0x2c) {
      frames++;
      if (at + 9 <= b.length) {
        // It may be larger than the picture says, and is decoded all the same.
        width = Math.max(width, b.readUInt16LE(at + 5));
        height = Math.max(height, b.readUInt16LE(at + 7));
      }
      at = skip(at + 11 + table(b[at + 9] ?? 0));
    } else if (b[at] === 0x21) at = skip(at + 2);
    else break; // the end, or not a GIF any more
  }
  return { format: 'gif', width, height, frames: Math.max(1, frames) };
}

function webp(b: Buffer): ImageHeader | null {
  const kind = b.toString('latin1', 12, 16);
  const format = 'webp';
  if (kind === 'VP8 ') return { format, width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff, frames: 1 };
  if (kind === 'VP8L') {
    const bits = b.readUInt32LE(21);
    return { format, width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, frames: 1 };
  }
  if (kind !== 'VP8X') return null;
  let frames = 0;
  for (let at = 12; at + 8 <= b.length; ) {
    if (b.toString('latin1', at, at + 4) === 'ANMF') frames++;
    const size = b.readUInt32LE(at + 4);
    at += 8 + size + (size % 2);
  }
  return { format, width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1, frames: Math.max(1, frames) };
}

/** The sizes stand in 'ispe' boxes near the start. A large picture is stored
    in tiles, each with a size of its own, so the largest is the picture's. */
function avif(b: Buffer): ImageHeader | null {
  const head = b.subarray(0, 64 * 1024);
  let best: ImageHeader | null = null;
  for (let at = head.indexOf('ispe'); at !== -1; at = head.indexOf('ispe', at + 4)) {
    const [width, height] = [head.readUInt32BE(at + 8), head.readUInt32BE(at + 12)];
    if (!best || width * height > best.width * best.height) best = { format: 'avif', width, height, frames: 1 };
  }
  return best;
}
