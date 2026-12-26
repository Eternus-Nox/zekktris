// What JavaScript says, for the tests of crates/zk-core/src/{js,json}.rs.
//   node rust/tools/js-vectors.mjs > rust/crates/zk-core/tests/vectors/js.json
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const api = createRequire(fileURLToPath(new URL('../../apps/api/package.json', import.meta.url)));
const { getQueryParams } = await import(pathToFileURL(api.resolve('hono/utils/url')).href);

const numbers = [
  '', ' ', '5', ' 5 ', '\n5\t', '\u00a05\ufeff', '\u00855', '+5', '-5', '--5', '5-', '5.', '.5', '.', '5.5', '1e1', '1E1', '1e+1', '1e-1', '1e', 'e1',
  '1e999', '-1e999', '0x10', '0X1f', '-0x10', '0x', '0xg', '0x+5', '0o17', '0b101', '0b2', 'Infinity', '-Infinity', '+Infinity', 'infinity', 'inf', 'nan', 'NaN',
  '1_000', '1,5', '٣', '５', 'null', '007', '9007199254740993', '99999999999999999999', '0x20000000000001', '1 2', '0.1', '-0', '1e21', '5\u0000', '+', '-',
];
const spaces = [];
for (let c = 0; c <= 0x10ffff; c++) if (/^\s$/u.test(String.fromCodePoint(c))) spaces.push(c);
const texts = ['', 'a b', 'https://é.test/ü?a=1&b=2#c', "-_.!~*'()", '🌷%', '"<>\\^`{|}', '\u0000\u001f\u007f', '\u2028', '+/:;=@,$[]'];
const queries = [
  '', '?', '?a', '?a=', '?a=1', '?a=1&a=2', '?a=1&b=2', '?&&a=1&', '?=1', '?a=1=2', '?a+b=c+d', '?a=%20x%2B+', '?a=%zz', '?a=%E2%9D%A4%zz', '?a=%ff%41', '?a=%41%ff',
  '?a=%C3%A9%2', '?%61=1', '?a[]=1', '?a=1?b=2', '?a=é', '?a=%ED%A0%80', '?a=%00', '?a%=1&b=%', '?a=1&%zz=2', '?a=%C3&a=%A9',
];
const escaped = [
  '', 'a', '%41', 'a%20+b', '%F0%9F%8C%B7', '%', '%4', '%zz', '%ff', '%C3%A9', 'é%C3%A9', 'é%A9', '%C3é', '%C3', '%ED%A0%80', '%00', '%25', '%2541', '%2F%3f', '%4é',
];

const json = [
  '', ' ', 'null', ' null\n', 'nul', 'nulll', 'true', 'false', 'True', 'undefined', 'NaN', 'Infinity', '\ufeff{}', '{}\u0000', '\u00a0{}', '{} {}', '[]]', '[', '{', '"', '"\\', '"\\u12', "'a'",
  '0', '-0', '-', '+1', '01', '-01', '1.', '.5', '1.50', '1e5', '1E+2', '1e-7', '1e', '1e+', '1e999', '-1e999', '123456789012345678901', '0.1', '1e21', '5e-324', '0x10', '1 2', '--1', '1-', '123456789012345680000', '2.2250738585072011e-308', '1.7976931348623159e308', '9007199254740993',
  '"a\\/\\"\\\\\\b\\f\\n\\r\\t"', '"\\x41"', '"\\u0041\\u00e9\\u0000"', '"\\ud83c\\udf37"', '"\\ud83c"', '"\\udf37x"', '"\\ud83c\\ud83c\\udf37"', '"\\ud83c\\u0041"', '"\\ud83cA"', '"\\uD83C\\uDF37"', '"\\u00G0"', '"🌷é"',
  '"a\nb"', '"a\tb"', '"\u007f\u2028"', '"\\u2028"', '[1,]', '[,1]', '[1 2]', '[ 1 , [ ] , { } ]', '[1,[2,[3]]]', '{"a":1,}', '{,}', '{"a"}', '{"a":}', '{a:1}', '{"a" : 1 , "b" : [ ] }', '{"a":1 "b":2}', '{1:2}',
  '{"b":1,"a":2,"b":3}', '{"b":1,"10":2,"9":3,"a":4,"-1":5,"01":6,"1.5":7,"4294967294":8,"4294967295":9,"0":10}', '{"__proto__":{"a":1},"b":2}', '{"":1}', '{"constructor":1,"toString":2}', '{"a":{"2":1,"1":2,"2":3}}',
];
// And pieces put together at random, always the same ones.
let seed = 7;
const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
const pieces = ['{', '}', '[', ']', ',', ':', '"a"', '"b"', '"1"', '0', '-1', '2.5', 'null', 'true', ' ', '{"a":1}', '[1,2]', '"b":', '"a":', '{"b":'];
const value = (deep, least = 0) => {
  const kind = Math.max(least, random(deep ? 7 : 5));
  if (kind < 5) return ['0', '-1.5e3', '"x"', 'null', 'false'][kind];
  const inside = Array.from({ length: random(4) }, () => value(deep - 1));
  return kind === 5 ? `[${inside.join(random(20) ? ', ' : ' ')}]` : `{${inside.map((v) => `"${'ab12'[random(4)]}"${random(30) ? ':' : ''}${v}`).join(',')}}`;
};
// Numbers of every size, in the shortest way and in longer ones.
for (let i = 0; i < 150; i++) {
  const [sign, digits] = [random(2) ? '-' : '', Array.from({ length: 1 + random(22) }, () => random(10)).join('')];
  json.push(`${sign}${1 + random(9)}${digits}`, `${sign}${random(10)}.${digits}`, `${sign}${1 + random(9)}.${digits}e${random(2) ? '-' : ''}${random(320)}`);
}
for (let i = 0; i < 250; i++) json.push(Array.from({ length: 2 + random(6) }, () => pieces[random(pieces.length)]).join(''), value(4, 5 + random(2)));

const decoded = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
};
/** Half a pair of surrogates is no text for Rust. */
const whole = (_, v) => (typeof v === 'string' ? v.toWellFormed() : v);
const again = (s) => {
  try {
    return JSON.stringify(JSON.parse(s, whole));
  } catch {
    return null;
  }
};
const show = (n) => (Object.is(n, -0) ? '0' : String(n));
console.log(JSON.stringify({
  number: numbers.map((s) => [s, show(Number(s))]),
  trimmed: numbers.map((s) => [s, s.trim()]),
  spaces,
  encodeURIComponent: texts.map((s) => [s, encodeURIComponent(s)]),
  decodeURIComponent: escaped.map((s) => [s, decoded(s)]),
  length: [...texts, '😀', '👨‍👩‍👧'].map((s) => [s, s.length]),
  json: [...new Set(json)].map((s) => [s, again(s)]),
  query: queries.map((q) => [q, Object.entries(getQueryParams(`http://a/b${q}`))]),
}, null, 1));
