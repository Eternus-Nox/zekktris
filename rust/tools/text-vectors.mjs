// What Node finds in texts: phrases that a server doesn't want, hosts of links, and mentions. For the tests of
// crates/zk-app/src/{words,mentions,automod/links}.rs. In apps/api, with DATABASE_URL, JWT_SECRET, JWT_REFRESH_SECRET and PUBLIC_URL:
//   node --import @zekktris/tsconfig/run ../../rust/tools/text-vectors.mjs ../../rust/crates/zk-app/tests/vectors/texts.json [how many at random] [seed]
import { writeFileSync } from 'node:fs';

const from = (path) => import(new URL(`../../apps/api/src/services/${path}.ts`, import.meta.url).href);
const { countMentions, messageMatchesPatterns } = await from('automod');
const { extractLinks } = await from('automodLinks');
const { parseMentions } = await from('mentions');

const [file, many = '1500', seed = '1'] = process.argv.slice(2);
let state = Number(seed);
const random = (below) => (state = (state * 48271) % 2147483647) % below;
const one = (from) => from[random(from.length)];
const made = (from, most) => Array.from({ length: random(most) }, () => one(from)).join('');

// Letters whose small and capital forms are out of the ordinary, or that take two places in JavaScript.
const letters = [
  '\u00df', '\u1e9e', 'SS', 'ss', '\u017f', 'S', 's', 'K', 'k', '\u212a', '\u212b', '\u00c5', '\u00e5', '\u01c4', '\u01c5', '\u01c6', '\u03c2', '\u03c3', '\u03a3', '\u0130', 'i', 'I', '\u0131', '\ufb00', 'FF', '\u0149',
  '\u00b5', '\u03bc', '\u039c', '\u03a9', '\u2126', '\u03c9', '\u{10428}', '\u{10400}', '\u00e9', '\u00c9', 'e\u0301', '\u01c8', '\u01c9', '\u01c7', '\ufb05', '\ufb06', '\u1fd3', '\u0390', ' ', ' ', '-', '_', '.', 'a', 'A', 'B', '1', '\u0663', '\u{1f337}', '\u0301', '\u200b', '\u00a0',
];
const phrases = [
  ['a BAD word', 'bad'], ['badword', 'bad'], ['get FREE   nitro', 'free nitro'], ['get FREE NITRO now', ' free nitro '], ['I like c++ a lot', 'c++'], ['caf\u00e9teria', 'caf\u00e9'], ['bad', 'bad'], ['bad bad', 'bad bad'], ['xa a a', 'a a'], ['\u00e9bad bad', 'bad'], ['.bad.', '.bad.'], ['a.b', 'a*b'], ['', 'a'],
];
for (let n = 0; n < Number(many); n++) {
  const phrase = one(letters) + made(letters, 3);
  const other = [...phrase].map((c) => (random(2) ? c.toUpperCase() : c.toLowerCase())).join('');
  phrases.push([made(letters, 4) + (random(3) ? one(['', ' ']) + other + one(['', ' ']) : '') + made(letters, 3), phrase]);
}

const pieces = ['a', 'b', 'Z', 'q', '0', '7', '.', '.', '-', '/', ' ', '\n', ':', '?', '#', '_', '\u00e9', '\u00a0', '\ufeff', '\u0085', 'https://', 'http://', 'x.com', 'b.Example/', '/invite/', '/Invite/', '/inv\u0131te/', '.com', '.co', '.c', '.io', '.C0m', 'x', 'www.', 'ab', '..', '\u{1f337}'];
const long = 'a'.repeat(240);
const links = [
  'EVIL.COM:8080/x', '[click](https://evil.com/x)', '(evil.com), evil.com. evil.com!', 'http://192.168.0.1/x', 'https://good.com/?u=evil.com', 'good.com:80/r/evil.com', 'see x.com/abc', 'zekktris.com/INVITE/abc', 'see /invite/abc', 'zekktris.com/invites/abc', 'x.com/a b.org/invite/ c',
  ...[7, 8, 9, 10].map((more) => `${long}${'b'.repeat(more)}.evil.com/invite/`), ...[8, 9, 10].flatMap((more) => [`${long}${'b'.repeat(more)}.com`, `x.${long}${'b'.repeat(more)}.com`]),
];
for (let n = 0; n < Number(many); n++) links.push(made(pieces, 14));

const parts = ['<@12>', '<@!12>', '<@!3>', '<@&34>', '<@&5>', ' @here ', '<@', '<@!', '<@&', '<@&!', '<@!&', '>', '>', '1', '23', '9223372036854775807', '9223372036854775808', '00000000000000000005', '000000000000000000005', '\u0661', '@everyone', '@here', '@Here', '@', 'everyone', 'here', ' ', '\n', '\u00a0', '\u200b', '\ufeff', '\u0085', '.', '_', 'a', '\u00e9', '-', '<'];
const mentions = ['', '@everyone', '@here!', 'a@here', '@everyone_', '@here\u00e9', '<@1><@1><@!1>', '<@&2> <@2>', '<@ 1>', '<@-1>', '<@1', '<@<@1>', '<@1<@2>'];
for (let n = 0; n < Number(many); n++) mentions.push(made(parts, 12));

const sorted = (ids) => ids.sort((a, b) => (a < b ? -1 : 1)).map(String);
const lines = (list) => `[\n${list.map((entry) => JSON.stringify(entry)).join(',\n')}\n]`;
const phrasesFound = phrases.filter(([, phrase]) => phrase.trim()).map(([text, phrase]) => [text, phrase, messageMatchesPatterns(text, [phrase])]);
const linksFound = links.map((text) => {
  const { domains, hasInvitePath } = extractLinks(text);
  return [text, [...domains].sort(), hasInvitePath];
});
const mentionsFound = mentions.map((text) => {
  const { userIds, roleIds, everyone } = parseMentions(text);
  return [text, sorted(userIds), sorted(roleIds), everyone, countMentions(text)];
});
writeFileSync(file, `{"phrases": ${lines(phrasesFound)},\n"links": ${lines(linksFound)},\n"mentions": ${lines(mentionsFound)}}\n`);
process.exit(0);
