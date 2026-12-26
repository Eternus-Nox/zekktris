import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { z } from 'zod';
import { validate } from '../src/lib/validate';
import { errorHandler } from '../src/middleware';

const app = new Hono();
app.onError(errorHandler);
app.post('/', validate('json', z.object({ value: z.unknown() })), (c) => c.json(c.req.valid('json')));

const send = async (body: string) => {
  const answer = await app.request('/', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  return { status: answer.status, body: (await answer.json()) as { value?: unknown; error?: { message: string } } };
};

describe('JSON that apps send', () => {
  it('holds no half characters, whatever an app has cut off', async () => {
    const sent = String.raw`{ "value": ["\ud83c", "a\udf37b", "\ud83c\udf37", { "k\ud83c": { "deep": "\udf37" } }, 1, null, true] }`;
    expect((await send(sent)).body.value).toEqual(['\ufffd', 'a\ufffdb', '🌷', { 'k\ufffd': { deep: '\ufffd' } }, 1, null, true]);
  });

  it('keeps a key that has a meaning in JavaScript, and nothing more comes of it', async () => {
    const { body } = await send('{ "value": { "__proto__": { "admin": true }, "constructor": 1 } }');
    expect(Object.keys(body.value as object)).toEqual(['__proto__', 'constructor']);
    expect(({} as { admin?: boolean }).admin).toBeUndefined();
  });

  it('is not read deeper than the server in Rust reads it', async () => {
    // The body itself is one level.
    const nested = (levels: number) => `{ "value": ${'['.repeat(levels - 1)}${']'.repeat(levels - 1)} }`;
    expect((await send(nested(127))).status).toBe(200);
    for (const levels of [128, 5000]) {
      const { status, body } = await send(nested(levels));
      expect([status, body.error?.message]).toEqual([400, 'Malformed JSON in request body']);
    }
  });

  it('has no more values than anything here needs, for each takes many times its length', async () => {
    const lists = (n: number) => `{ "value": [${Array(n).fill('[]').join()}] }`;
    expect((await send(lists(140_000))).status).toBe(200);
    // Long is something else: a picture in a file is one value.
    expect((await send(`{ "value": "${'x'.repeat(7_000_000)}" }`)).status).toBe(200);
    for (const body of [lists(2_600_000), `{ "value": [${Array(300_001).fill(0).join()}] }`]) {
      const parsed = vi.spyOn(JSON, 'parse');
      const answer = await app.request('/', { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, body });
      expect(parsed).not.toHaveBeenCalled();
      parsed.mockRestore();
      expect([answer.status, await answer.json()]).toEqual([400, { error: { code: 'BAD_REQUEST', message: 'Malformed JSON in request body' } }]);
    }
  });
});
