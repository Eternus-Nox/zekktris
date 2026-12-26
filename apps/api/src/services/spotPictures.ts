/**
 * Profile pictures, server pictures and banners
 * ---------------------------------------------
 * Whatever is uploaded is cut to the shape of its spot, from the middle, and
 * made as small as the spot needs. Nobody has to prepare a picture first, and
 * everyone who sees it loads little. A GIF keeps moving, as WebP.
 *
 * Banners have one shape, 16:9, for people and servers. Every app shows all
 * of it.
 */
import { env } from '../env';
import { errors } from '../errors';
import { readImageHeader } from '../lib/imageHeader';
import { toSpot, type Spot } from '../lib/media';
import { RateLimiter } from '../lib/rateLimit';
import { MAX_INPUT_PIXELS, saveUploadedFile, type SavedFile } from './uploads';

/** Sharp at three pixels to the point on the largest phone: 440 points for a
    banner, 96 for the largest profile picture (a call), which leaves room. */
const SPOTS = {
  avatar: { width: 512, height: 512, moving: 288 },
  banner: { width: 1440, height: 810, moving: 960 },
} satisfies Record<string, Spot>;
export type SpotName = keyof typeof SPOTS;

const MAX_MB = Math.min(25, env.MAX_UPLOAD_SIZE_MB);
/** For what is stored as it came: everyone who sees it has to load it. */
const MAX_MB_AS_IT_IS = 8;
const MAX_SIDE_AS_IT_IS = 4096;

/** One that moves can take a server seconds. */
const spotPictureRl = new RateLimiter(20, 10 * 60_000, 'spot-picture');

/**
 * Fits an uploaded picture to its spot and stores it. `what` is how the person
 * knows it ("Avatar"); refusals are written for them. Without `userId` it is
 * the server's own work, which has no limit.
 */
export async function saveSpotPicture(
  file: File,
  { spot, what, userId }: { spot: SpotName; what: string; userId?: bigint },
): Promise<SavedFile> {
  if (file.size > MAX_MB * 1024 * 1024) throw errors.payloadTooLarge(`${what} is too large (max ${MAX_MB} MB)`);
  const bytes = Buffer.from(await file.arrayBuffer());
  const header = readImageHeader(bytes);
  if (!header || header.format === 'avif' || header.format === 'bmp') {
    throw errors.badRequest(`${what} must be a PNG, JPEG, GIF, or WebP image`);
  }
  const { format, width, height, frames } = header;
  if (width * height > MAX_INPUT_PIXELS) {
    throw errors.badRequest(`${what} has too many pixels (${width}×${height}). Try a smaller one.`);
  }
  if (userId !== undefined) {
    const limit = await spotPictureRl.consume(userId.toString());
    if (!limit.ok) throw errors.rateLimited(Math.ceil(limit.retryAfterMs / 1000));
  }

  // The name is part of the address that everyone gets. The one on the
  // person's own device is nobody's business.
  const store = (data: Uint8Array<ArrayBuffer>, type: string) =>
    saveUploadedFile(new File([data], `${spot}.${type}`, { type: `image/${type}` }), { by: userId });

  const made = await toSpot(bytes, SPOTS[spot], frames > 1, userId);
  if (made && 'data' in made) return store(new Uint8Array(made.data), 'webp');
  if (made?.left === "can't be read") throw errors.badRequest('That image can’t be read. It may be damaged.');
  if (made?.left === 'too long') {
    throw errors.badRequest('That animation is too long. Try a shorter one.');
  }
  // As it came, then: it was packed better than we would, its colours are made
  // for print, or there is no zk-media here.
  if (bytes.length > MAX_MB_AS_IT_IS * 1024 * 1024) {
    throw errors.payloadTooLarge(`${what} is too large (max ${MAX_MB_AS_IT_IS} MB)`);
  }
  if (Math.max(width, height) > MAX_SIDE_AS_IT_IS) {
    throw errors.badRequest(`${what} is too large (max ${MAX_SIDE_AS_IT_IS} pixels per side; got ${width}×${height})`);
  }
  return store(new Uint8Array(bytes), format);
}
