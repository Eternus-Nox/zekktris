import { afterEach, expect, it, vi } from 'vitest';
import { RestClient } from '@zekktris/client';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('tells what the server refused, once, before the request fails', async () => {
  let answer: () => Promise<Response>;
  vi.stubGlobal('fetch', () => answer());
  const respond = (status: number, body: unknown) => {
    answer = async () => new Response(JSON.stringify(body), { status });
  };
  const rest = new RestClient({ baseUrl: 'https://example.test/api', getToken: () => 't' });
  const said: unknown[] = [];
  const stop = rest.onRefusal((refusal) => said.push(refusal));
  const edit = () => rest.editMessage('1', '2', 'hello').catch((err: unknown) => said.push('failed', err));

  respond(403, { error: { code: 'FORBIDDEN', message: 'Encrypted now.', details: { reason: 'encrypted' } } });
  await edit();
  expect(said).toEqual([
    expect.objectContaining({ status: 403, details: { reason: 'encrypted' } }),
    'failed',
    said[0],
  ]);

  // No word of the server's: a line that is down, or an answer that is fine.
  said.length = 0;
  answer = () => Promise.reject(new TypeError('Failed to fetch'));
  await edit();
  expect(said).toEqual(['failed', expect.objectContaining({ code: 'NETWORK' })]);
  said.length = 0;
  respond(200, { message: { id: '2' } });
  await edit();
  expect(said).toEqual([]);

  stop();
  respond(403, { error: { code: 'FORBIDDEN', message: 'No' } });
  await edit();
  expect(said[0]).toBe('failed');
});
