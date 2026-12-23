/**
 * Profile pictures, server pictures and banners, on their way up
 * --------------------------------------------------------------
 * The server cuts each of them to its spot and makes it small, so it gets the
 * file as the person picked it: shrinking it here too would cost quality
 * twice, and a canvas would keep a single frame of one that moves.
 *
 * Made again first are only the stills it can't take: another format than its
 * own (HEIC, AVIF), and a file or a side so large that an older server would
 * refuse it.
 */

import { ApiError } from '@zekktris/client';
import { pictureKind, redraw } from './compressImage';
import { MB } from './transferProgress';

/** The largest file the server takes. */
const MAX_MB = 25;
/** What servers took before they did the fitting. */
const LARGE_BYTES = 8 * MB;
const LARGE_SIDE = 4096;

/** Twice as wide as the server keeps a banner, and hardly compressed. */
const REDRAWN = { side: 2880, type: 'image/jpeg', quality: 0.95 } as const;

/**
 * What to upload for the picture someone picked. Throws an ApiError, worded
 * for the person, when it can't be used.
 */
export async function pictureToSend(file: File): Promise<File> {
  const kind = await pictureKind(file).catch(() => null);
  // Null for one that moves, and where the browser can't read the format.
  const bitmap = kind?.moves ? null : await decode(file);
  if (!kind && !bitmap) {
    throw new ApiError(0, 'BAD_PICTURE', 'That file can’t be read. Pick a PNG, JPEG, GIF, or WebP image.');
  }

  // Older servers go by the type, which the file's name may have wrong.
  let send = kind && kind.type !== file.type ? new File([file], file.name, { type: kind.type }) : file;
  if (bitmap && (!kind || file.size > LARGE_BYTES || Math.max(bitmap.width, bitmap.height) > LARGE_SIDE)) {
    send = (await redraw(bitmap, file.name, REDRAWN).catch(() => null)) ?? send;
  }
  bitmap?.close();

  if (send.size > MAX_MB * MB) {
    throw new ApiError(0, 'BAD_PICTURE', `That picture is over ${MAX_MB} MB, so it can’t be used.`);
  }
  return send;
}

async function decode(file: File): Promise<ImageBitmap | null> {
  try {
    return await createImageBitmap(file);
  } catch {
    // Not a picture, a format this browser doesn't know, or no
    // createImageBitmap at all.
    return null;
  }
}
