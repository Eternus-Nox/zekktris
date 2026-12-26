// What zod says about odd values, for the tests of crates/zk-server/src/rules.rs.
//   node rust/tools/zod-vectors.mjs > rust/crates/zk-server/tests/vectors/zod.json
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const api = createRequire(fileURLToPath(new URL('../../apps/api/package.json', import.meta.url)));
const { z } = await import(pathToFileURL(api.resolve('zod')).href);

const choice = z.enum(['x', 'y']);
/** The one field `v`, as each rule wants it. */
const rules = {
  text: z.string().min(2).max(3),
  trimmed: z.string().trim().min(2).max(3),
  pattern: z.string().max(3).regex(/^x/, 'has to begin with x'),
  maybe_text: z.string().max(3).optional(),
  null_text: z.string().max(3).nullable().optional(),
  flag: z.boolean(),
  choice,
  null_choice: choice.nullable(),
  whole: z.number().int().min(1).max(100),
  positive: z.number().int().positive().max(100),
  int: z.number().int().min(-0x80000000).max(0x7fffffff).positive().nullable().optional(),
  place: z.number().int().min(-0x80000000).max(0x7fffffff).min(1),
  permissions: z
    .union([z.string().regex(/^\d{1,20}$/), z.number().int().nonnegative()])
    .transform((v) => BigInt(v))
    .refine((bits) => bits < 1n << 63n, 'Invalid permissions')
    .transform(String),
  date: z.string().datetime({ abort: true }).regex(/^(?!0000)/, 'Invalid ISO datetime').transform((v) => new Date(v)),
  zoned: z.string().datetime({ offset: true }).transform((v) => new Date(v)),
  url: z.string().url(),
  link: z.string().trim().max(12).url().refine((u) => /^https?:\/\//i.test(u), { message: 'Link URL must use http or https' }),
  picture: z.string().max(12).refine((u) => u.startsWith('/cdn/') || z.url().safeParse(u).success, 'Invalid URL').nullable(),
  about: z.string().transform((s) => s.replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F\u200B-\u200D]/g, '')).pipe(z.string().max(3)).nullable(),
  list: z.array(z.string().min(2)).max(2),
  list_or: z.array(choice).max(2, 'too many of them'),
  some: z
    .unknown()
    .superRefine((v, ctx) => {
      if (Array.isArray(v) && v.length > 2) ctx.addIssue({ code: 'too_big', origin: 'array', maximum: 2, inclusive: true, message: 'Array must contain at most 2 element(s)' });
    })
    .pipe(z.array(choice).min(1).max(2)),
  object: z.object({ a: z.string().max(1), b: z.array(z.object({ c: choice })).max(3).optional() }),
  record: z.record(z.string(), z.unknown()).refine((v) => JSON.stringify(v).length <= 30, 'too large'),
};
const any = [
  null, true, false, 0, 1, -1, 1.5, -1.5, 100, 101, 2147483647, 2147483648, -2147483649, 9007199254740992, 1e20, -1e20, '', 'x', 'xx', 'xxx', 'xxxx', '🌷🌷', '🌷🌷🌷', '5', 'true', [], [1], [1, 2, 3, 4], {}, { a: 1 },
];
const more = {
  date: ['2026-12-23T10:00:00Z', '2026-12-23T10:00:00.1234Z', '2026-12-23T10:00Z', '2026-02-30T10:00:00Z', '2026-12-23T10:00:00+01:00', '0000-01-01T00:00:00Z', '0000', '0001-01-01T00:00:00Z'],
  zoned: ['2026-12-23T10:00:00Z', '2026-12-23T10:00:00+01:00', '2026-12-31T23:30:00.5-23:59', '2026-12-23T10:00:00+24:00', '2026-12-23T10:00:00+01:60', '2026-12-23T10:00:00+0100', '2026-12-23T10:00:00', '2026-12-23T10:00+01:00', '2026-12-23T10:00:00+1:000', '2026-02-29T10:00:00+01:00', '+01:00', '2026-12-23T10:00:00Z+01:00', '2026-12-23T10:00:00é1:00'],
  link: ['https://a.b', ' HTTP://a.b\n', 'ftp://a.b', 'a.b', 'https://a.b/cdefg', 'ftp://a.b/cdefg', 'not an address', 'https://a\t.b', '  ', 'https://a.b\u200b'],
  picture: ['/cdn/', '/cdn/x', '/cdn/\t', '/CDN/x', ' /cdn/x', 'https://a.b', ' https://a.b', 'https://a\t.b', 'https://a.b/cdefg', '/cdn/abcdefgh', 'x:', 'a.b', `/cdn/${'🌷'.repeat(7)}`, `/cdn/${'🌷'.repeat(8)}`, 'javascript:a'],
  about: ['a\u200bbc\u200d', 'a\nb', 'a\rb\0c', '\u200b', 'a\u200bbcd'],
  url: ['https://a.b/c d', ' https://a.b\t', 'javascript:alert(1)', '//x.y', 'http://a b', 'http:x', 'data:,x', 'http://', 'HTTP://EXAMPLE.com', 'https://a.b/\n x', 'mailto:a@b', '/cdn/x', 'https://é.example/ü', 'x:', 'http://[::1', 'http://1.2.3.4.5'],
  permissions: ['0', '007', '12345678901234567890', '123456789012345678901', '9223372036854775807', '9223372036854775808', ' 5', '-1', '1.5', 9223372036854775807],
  some: [['x', 'y'], ['x', 'z'], ['x', 'y', 'x']],
  list: [['xx', 'xx'], ['x', 5], ['x', 'x', 5], [null], [['xx']]],
  list_or: [['x', 'y'], ['x', 'z'], ['x', 'y', 'x']],
  object: [{ a: 'x' }, { a: 'xx', b: [{ c: 'x' }, { c: 'z' }, 5] }, { a: 'x', b: [{}, {}, {}, {}] }, { b: null }, { a: 'x', z: 1 }],
  record: [{ b: 1, a: { z: 1 }, 5: 1, 3: 1 }, { a: 'x'.repeat(50) }, JSON.parse('{"__proto__":{"a":1},"b":2}'), { '': null }],
};
const say = (schema, value) => {
  const { success, data, error } = schema.safeParse(value);
  return success ? { data } : { issues: error.issues.map((i) => ({ path: i.path, message: i.message, code: i.code })) };
};

const vectors = {};
for (const [name, rule] of Object.entries(rules)) {
  const schema = z.object({ v: rule });
  vectors[name] = [{}, ...[...any, ...(more[name] ?? [])].map((v) => ({ v }))].map((body) => [JSON.stringify(body), say(schema, body)]);
}
// How values go together is only looked at when each is of its kind.
const together = z
  .object({ a: choice.optional(), n: z.number().int().optional(), t: z.string().max(3).optional() })
  .refine((v) => Object.keys(v).length > 0, 'At least one')
  .refine((v) => v.t !== 'no', 'never');
// Too large for a number: JSON.parse gives Infinity.
for (const [name, rule] of Object.entries(rules)) {
  for (const n of ['1e400', '-1e400']) vectors[name].push([`{"v":${n}}`, say(z.object({ v: rule }), { v: Number(n) })]);
}
vectors.together = ['{}', '{"zzz":1}', '{"a":"x"}', '{"a":"z"}', '{"n":1.5}', '{"n":1e20}', '{"t":"xxxx"}', '{"t":5}', '{"t":"no"}', '{"t":"no","n":1e20}', '{"t":"no","a":1}', '[]', '"x"', 'null', '5', 'true']
  .map((text) => [text, say(together, JSON.parse(text))]);
console.log(JSON.stringify(vectors, null, 1));
