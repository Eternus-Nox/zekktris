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
  date: z.string().datetime({ abort: true }).regex(/^(?!0000)/, 'Invalid ISO datetime').transform((v) => new Date(v)),
  url: z.string().url(),
  list: z.array(z.string().min(2)).max(2),
  list_or: z.array(choice).max(2, 'too many of them'),
  object: z.object({ a: z.string().max(1), b: z.array(z.object({ c: choice })).max(3).optional() }),
  record: z.record(z.string(), z.unknown()).refine((v) => JSON.stringify(v).length <= 30, 'too large'),
};
const any = [
  null, true, false, 0, 1, -1, 1.5, -1.5, 100, 101, 2147483647, 2147483648, -2147483649, 9007199254740992, 1e20, -1e20, '', 'x', 'xx', 'xxx', 'xxxx', '🌷🌷', '🌷🌷🌷', '5', 'true', [], [1], [1, 2, 3, 4], {}, { a: 1 },
];
const more = {
  date: ['2026-12-23T10:00:00Z', '2026-12-23T10:00:00.1234Z', '2026-12-23T10:00Z', '2026-02-30T10:00:00Z', '2026-12-23T10:00:00+01:00', '0000-01-01T00:00:00Z', '0000', '0001-01-01T00:00:00Z'],
  url: ['https://a.b/c d', ' https://a.b\t', 'javascript:alert(1)', '//x.y', 'http://a b', 'http:x', 'data:,x', 'http://', 'HTTP://EXAMPLE.com', 'https://a.b/\n x', 'mailto:a@b', '/cdn/x', 'https://é.example/ü', 'x:', 'http://[::1', 'http://1.2.3.4.5'],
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
