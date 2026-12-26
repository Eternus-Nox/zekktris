// What Node reads in forms with files, good ones and odd ones, for the tests of
// crates/zk-server/src/form.rs. From apps/api:
//   node --import @zekktris/tsconfig/run ../../rust/tools/form-vectors.mjs [how many at random] [seed] > ../../rust/crates/zk-server/tests/vectors/forms.json
//
// Left out is what Rust does in another way: one part that has to be mended
// changes how Node reads bare words in the others, base64 inside a part, and a
// comma in the content type, where Node begins a second one.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const api = new URL('../../apps/api/', import.meta.url);
const { Hono } = await import(pathToFileURL(createRequire(new URL('package.json', api)).resolve('hono')).href);
const { multipartCompat } = await import(new URL('src/middleware/multipartCompat.ts', api).href);

const app = new Hono();
app.use(multipartCompat);
app.post('/', async (c) => {
  const fields = [];
  // As parseBody does with anything else.
  if (!c.req.bodyCache.formData) return c.json(fields);
  for (const [name, value] of await c.req.formData()) {
    if (typeof value === 'string') fields.push([name, value]);
    else fields.push([name, value.name, value.type, Buffer.from(await value.arrayBuffer()).toString('latin1')]);
  }
  return c.json(fields);
});
app.onError((err, c) => {
  if (err.status !== 400) throw err;
  return c.json(null);
});

const all = [];
/** `body` is written in characters that stand for bytes. */
async function ask(kind, body) {
  const answer = await app.request('/', { method: 'POST', headers: { 'content-type': kind }, body: Buffer.from(body, 'latin1') });
  all.push([kind, body, await answer.json()]);
}

const KIND = 'multipart/form-data; boundary=b0';
const one = (lines, is = 'x', b = 'b0') => `--${b}\r\n${lines}\r\n\r\n${is}\r\n--${b}--\r\n`;
const field = (rest) => one(`Content-Disposition: form-data; ${rest}`);

for (const rest of [
  'name="file"; filename="a.b"', 'name=file; filename=a.b', 'name=file; filename=a b.png', 'name=files[0]; filename=a.png', 'name="a";', 'name="a"; ', 'name="a"; x', 'name="a"; x y',
  `name="file"; filename="a"; filename*=UTF-8''%C3%BC.png`, `name="file"; filename*=UTF-8''%C3%BC.png; filename="a"`, `name="a"; filename*=utf-8'en'%41`, `name="a"; filename*=UTF-8''%FF`,
  `name="a"; filename*=latin1''x`, `name="a"; filename*=utf-8`, `name="a"; filename*=utf`, `name="a"; filename* =utf-8''x`, `name="a"; filename*= utf-8''x y`, `name="a"; filename*`, `name*=UTF-8''fil%65; filename=x`,
  'name="\xef\xbb\xbft"; filename="\xef\xbb\xbfa"', 'name="\xc3\xbc\xe3\x81\x82\xf0\x9f\x98\x80"', 'name="\xff\xc3"', 'name="\xed\xa0\x80"', 'name="a%22%0d%0A%0a%41"; filename="%22%0D%0a%41"',
  'name=""', 'name=', 'name=;', 'name=""; filename=""', 'name="a"; filename=', 'name="a"; name="b"', 'name="a"; filename="b"; filename="c"', 'size=5; name="a"; x="y z"', 'NAME="a"; FileName="b"',
  'name = "a"', 'name= "a"', 'name=\t"a"', 'name=a ', 'name = a', 'name=a b c', 'name = a b ; filename = c d', 'name="a"b; filename="c"', 'name="a"filename="c"', 'name="a" filename="c"', '; name="a"', '',
  'name="a', 'name=a"b"', 'name=a"', 'name="a"; filename=b"c', 'name=x/y; filename=a(1).png', 'name=a\xc3\xbc; filename=\xc3\xbc.png', 'name="a;b"; filename="; name=c"', `filename="; name=files[0]"; name=files[0]`,
  'name=files[0]; filename="a"b"', 'name=files[0];filename=x;y=z', 'name="a\\"b"', 'filename="a"', 'name=a=b', 'name="a"; =b',
]) await ask(KIND, field(rest));

for (const lines of [
  'Content-Disposition:form-data;name="a"', 'content-disposition \t: form-data; name="a"', ' Content-Disposition: form-data; name="a"', 'CONTENT-DISPOSITION: FORM-DATA; name="a"',
  'Content-Disposition: attachment; name="a"', 'Content-Disposition: form-data name="a"', 'Content-Disposition: form-data;; name="a"', 'Content-Disposition: form-data', 'Content-Disposition: ; name="a"',
  'Content-Disposition: form-data; name="a"\r\nContent-Disposition: form-data; name="b"; filename="c"', 'Content-Disposition: form-data; name="a"; filename="c"\r\nContent-Disposition: form-data; name="b"',
  'X: y', ': x\r\nContent-Disposition: form-data; name="a"', 'X\r\nContent-Disposition: form-data; name="a"', 'X y: z\r\nContent-Disposition: form-data; name="a"', '\xc3\xbc: z\r\nContent-Disposition: form-data; name="a"',
  'Content-Disposition: form-data; name="a"\nX: y', 'Content-Disposition: form-data; name="a"\rX: y', 'Content-Disposition: form-data; name="a"\r\r', 'Content-Disposition: form-data; name="a\r\nb"',
  'Content-Disposition: form-data; name=files[0]; filename=a b.png \r\nContent-Type: image/png\r\nContent-Length: 1', 'Content-Transfer-Encoding: binary\r\nContent-Disposition: form-data; name="a"',
]) await ask(KIND, one(lines));

for (const type of ['image/png', ' IMAGE/PNG; Charset=X  \t', '', '  ', 'image/\tpng', 'image/p\xe9', 'a/b\r\nContent-Type: c/d', 'a/b\r\ncontent-type :'])
  await ask(KIND, one(`Content-Type:${type}\r\nContent-Disposition: form-data; name="a"; filename="b"`));

const [good, next] = [one('Content-Disposition: form-data; name="a"'), 'Content-Disposition: form-data; name="b"\r\n\r\n'];
for (const body of [
  '', '--b0', '--b0--', '--b0--\r\n', '--b0\r\n', '--b0\r\n\r\nx\r\n--b0--', '\r\n--b0--', `hello${good}after`, `--b1\r\n${good}`, `-${good}`, good.slice(0, -2), good.slice(0, -3), good.slice(0, -4), good.slice(0, -5),
  one('Content-Disposition: form-data; name="a"', ''), `--b0\r\nContent-Disposition: form-data; name="a"\r\n\r\n--b0--\r\n`, `--b0\r\nContent-Disposition: form-data; name="a"\r\n\r\n\n--b0--\r\n`,
  one('Content-Disposition: form-data; name="a"', 'xb0y'), one('Content-Disposition: form-data; name="a"', 'x\r\n--b0y'), one('Content-Disposition: form-data; name="a"', 'x\r\n--b1y\r\n-b\r\n--b'),
  one('Content-Disposition: form-data; name="a"', '\r\n\r\n'), one('Content-Disposition: form-data; name="a"', '\xef\xbb\xbfh\xc3\xbc\xff\xe3\x81'), `--b0  \r\n${next}x\r\n--b0--`, `--b0\n${next}x\r\n--b0--`,
  `--b0\r\n${next}x\r\n--b0\r\n${next}y\r\n--b0--${good}`, `--b0\r\n${next}x\r\n--b0-${next}`, `--b0\r\n${next}x\r\n--b0\r\n--b0--`, `--b0\r\n${next}x\r\n\r\n--b0\r\n${next}\r\n\r\n--b0--`, `--b0--b0\r\n${next}x\r\n--b0--`,
]) await ask(KIND, body);

for (const [kind, b] of [
  ['multipart/form-data; boundary="b0"', 'b0'], ['multipart/form-data;BOUNDARY=b0;x=y', 'b0'], ['multipart/form-data; x="; boundary=b1"; boundary=b0', 'b0'], ['multipart/form-data; boundary="a\\"b"', 'a"b'],
  ['multipart/form-data; boundary=b0; boundary=zz', 'b0'], ['multipart/form-data ; boundary=b0 ', 'b0'], ['multipart/form-data; boundary="b0" x; y', 'b0'], ['multipart/form-data; boundary', 'b0'], ['multipart/form-data', 'b0'],
  ['multipart/form-datax; boundary=b0', 'b0'], ['Multipart/Form-Data; boundary=b0', 'b0'], ['MULTIPART/FORM-DATA\t; boundary=b0', 'b0'], ['multipart/form-data; boundary=""', ''], ['multipart/form-data; boundary=""; boundary=b0', 'b0'], ['multipart/form-data; boundary =b0', 'b0'], ['multipart/form-data; boundary=b0\xe9', 'b0\xc3\xa9'], ['multipart/form-data; boundary="b 0"', 'b 0'],
  [`multipart/form-data; boundary=${'-'.repeat(60)}`, '-'.repeat(60)], [`multipart/form-data; boundary=${'a'.repeat(70)}`, 'a'.repeat(70)], [`multipart/form-data; boundary=${'a'.repeat(71)}`, 'a'.repeat(71)],
  ["multipart/form-data; boundary='()+_-./:=?", "'()+_-./:=?"], ['multipart/form-data; boundary="a,b"', 'a,b'], ['multipart/form-data; ; boundary=b0', 'b0'], ['multipart/form-data; =; boundary=b0', 'b0'],
]) await ask(kind, one('Content-Disposition: form-data; name="a"', 'x', b));

// ── And at random ───────────────────────────────────────────────────────────

let seed = Number(process.argv[3] ?? 7);
const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
const pick = (from) => from[random(from.length)];
/** Most of the forms are fine, or there would be little to read. */
let odd = false;
const now_and_then = (what) => (odd && !random(4) ? what : '');

const words = ['a', 'file', 'a.png', 'files%5B0%5D', '-', 'B(1)'];
const quoted_words = [...words, 'x%22y', 'files[0]', 'b=c', '', '\xc3\xbc', 'a;b', 'c d.e', '\xff', ' x '];
function attribute(i, alone) {
  const key = i === 0 ? pick(['name', 'name', 'Name']) : pick(['filename', 'filename', 'filename', 'FileName', 'name', 'x', 'filename*']);
  const quoted = random(3) > 0;
  const value = pick(quoted || (odd && alone) ? quoted_words : words);
  let written = quoted ? `"${value}${now_and_then('"')}"` : value;
  if (key.endsWith('*')) written = odd ? `utf-8''${value}` : `UTF-8''${encodeURIComponent(value)}`;
  return `${now_and_then(' ')}${pick([';', '; ', '; ', ';\t'])}${key}${now_and_then(' ')}=${pick(['', '', ' '])}${written}`;
}
function part(alone) {
  const attributes = Array.from({ length: 1 + random(3) }, (_, i) => attribute(i, alone)).join('');
  const lines = [`${pick(['Content-Disposition', 'Content-Disposition', 'content-disposition'])}:${pick(['', ' ', ' '])}form-data${attributes}${now_and_then(' ')}`];
  if (random(2)) lines.splice(random(2), 0, `Content-Type: ${pick(['image/png', 'text/html; charset=UTF-8', '', 'A/B'])}`);
  const content = Array.from({ length: random(5) }, () => pick(['x', '\r\n', '\r\n--', '--', 'b', '\r\n--b', '\xe3\x81\x82', '\0', '-', '\r', now_and_then('b0')]));
  return `--b0\r\n${lines.join('\r\n')}\r\n\r\n${content.join('')}\r\n`;
}
for (let i = 0; i < Number(process.argv[2] ?? 250); i++) {
  odd = !random(3);
  const count = 1 + random(3);
  let body = Array.from({ length: count }, () => part(count === 1)).join('') + (odd ? pick(['--b0--', '--b0--\r\n', '--b0-', '--b0', '']) : '--b0--\r\n');
  if (!random(5)) {
    const at = random(body.length);
    body = body.slice(0, at) + pick(['', '', '\r', '\n', '\r\n', ' ', ';', '"', '=', '-', 'b0', 'x', ':']) + body.slice(at + random(2));
  }
  await ask(KIND, body);
}
console.log(`[\n${all.map((v) => JSON.stringify(v)).join(',\n')}\n]`);
