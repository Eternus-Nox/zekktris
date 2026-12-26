/**
 * The same request again and again, each time with one thing wrong with it.
 * What comes of that is as much a part of the interface as the right answer:
 * the apps show some of it, and an odd one that is let through is a hole.
 */
import type { Json } from './json';
import type { Request } from './side';

const NOT_IDS = ['0', '1', '01', '-1', 'abc', '1.5', '1e3', '0x10', '%20', '%00', '%F0%9F%8C%B7', '9223372036854775807', '9223372036854775808', '99999999999999999999', '123456789012345678901234'];
const NOT_NUMBERS = ['', 'abc', '-1', '0', '1', '1.5', '1e1', '0x10', '+5', '%205', '5%20', '100', '101', '99999999999', 'null', 'NaN', 'Infinity', '%D9%A3'];
const OTHER_VALUES: Json[] = [null, '', ' ', 'x', 'x'.repeat(5000), 'a\u0000b', '\ud83c', '🌷', 0, -1, 1.5, 1e21, true, false, [], {}, ['x'], '0', '99999999999999999999'];
const nested = (levels: number) => '['.repeat(levels) + ']'.repeat(levels);
/** As they stand in the body: JSON.stringify writes none of them. */
const OTHER_TEXTS = [
  '1e400', '-0', '01', '1.', '1E2', '12345678901234567891', '"\\ud83c\\ud83c"', '"\\udf37\\ud83c"', '"\\uD83C\\uDF37\\u200b"', '"\t"', '"\\x"', "'x'", 'undefined', '[1,]',
  '{"\\ud83c":1,"\\udf37":2}', '{"a":1,"b":3,"a":2}', '{"__proto__":{"x":1}}', '{"2":1,"1":2,"b":3,"a":4}', ...[125, 126, 127, 128, 5000].map(nested),
];
const OTHER_BODIES = ['', ' ', 'null', '[]', '"x"', '1', '{', '{}', '{"a":1}}', '\ufeff{}', '{"__proto__":{"x":1}}'];

export interface Wrong {
  what: string;
  request: Request;
}

export function* shake(request: Request): Generator<Wrong> {
  const { method, path, headers, body } = request;
  const other = (what: string, change: Partial<Request>): Wrong => ({ what, request: { ...request, ...change } });
  const { authorization, ...rest } = headers;
  if (typeof authorization === 'string') {
    yield other('two tokens', { headers: { ...rest, authorization: [authorization, authorization] } });
    const [head, claims, sign] = authorization.replace('Bearer ', '').split('.');
    yield other('no token', { headers: rest });
    for (const wrong of ['', 'Bearer', 'Bearer ', 'Bearer x', 'Bot x', authorization.replace('Bearer', 'bearer'), authorization.replace(' ', '  '), `${authorization}x`, `Bearer ${head}.${claims}.`, `Bearer ${head}.${claims}`, `Bearer ${head}.${claims}A.${sign}`]) {
      yield other(`token ${wrong.replace(/eyJ[\w-]{20,}/g, '…')}`, { headers: { ...rest, authorization: wrong } });
    }
  }
  const [address = '', query] = path.split('?');
  const parts = address.split('/');
  for (const [i, part] of parts.entries()) {
    if (!/^\d{15,20}$/.test(part)) continue;
    for (const wrong of NOT_IDS) yield other(`${wrong} in place of an id`, { path: [parts.with(i, wrong).join('/'), query].filter((x) => x !== undefined).join('?') });
  }
  const pairs = (query ?? '').split('&').filter(Boolean).map((pair) => pair.split('='));
  const withQuery = (changed: string[][]) => ({ path: `${address}?${changed.map((pair) => pair.join('=')).join('&')}` });
  for (const [i, [name = '']] of pairs.entries()) {
    for (const wrong of new Set([...NOT_NUMBERS, ...NOT_IDS])) yield other(`${name}=${wrong}`, withQuery(pairs.with(i, [name, wrong])));
    yield other(`${name} twice`, withQuery([...pairs, [name, '3']]));
    yield other(`${name} without a value`, withQuery(pairs.with(i, [name])));
    yield other(`${name}[]`, withQuery(pairs.with(i, [`${name}[]`, '3'])));
    yield other('no ' + name, withQuery(pairs.toSpliced(i, 1)));
  }
  yield other('something unknown asked for', withQuery([...pairs, ['unknown', '1']]));
  yield other('a slash behind it', { path: [`${address}/`, query].filter((x) => x !== undefined).join('?') });
  yield other('two slashes', { path: path.replace('/v1/', '/v1//') });
  for (const wrong of ['HEAD', 'OPTIONS', 'TRACE', 'PROPFIND']) if (wrong !== method) yield other(wrong, { method: wrong, body: null });
  if (!body || !String(headers['content-type']).startsWith('application/json')) return;

  for (const wrong of OTHER_BODIES) yield other(`body ${wrong}`, { body: Buffer.from(wrong) });
  yield other('not UTF-8', { body: Buffer.from([0x22, 0xff, 0x22]) });
  for (const type of ['text/plain', 'application/json; charset=utf-8', 'application/json; charset=latin1', 'APPLICATION/JSON', 'application/x-www-form-urlencoded']) {
    yield other(type, { headers: { ...headers, 'content-type': type } });
  }
  const { 'content-type': _type, ...untyped } = headers;
  yield other('a body of no type', { headers: untyped });
  yield other('no body', { body: null });
  const good = JSON.parse(body.toString()) as Json;
  for (const wrong of [{}, -1.5, 'x'.repeat(5000)]) {
    // Which is complained about first.
    yield other(`everything ${JSON.stringify(wrong).slice(0, 10)}`, { body: Buffer.from(JSON.stringify(Object.fromEntries(Object.keys(good as object).map((key) => [key, wrong])))) });
  }
  for (const { where, value, text } of changes(good)) {
    yield other(where, { body: Buffer.from(JSON.stringify(value).replace(JSON.stringify(HERE), () => text ?? '')) });
  }
}

/** Stands where a text will. */
const HERE = 'here it goes';

/** One value inside exchanged, or left out, at every depth. */
function* changes(value: Json, at = 'body'): Generator<{ where: string; value: Json; text?: string }> {
  if (Array.isArray(value)) {
    yield { where: `${at}, an entry too many`, value: [...value, ...value] };
    for (const [i, one] of value.entries()) {
      for (const inner of changes(one, `${at}[${i}]`)) yield { ...inner, value: value.with(i, inner.value) };
    }
  } else if (typeof value === 'object' && value !== null) {
    yield { where: `${at}, something unknown in it`, value: { ...value, unknown: 1 } };
    for (const [key, one] of Object.entries(value)) {
      const { [key]: _gone, ...rest } = value;
      yield { where: `no ${at}.${key}`, value: rest };
      for (const inner of changes(one, `${at}.${key}`)) yield { ...inner, value: { ...value, [key]: inner.value } };
    }
  }
  if (at === 'body') return;
  for (const wrong of OTHER_VALUES) yield { where: `${at} = ${JSON.stringify(wrong).slice(0, 30)}`, value: wrong };
  for (const text of OTHER_TEXTS) yield { where: `${at} = ${text.slice(0, 30)} (${text.length})`, value: HERE, text };
}
