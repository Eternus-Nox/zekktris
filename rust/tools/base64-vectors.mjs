// What Buffer.from(text, 'base64') makes of good texts and odd ones, for the
// tests of crates/zk-core/src/js.rs:
//   node rust/tools/base64-vectors.mjs [how many at random] [seed] > rust/crates/zk-core/tests/vectors/base64.json
const [many = '200', seed = '1'] = process.argv.slice(2);
let state = Number(seed);
const random = (below) => (state = (state * 48271) % 2147483647) % below;
const texts = ['', '=', '==', 'YQ==', 'YQ=', 'YQ', 'YWI=', 'YWJj', 'YWJj=', 'Y===', 'YQ==YQ==', '=YQ==', 'YW*J', 'a', 'ab', 'abc', ' Y Q\n=\t=', 'YW-_', 'YW+/', '\u0141\u0141\u0141\u0141', 'YQ\u013dYQ', '\u{1f337}YWJj', 'YWJj\u0000YWJj'];
const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/-_';
const odd = [' ', '\n', '=', '*', '.', '\u00e9', '\u0141', '\u013d', '\u{1f337}', '%'];
for (let n = 0; n < Number(many); n++) {
  const oddities = random(3) ? 0 : 1 + random(4);
  let text = Array.from({ length: random(24) }, () => letters[random(letters.length)]).join('');
  for (let i = 0; i < oddities; i++) {
    const at = random(text.length + 1);
    text = text.slice(0, at) + odd[random(odd.length)] + text.slice(at);
  }
  texts.push(text.toWellFormed());
}
console.log(JSON.stringify(texts.map((text) => [text, Buffer.from(text, 'base64').toString('hex')])));
