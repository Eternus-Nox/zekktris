// How large Node takes pictures to be, whole ones, cut off ones and damaged
// ones, for the tests of crates/zk-server/src/image.rs. From apps/api:
//   node --import @zekktris/tsconfig/run ../../rust/tools/header-vectors.mjs [how many at random] [seed] > ../../rust/crates/zk-server/tests/vectors/headers.json
const api = new URL('../../apps/api/', import.meta.url);
const { readImageHeader } = await import(new URL('src/lib/imageHeader.ts', api).href);

const all = [];
function ask(file) {
  const h = readImageHeader(file);
  all.push([file.toString('base64'), h && [h.format, h.width, h.height, h.frames]]);
}

const bytes = (...parts) => Buffer.concat(parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p))));
const be = (n, size = 4) => { const b = Buffer.alloc(size); b.writeUIntBE(n, 0, size); return b; };
const le = (n, size = 4) => { const b = Buffer.alloc(size); b.writeUIntLE(n, 0, size); return b; };

const chunk = (kind, data) => bytes(be(data.length), kind, data, be(0));
const png = (w, h, ...rest) => bytes('\x89PNG\r\n\x1a\n', chunk('IHDR', bytes(be(w), be(h), [8, 6, 0, 0, 0])), ...rest);
const segment = (marker, data) => bytes([0xff, marker], be(data.length + 2, 2), data);
const sof = (w, h, marker = 0xc0) => segment(marker, bytes([8], be(h, 2), be(w, 2), [3, 1, 0x11, 0]));
const jpeg = (...parts) => bytes([0xff, 0xd8], ...parts, [0xff, 0xda, 0, 2, 1, 2, 3]);
/** Orientation as a camera writes it, in one of the two byte orders. */
const exif = (turn, n, before = 0) => segment(0xe1, bytes('Exif\0\0', n === le ? 'II' : 'MM', n(42, 2), n(8), n(1 + before, 2), ...Array.from({ length: before }, () => bytes(n(0x10f, 2), n(2, 2), n(1), n(0))), bytes(n(0x112, 2), n(3, 2), n(1), n(turn, 2), n(0, 2)), n(0)));
const image = (flags = 0, w = 5, h = 6) => bytes([0x2c, 0, 0, 0, 0], le(w, 2), le(h, 2), [flags], flags & 0x80 ? Buffer.alloc(3 << ((flags & 7) + 1)) : [], [2, 3, 1, 2, 3, 1, 9, 0]);
const gif = (flags, ...rest) => bytes('GIF89a', le(500, 2), le(300, 2), [flags, 0, 0], flags & 0x80 ? Buffer.alloc(3 << ((flags & 7) + 1)) : [], ...rest);
const extension = bytes([0x21, 0xf9, 4, 4, 5, 0, 0, 0]);
const riff = (...chunks) => bytes('RIFF', le(100), 'WEBP', ...chunks);
const piece = (kind, data) => bytes(kind, le(data.length), data, data.length % 2 ? [0] : []);
const vp8x = (w, h) => piece('VP8X', bytes([2, 0, 0, 0], le(w - 1, 3), le(h - 1, 3)));
const ispe = (w, h) => bytes(be(20), 'ispe', be(0), be(w), be(h));
const avif = (...boxes) => bytes(be(24), 'ftypavif', be(0), 'avifmif1', be(200), 'meta', be(0), ...boxes);

/** Its frames are larger than it says it is itself. */
const small = gif(0, extension, image(0x81, 40000, 7), extension, image(0, 9, 30000), [0x3b]);
const samples = [
  png(640, 480, chunk('IDAT', bytes([1, 2, 3])), chunk('IEND', [])),
  png(1, 0xffffffff, chunk('IDAT', [])),
  png(0, 5),
  png(20, 30, chunk('acTL', bytes(be(12), be(0))), chunk('IDAT', [])),
  png(20, 30, chunk('tEXt', bytes('hello')), chunk('acTL', bytes(be(0), be(0)))),
  png(20, 30, chunk('IDAT', []), chunk('acTL', bytes(be(9), be(0)))),
  png(20, 30, be(0xffffffff), 'tEXt'),
  jpeg(sof(800, 600)),
  jpeg(segment(0xe0, bytes('JFIF\0\x01\x01')), sof(800, 600, 0xc2)),
  jpeg(exif(6, le), sof(800, 600)),
  jpeg(exif(8, be, 2), segment(0xdb, Buffer.alloc(65)), sof(800, 600)),
  jpeg(exif(3, be), sof(800, 600)),
  jpeg(exif(9, le), sof(800, 600)),
  jpeg(exif(1, le), exif(5, le), sof(800, 600)),
  jpeg(segment(0xe1, bytes('Exif\0\0II*\0', le(8), le(1000, 2))), sof(800, 600)),
  jpeg(segment(0xe1, bytes('Exif\0\0II*\0', le(0xfffffff0))), sof(800, 600)),
  jpeg(segment(0xe1, bytes('http://ns.adobe.com/xap/1.0/\0')), sof(800, 600)),
  jpeg([0xff, 0xff, 0xff], sof(10, 20).subarray(1)),
  jpeg(segment(0xc4, Buffer.alloc(20)), segment(0xc8, Buffer.alloc(10)), segment(0xcc, Buffer.alloc(10)), sof(7, 8, 0xcf)),
  jpeg(),
  jpeg(sof(0, 5)),
  jpeg([0xff, 0xe0, 0, 0], sof(9, 9)),
  gif(0, image(), [0x3b]),
  gif(0x81, extension, image(), extension, image(0x82), image(), [0x3b]),
  gif(0, image(), [0], image()),
  gif(0, extension, [0x3b]),
  gif(0xf7),
  riff(piece('VP8 ', bytes([0, 0, 0, 0x9d, 1, 0x2a], le(640, 2), le(480 | 0x4000, 2)))),
  riff(piece('VP8L', bytes([0x2f], le((99 | (49 << 14) | (1 << 28)) >>> 0), [0, 0]))),
  riff(vp8x(1000, 2000), piece('ANIM', Buffer.alloc(6)), piece('ANMF', Buffer.alloc(17)), piece('ANMF', Buffer.alloc(16))),
  riff(vp8x(16777216, 1), piece('ALPH', bytes([1, 2, 3])), piece('VP8 ', Buffer.alloc(10))),
  riff(piece('ICCP', Buffer.alloc(20))),
  avif(ispe(512, 512), ispe(3000, 2000), ispe(512, 512)),
  avif(ispe(4, 9), ispe(6, 6), ispe(36, 1)),
  avif(),
  avif(ispe(10, 10), 'ispe', be(0)),
  avif(ispe(0, 10)),
  bytes('BM', le(100), le(0), le(54), le(40), le(33), le(0xffffffce), Buffer.alloc(20)),
  bytes('BM', le(100), le(0), le(54), le(40), le(0x80000000), le(7)),
  bytes('hello world, this is no picture'),
  bytes('RIFF', le(9), 'WAVE', Buffer.alloc(20)),
  bytes('GIF88a', Buffer.alloc(20)),
  small,
  gif(0, image(0, 501, 299), image(0, 0, 0), image(0, 0xffff, 0xffff), [0x3b]),
  bytes(''),
];
for (const file of samples) ask(file);
// Cut off at every byte of some.
for (const file of [samples[3], samples[9], samples[23], samples[29], samples[32], small]) for (let n = 0; n < file.length; n += 3) ask(file.subarray(0, n));

let seed = Number(process.argv[3] ?? 7);
const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
for (let i = 0; i < Number(process.argv[2] ?? 250); i++) {
  let file = Buffer.from(samples[random(samples.length - 1)]);
  for (let times = 1 + random(3); times > 0; times--) file[random(Math.min(file.length, 120))] = [0, 1, 0xff, 0x2c, 0x21, 0xe1, random(256)][random(7)];
  if (!random(3)) file = file.subarray(0, random(file.length));
  ask(file);
}
console.log(`[\n${all.map((v) => JSON.stringify(v)).join(',\n')}\n]`);
