/**
 * Pictures, made smaller by a program of our own
 * ----------------------------------------------
 * rust/crates/zk-media reads JPEG, PNG, WebP and GIF and writes WebP (or the
 * same format again). It runs once for each picture, in a process of its own:
 * a file made to attack a decoder finds nothing there, no secret, no open
 * file, and what a large photo takes in memory is given back at once.
 *
 * Best effort. Null means "keep the original": the picture moves, is another
 * format, can't be read, or the program isn't there (a server run from source
 * without `cargo build --release -p zk-media`).
 */
import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { log } from '../log';

/** Longer than the largest upload takes on a slow machine. */
const TIMEOUT_MS = 60_000;
/** The result is a picture of a few megapixels at most, or smaller than what
    was uploaded. */
const MAX_OUTPUT = 256 * 1024 * 1024;

function find(): string | null {
  const places = [
    process.env.ZK_MEDIA,
    '/usr/local/bin/zk-media',
    fileURLToPath(new URL('../../../../rust/target/release/zk-media', import.meta.url)),
  ];
  for (const place of places) {
    try {
      if (place) accessSync(place, constants.X_OK);
      if (place) return place;
    } catch {
      // Not there.
    }
  }
  log.warn('zk-media was not found: pictures are stored as they are uploaded');
  return null;
}

let program: string | null | undefined;

/** Whether pictures can be made smaller here. */
export function canShrinkPictures(): boolean {
  return (program ??= find()) !== null;
}

export interface MadePicture {
  data: Buffer;
  width: number;
  height: number;
}

/** WebP, upright, without anything the camera wrote into the file, and with no
    side longer than `side`. */
export const toWebp = async (file: Buffer, { side, quality }: { side: number; quality: number }): Promise<MadePicture | null> =>
  made(await run(few, ['webp', side, quality], file));

/** The same format and size again, with less in it. */
export const sameAgain = async (file: Buffer, quality: number): Promise<MadePicture | null> =>
  made(await run(few, ['same', quality], file));

export interface Spot {
  width: number;
  height: number;
  /** How wide one that moves gets. Everyone who sees it loads all its frames. */
  moving: number;
}

/** What the program says about a picture that it leaves alone. */
export type LeftAlone = { left: string };

/** The middle of a picture in the shape of a spot, no larger than the spot, as
    WebP. The only one of these that takes pictures that move; they still do. */
export const toSpot = (file: Buffer, spot: Spot, moves: boolean): Promise<MadePicture | LeftAlone | null> =>
  run(moves ? one : few, ['fit', spot.width, spot.height, 90, spot.moving, 75], file);

const made = (answer: MadePicture | LeftAlone | null) => (answer && 'data' in answer ? answer : null);

/** Lets so many run at once. The rest wait, first come, first served. */
function lane(most: number) {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (running >= most) await new Promise<void>((go) => waiting.push(go));
    else running++;
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

/** A 100-megapixel photo takes most of a gigabyte while it is read. */
const few = lane(2);
/** One that moves takes seconds. Photos don't wait behind it. */
const one = lane(1);

async function run(
  lane: typeof few,
  args: (string | number)[],
  file: Buffer,
): Promise<MadePicture | LeftAlone | null> {
  if (!canShrinkPictures()) return null;
  return lane(() => once(program!, args.map(String), file));
}

function once(path: string, args: string[], file: Buffer): Promise<MadePicture | LeftAlone | null> {
  return new Promise((done) => {
    const child = spawn(path, args, { cwd: '/', env: {}, timeout: TIMEOUT_MS, killSignal: 'SIGKILL' });
    const chunks: Buffer[] = [];
    let size = 0;
    let said = '';
    child.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size > MAX_OUTPUT) child.kill('SIGKILL');
      else chunks.push(d);
    });
    child.stderr.on('data', (d: Buffer) => (said = (said + d.toString('utf8')).slice(0, 200)));
    // It may stop before it has read everything.
    child.stdin.on('error', () => undefined);
    child.stdin.end(file);
    child.on('error', (err) => {
      log.warn('zk-media did not start', { err: err.message });
      done(null);
    });
    child.on('close', (code, signal) => {
      if (code === 0) return done(read(Buffer.concat(chunks)));
      if (code === 3) return done({ left: said.trim() });
      log.warn('zk-media failed', { code, signal, said: said.trim() });
      done(null);
    });
  });
}

/** "width height\n" and the file. */
function read(out: Buffer): MadePicture | null {
  const end = out.subarray(0, 32).indexOf(10);
  const size = /^(\d+) (\d+)$/.exec(out.toString('latin1', 0, Math.max(end, 0)));
  if (!size) return null;
  return { data: out.subarray(end + 1), width: Number(size[1]), height: Number(size[2]) };
}
