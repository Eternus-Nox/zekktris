import { describe, it, expect } from 'vitest';
import { readImageHeader } from '../src/lib/imageHeader';
import { fixture, gif, png } from './helpers/pictures';

const box = (type: string, ...inside: Buffer[]) => {
  const data = Buffer.concat(inside);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length + 8);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, data]);
};
const ispe = (width: number, height: number) => {
  const b = Buffer.alloc(12);
  b.writeUInt32BE(width, 4);
  b.writeUInt32BE(height, 8);
  return box('ispe', b);
};

describe('readImageHeader', () => {
  it('knows the kinds of picture browsers show, whatever they are called', () => {
    const still = { width: 300, height: 200, frames: 1 };
    expect(readImageHeader(fixture('flat.jpg'))).toEqual({ format: 'jpeg', ...still });
    expect(readImageHeader(png(300, 200))).toEqual({ format: 'png', ...still });
    expect(readImageHeader(gif(300, 200, 1))).toEqual({ format: 'gif', ...still });
    for (const name of ['flat.webp', 'lossless.webp', 'see-through.webp']) {
      expect(readImageHeader(fixture(name))).toEqual({ format: 'webp', ...still });
    }
  });

  it('gives the size as it is shown: a photo on its side is 40 high, not wide', () => {
    expect(readImageHeader(fixture('sideways.jpg'))).toEqual({ format: 'jpeg', width: 20, height: 40, frames: 1 });
  });

  it('counts the frames of what moves', () => {
    expect(readImageHeader(gif(30, 20, 7))?.frames).toBe(7);
    // The start of an animated PNG: 'acTL' stands before the pixels.
    const still = png(30, 20);
    const at = 33; // after the signature and IHDR
    const control = Buffer.from('\0\0\0\x08acTL\0\0\0\x05\0\0\0\0????', 'latin1');
    expect(readImageHeader(Buffer.concat([still.subarray(0, at), control, still.subarray(at)]))?.frames).toBe(5);
    // An animated WebP: one 'ANMF' for each frame.
    const riff = (type: string, data: Buffer) => {
      const head = Buffer.alloc(8);
      head.write(type, 'latin1');
      head.writeUInt32LE(data.length, 4);
      return Buffer.concat([head, data, Buffer.alloc(data.length % 2)]);
    };
    const canvas = Buffer.from([2, 0, 0, 0, 29, 0, 0, 19, 0, 0]);
    const moving = riff('RIFF', Buffer.concat([
      Buffer.from('WEBP'), riff('VP8X', canvas), riff('ANIM', Buffer.alloc(6)), riff('ANMF', Buffer.alloc(17)), riff('ANMF', Buffer.alloc(20)),
    ]));
    expect(readImageHeader(moving)).toEqual({ format: 'webp', width: 30, height: 20, frames: 2 });
  });

  it('goes by the largest frame of a GIF, for that is what gets decoded', () => {
    const moving = gif(30, 20, 3);
    const second = moving.indexOf(0x2c, moving.indexOf(Buffer.from([0x21, 0xf9]), 1000)); // some way in
    expect(second).toBeGreaterThan(0);
    moving.writeUInt16LE(5000, second + 5);
    moving.writeUInt16LE(10, second + 7);
    expect(readImageHeader(moving)).toEqual({ format: 'gif', width: 5000, height: 20, frames: 3 });
    // Cut off in the middle of what a frame says about itself.
    expect(readImageHeader(moving.subarray(0, second + 8))).toMatchObject({ width: 30, height: 20 });
  });

  it('takes the whole picture from a file that is stored in tiles', () => {
    const heic = Buffer.concat([
      box('ftyp', Buffer.from('heic\0\0\0\0mif1heic')),
      box('meta', Buffer.alloc(4), ispe(512, 512), ispe(4032, 3024), ispe(320, 240)),
    ]);
    expect(readImageHeader(heic)).toEqual({ format: 'avif', width: 4032, height: 3024, frames: 1 });
  });

  it('says nothing about what it can\'t read', () => {
    for (const file of [png(30, 20), fixture('flat.jpg'), fixture('flat.webp')]) {
      for (let n = 0; n < 20; n++) expect(readImageHeader(file.subarray(0, n))).toBeNull();
    }
    // A GIF has said all there is after ten bytes.
    const cut = gif(30, 20, 9).subarray(0, 900);
    for (let n = 0; n < cut.length; n++) expect(readImageHeader(cut.subarray(0, n))?.width ?? 30).toBe(30);
    expect(readImageHeader(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(readImageHeader(png(0, 5))).toBeNull();
    expect(readImageHeader(Buffer.alloc(0))).toBeNull();
  });
});
