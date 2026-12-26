// What Node makes of names, for the tests of crates/zk-server/src/names.rs and
// words.rs. In apps/api:
//   node --import @zekktris/tsconfig/run ../../rust/tools/name-vectors.mjs ../../rust/crates/zk-server/tests/vectors/names.json
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const api = (file) => import(pathToFileURL(`${process.cwd()}/src/lib/${file}`).href);
const v = await api('validation.ts');
const { wholeWords } = await api('text.ts');

const all = [];
for (let c = 0; c <= 0x10ffff; c++) if (c < 0xd800 || c > 0xdfff) all.push(String.fromCodePoint(c));

/** The characters for which `is` holds: where each stretch of them begins, and its last. */
function where(is) {
  const ends = [];
  for (const c of all) {
    const at = c.codePointAt(0);
    if (!is(c)) continue;
    if (ends.at(-1) === at - 1) ends[ends.length - 1] = at;
    else ends.push(at, at);
  }
  return ends;
}
const x = wholeWords(['x']);
const characters = {
  unassigned: where((c) => /\p{Cn}/u.test(c)),
  removed: where((c) => v.cleanNameText(`x${c}x`) === 'xx'),
  trimmed: where((c) => v.cleanNameText(`x${c}`) === 'x'),
  shown: where((c) => v.hasVisibleChar(c)),
  part_of_a_word: where((c) => !x.test(`x${c}`)),
  no_emoji: where((c) => v.displayNameSchema.safeParse(`X${c}X`).success),
};

/** Those that are the same but for their case. */
const cased = all.filter((c) => /[\p{Changes_When_Casefolded}\p{Changes_When_Casemapped}]/u.test(c));
const seen = new Set();
const same_letter = [];
for (const c of cased) {
  if (seen.has(c)) continue;
  const like = [...cased.join('').matchAll(new RegExp(c, 'giu'))].map((m) => m[0]);
  for (const l of like) seen.add(l);
  if (like.length > 1) same_letter.push(like.join(''));
}

const plain = createHash('sha256');
for (const c of all) if (!/\p{Cn}/u.test(c)) plain.update(`${v.foldForWordMatch(c)}\n`);

const names = [
  '', ' ', 'a', 'ab', 'A', 'john', '  john  ', 'jo hn', 'Ünal', 'ünal', 'ßa', 'ŉa', 'ǆa', '𐐨𐐨', 'éé', 'e\u0301', '\u0301', '\u0301a', 'a\tb', '\ta', 'a\nb', 'a\r\nb', 'a\u2028b', 'a\u0085b', 'a\u0000b', '\u0000',
  '\u200b', 'a\u200bb', '\u200d', '\u200c\u200c', 'a\u200d', '\u200da', 'نامه\u200cای', '\u0d28\u0d4d\u200d', '\u0d28\u0d4d\u200d ', 'क\u094d\u200d', '👨‍👩‍👧', '❤️', '\ufe0f', 'a\ufe0f', '👍🏽', '🇩🇪', 'x🇩', '©', '1', '①', '#️⃣',
  '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}', '\u{1F3F4}\u{E0067}', '\u{E0067}\u{E007F}', 'a\u{E0067}b', '\u2800', 'a\u2800b', '\u3164', 'a\u3164', '\u115f\u1160', '\uffa0', 'a\u00adb', 'a\u202eb', '\u2066a\u2069', '\ufeffa', '\u00a0a\u00a0', '\u3000a\u3000',
  '\u180ea', 'a\u034fb', '\u17b4\u17b5', 'a'.repeat(2), 'a'.repeat(4), 'a'.repeat(5), 'a'.repeat(32), 'a'.repeat(33), '🌷'.repeat(32), '🌷'.repeat(33), 'a'.repeat(100), 'a'.repeat(101), ' '.repeat(40) + 'a', 'a' + '\u200b'.repeat(200), 'a'.repeat(1024), 'a'.repeat(1025), '\u200b'.repeat(1025), ' '.repeat(1025),
  'a\nb'.repeat(12), 'zoe.b_9', 'Zoe', 'ZOE', 'zoé', 'KELVIN\u212a', '\u0130', 'a..b', '.a', 'a b', ' ab ', 'ﬁne', 'Ｆｕｌｌ', '𝓈𝓉𝓎𝓁ℯ𝒹', 'a\u00adss', '\u1e9e', 'ſ',
];
const other = [null, true, 5, [], ['a'], Array(1025).fill('a'), {}];
const judge = (schema, value) => {
  const { success, data, error } = schema.safeParse(value);
  return success ? { data } : { issues: error.issues.map(({ path, message, code }) => ({ path, message, code })) };
};
const rules = {
  server_name: v.guildNameSchema, display_name: v.displayNameSchema, nickname: v.nicknameSchema, tag: v.tagLabelSchema, username: v.usernameSchema,
  about: v.bioSchema.unwrap(),
};
const judged = Object.fromEntries(Object.entries(rules).map(([name, schema]) => [name, [...names, ...other].map((value) => [value, judge(schema, value)])]));

const england = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
const in_files = [
  null, ...names, '\t\t', 'a\t\r\n\u2028\u2029b', 'a \n b', '\nab\n', 'a\n\u200b\nb', '\u200b\n\u200d', 'ab\u202ec\nd\te\rf', '\ufeff\u2066 ab', 'abcd\u200de', 'abcd\u200d', 'abcd f', 'abcd\u0301\u0301', '    abcdef', '🌷🌷🌷🌷🌷🌷',
  england, `abcd${england}`, `${england}${england}`, `abc${england}`, '👨‍👩‍👧👨‍👩‍👧', '\u2800'.repeat(6) + 'a', '\u0301'.repeat(6) + 'a', `${' '.repeat(99)}b`, `${'a'.repeat(99)} b`, `${'a'.repeat(99)}🌷🌷`, 'ab\n'.repeat(60),
];
const from_a_file = in_files.flatMap((text) => [5, 100].map((most) => [text, most, [v.nameFromFile(text, most, 'Role'), v.textFromFile(text, most)]]));

const lists = [
  ['ass'], ['ass', 'class'], ['straße', 'ß'], ['café'], ['a.b', 'c++', '(x)'], ['two words'], ['привет'], ['σας'], ['k'], ['i'], ['ı'], ['ﬁ'], ['-x-'], ['🌷'], ['e\u0301'], ['x'], ['_'], ['1'], ['aa', 'a'],
];
const texts = [
  '', 'ass', 'ASS', 'Ass!', 'class', 'as\u017f', 'an ass, a class', 'pass', 'ass_', 'ass1', '1ass', 'assé', 'ass\u0301', 'a\u00adss', 'ａｓｓ', '𝐚𝐬𝐬', 'a s s', 'STRASSE', 'STRAẞE', 'Straße', 'ẞ', 'CAFÉ', 'cafe', 'cafe\u0301', 'cafés', 'a.b', 'aXb', 'c++', 'C+++', '(X)', 'f(x)y', 'Two  words', 'TWO WORDS',
  'ПРИВЕТ', 'приветы', 'ΣΑΣ', 'σασ', '\u212a', 'K', 'I', 'İ', 'ı', 'i', 'FI', 'ﬁ', 'ﬁx', '-X-', 'a-x-b', '🌷', 'a🌷b', 'É', 'x', '_x', 'x\u200d', 'x\u200dy', '_', '__', '1', '11', 'aa', 'a', 'aaa', '\u200b', 'a\u3164ss', 'a\uffa0ss',
];
const found = lists.map((words) => {
  const listed = wholeWords(words);
  const first = (text) => {
    const plainly = v.foldForWordMatch(text);
    const m = listed.exec(text) ?? (plainly !== text ? listed.exec(plainly) : null);
    return m && m[1].toLowerCase();
  };
  return [words, texts.map((text) => [text, first(text)])];
});

writeFileSync(process.argv[2], JSON.stringify({ unicode: process.versions.unicode, characters, same_letter, plain: plain.digest('hex'), judged, from_a_file, found }));
