/** Pictures made on the spot, so that no test needs an image library. The few
 *  kinds that are hard to write by hand are files in test/fixtures. */
import { crc32, deflateSync } from 'node:zlib';
import { readFileSync } from 'node:fs';

type Colour = readonly [red: number, green: number, blue: number, solid?: number];

export const fixture = (name: string): Buffer => readFileSync(new URL(`../fixtures/${name}`, import.meta.url));

export const asFile = (data: Uint8Array, name: string, type: string): File => new File([new Uint8Array(data)], name, { type });

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, data.length + 8)), data.length + 8);
  return out;
}

/** With an alpha channel if the first pixel has four numbers. */
export function png(width: number, height: number, colour: (x: number, y: number) => Colour = () => [10, 20, 30]): Buffer {
  const per = colour(0, 0).length;
  const rows = Buffer.alloc(height * (1 + width * per));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rows.set(colour(x, y) as readonly number[], y * (1 + width * per) + 1 + x * per);
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, per === 4 ? 6 : 2], 8);
  return Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Something with edges and soft parts, unlike one flat colour. */
export const scene = (x: number, y: number): Colour => [(x * 3) & 255, (y * 5) & 255, (x ^ y) & 255];

/** A GIF of that many frames, each one a hundredth of the 128 greys brighter,
 *  for ever. Every pixel takes one byte: a `clear` (128) comes often enough
 *  that the codes never grow. */
export function gif(width: number, height: number, frames: number, delay = 5): Buffer {
  const head = Buffer.alloc(13);
  head.write('GIF89a', 'latin1');
  head.writeUInt16LE(width, 6);
  head.writeUInt16LE(height, 8);
  head[10] = 0xf6; // 128 colours follow
  const parts = [head, Buffer.from(Array.from({ length: 128 }, (_, i) => [i * 2, i * 2, i * 2]).flat())];
  parts.push(Buffer.from('\x21\xff\x0bNETSCAPE2.0\x03\x01\x00\x00\x00', 'latin1'));
  for (let f = 0; f < frames; f++) {
    const image = Buffer.alloc(19);
    image.set([0x21, 0xf9, 4, 4, delay, 0, 0, 0, 0x2c]);
    image.writeUInt16LE(width, 13);
    image.writeUInt16LE(height, 15);
    image[18] = 7;
    parts.push(image);
    const codes: number[] = [];
    for (let i = 0; i < width * height; i++) {
      if (i % 100 === 0) codes.push(128);
      codes.push((f * 2 + (i % width)) % 128);
    }
    codes.push(129);
    for (let i = 0; i < codes.length; i += 255) {
      const piece = codes.slice(i, i + 255);
      parts.push(Buffer.from([piece.length, ...piece]));
    }
    parts.push(Buffer.from([0]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}
