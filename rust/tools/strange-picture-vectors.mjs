// What Node says to files that other servers may call pictures, for the test of
// crates/zk-app/src/pictures/check.rs. In apps/api, with DATABASE_URL, JWT_SECRET, JWT_REFRESH_SECRET and PUBLIC_URL:
//   node --import @zekktris/tsconfig/run ../../rust/tools/strange-picture-vectors.mjs ../../rust/crates/zk-app/tests/vectors/strange-pictures.json [how many at random] [seed]
import { readFileSync, writeFileSync } from 'node:fs';

const { checkImage } = await import(new URL('../../apps/api/src/services/mediaProxy.ts', import.meta.url).href);
const [file, many = '700', seed = '1'] = process.argv.slice(2);
let state = Number(seed);
const random = (below) => (state = (state * 48271) % 2147483647) % below;
const one = (from) => from[random(from.length)];

const bytes = (...parts) => Buffer.concat(parts.map((part) => (typeof part === 'string' ? Buffer.from(part, 'latin1') : Buffer.from(part))));
const small = (n, size = 2) => Array.from({ length: size }, (_, i) => Math.floor(n / 256 ** i) % 256);
const large = (n, size = 2) => small(n, size).reverse();
const nothing = (size) => new Array(size).fill(0);

const png = (w, h) => bytes('\x89PNG\r\n\x1a\n', large(13, 4), 'IHDR', large(w, 4), large(h, 4), nothing(9));
const frame = (left, top, w, h, packed = 0, data = [3, 1, 2, 3, 0]) => bytes([0x2c], small(left), small(top), small(w), small(h), [packed], nothing(packed & 0x80 ? 3 << ((packed & 7) + 1) : 0), [2], data);
const gif = (w, h, packed, ...blocks) => bytes(`GIF8${one('79')}a`, small(w), small(h), [packed, 0, 0], nothing(packed & 0x80 ? 3 << ((packed & 7) + 1) : 0), ...blocks);
const more = bytes([0x21, 0xf9, 4, 0, 0, 0, 0, 0]);
const comment = bytes([0x21, 0xfe, 3], 'abc', [2], 'de', [0]);
const lossy = (w, h) => bytes('RIFF', small(30, 4), 'WEBPVP8 ', small(18, 4), [0, 0, 0, 0x9d, 1, 0x2a], small(w), small(h), nothing(4));
const lossless = (w, h) => bytes('RIFF', small(30, 4), 'WEBPVP8L', small(18, 4), [0x2f], small((w - 1) + (h - 1) * 2 ** 14, 4), nothing(8));
const extended = (w, h) => bytes('RIFF', small(30, 4), 'WEBPVP8X', small(10, 4), [0x10, 0, 0, 0], small(w - 1, 3), small(h - 1, 3), nothing(4));
const part = (mark, size) => bytes([0xff, mark], large(size + 2), nothing(size));
const jpeg = (w, h, mark = 0xc0, ...before) => bytes([0xff, 0xd8], ...before, [0xff, mark], large(17), [8], large(h), large(w), [3, ...nothing(9)], [0xff, 0xda]);
const bitmap = (w, h) => bytes(small(40, 4), small(w >>> 0, 4), small((h * 2) >>> 0, 4), nothing(28));
const oldest = (w, h) => bytes(small(12, 4), small(w), small(h * 2), nothing(16));
const ico = (...entries) => {
  let at = 6 + 16 * entries.length;
  const list = entries.map(([listed, data]) => {
    const entry = bytes([listed, listed, 0, 0, 1, 0, 32, 0], small(data.length, 4), small(at, 4));
    at += data.length;
    return entry;
  });
  return bytes([0, 0, 1, 0], small(entries.length), ...list, ...entries.map(([, data]) => data));
};

const sizes = [[1, 1], [300, 200], [8192, 1], [8193, 1], [1, 8193], [8192, 4882], [8192, 4883], [6324, 6324], [6325, 6325], [0, 5], [5, 0], [16383, 16383]];
const files = [
  '', 'a', '<svg xmlns="http://www.w3.org/2000/svg"/>', '<!doctype html>', 'GIF89a', 'GIF88a', 'GIF87a', 'BM', '\xff\xd8\xff', '\xff\xd8', 'RIFF', 'RIFF0000WEBP', 'RIFF0000WEBPVP8 ', 'RIFF0000WAVEVP8 ', '\x89PNG\r\n\x1a\n', '\x89PNG\r\n\x1a', '\0\0\x01\0\x01\0', '\0\0\x01\0\0\0', '\0\0\x02\0\x01\0',
  readFileSync(new URL('../../apps/api/test/fixtures/flat.jpg', import.meta.url)).subarray(0, 700), readFileSync(new URL('../../apps/api/test/fixtures/print.jpg', import.meta.url)).subarray(0, 900),
  ...sizes.flatMap(([w, h]) => [png(w, h), gif(w, h, 0, [0x3b]), lossy(w, h), jpeg(w, h), ico([16, bitmap(w, h)]), ico([16, png(w, h)]), ico([0, oldest(w, h)]), gif(1, 1, 0, frame(0, 0, w, h), [0x3b]), ...(w && h ? [lossless(w, h), extended(w, h)] : [])]),
  png(2 ** 32 - 1, 2 ** 32 - 1), png(2 ** 31, 1), extended(2 ** 24, 1), ico([1, bitmap(-32, -32)]), ico([1, bitmap(-(2 ** 31), 1)]), ico([255, bitmap(1, 1)]), ico([0, bitmap(1, 1)]), ico([16, bitmap(16, 16)], [32, png(9000, 1)]), ico([16, bitmap(16, 16)], [32, png(9000, 9000)]), ico([16, bitmap(16, 16)], [32, 'short']),
  gif(100, 100, 0x80, frame(50, 60, 100, 100), [0x3b]), gif(100, 100, 0x87, more, frame(0, 0, 8193, 1), [0x3b]), gif(100, 100, 0xf3, comment, more, frame(8000, 0, 192, 1, 0x82), frame(8000, 0, 193, 1), [0x3b]), gif(100, 100, 0, [0x3b], frame(0, 0, 9000, 1)), gif(100, 100, 0, [0x00], frame(0, 0, 9000, 1)), gif(1, 1, 0, frame(0, 0, 9000, 9000).subarray(0, 9)), gif(1, 1, 0, frame(0, 0, 9000, 9000).subarray(0, 10)), gif(1, 1, 0, frame(1, 1, 1, 1, 0, [9]), frame(0, 0, 9000, 1)),
  ...[0xc1, 0xc2, 0xc3, 0xc4, 0xc5, 0xc8, 0xcb, 0xcc, 0xcf, 0xd9, 0xda].map((mark) => jpeg(300, 200, mark)), jpeg(300, 200, 0xc0, part(0xe0, 14), part(0xe1, 300), [0xff, 0xff, 0xff], part(0xdb, 65)), jpeg(9000, 200, 0xc2, [0xff, 0x01, 0xff, 0xd0], part(0xfe, 3)), jpeg(300, 200, 0xc0, [0x00]), jpeg(300, 200, 0xc0, part(0xe0, 14).subarray(0, 9)), jpeg(300, 200).subarray(0, 11), jpeg(300, 200).subarray(0, 12), jpeg(300, 200).subarray(0, 13),
].map((one) => bytes(one));

// Each with something wrong in it.
const good = files.filter((one) => checkImage(one).ok);
const odd = [0, 1, 2, 7, 12, 16, 31, 32, 64, 127, 128, 255];
for (let n = 0; n < Number(many); n++) {
  const changed = Buffer.from(one(good));
  for (let i = 0; i <= random(4); i++) changed[random(Math.min(changed.length, 60))] = random(2) ? one(odd) : random(256);
  files.push(random(4) ? changed : changed.subarray(0, random(changed.length)));
}
const said = (one) => {
  const result = checkImage(one);
  return result.ok ? result.contentType : result.reason;
};
writeFileSync(file, `[\n${files.map((one) => JSON.stringify([one.toString('base64'), said(one)])).join(',\n')}\n]\n`);
process.exit(0);
