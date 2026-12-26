import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, RestClient } from '@zekktris/client';

/**
 * A scriptable XMLHttpRequest: each test drives the upload and the answer.
 * Only what RestClient's XHR transport touches.
 */
class FakeXHR {
  static instances: FakeXHR[] = [];
  method = '';
  url = '';
  headers: Record<string, string> = {};
  body: unknown = undefined;
  withCredentials = false;
  responseType = '';
  status = 0;
  statusText = '';
  responseText = '';
  responseHeaders = '';
  aborted = false;
  upload: {
    onprogress: ((e: { loaded: number; total: number; lengthComputable: boolean }) => void) | null;
    onload: (() => void) | null;
  } = { onprogress: null, onload: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;

  constructor() {
    FakeXHR.instances.push(this);
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  send(body: unknown) {
    this.body = body;
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
  getAllResponseHeaders() {
    return this.responseHeaders;
  }
  // ── test drivers ──
  progress(loaded: number, total: number) {
    this.upload.onprogress?.({ loaded, total, lengthComputable: true });
  }
  uploaded() {
    this.upload.onload?.();
  }
  respond(status: number, body: unknown, headers = 'Content-Type: application/json\r\nDate: Tue, 08 Dec 2026 18:00:00 GMT') {
    this.status = status;
    this.responseText = body === undefined ? '' : JSON.stringify(body);
    this.responseHeaders = headers;
    this.onload?.();
  }
}

const nextTick = () => new Promise((r) => setTimeout(r, 0));
const photo = () => new File([new Uint8Array(64)], 'a.png', { type: 'image/png' });

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  FakeXHR.instances = [];
  vi.stubGlobal('XMLHttpRequest', FakeXHR);
  // Only the refresh call goes through fetch in these tests.
  fetchSpy = vi.fn(async () => new Response(JSON.stringify({ accessToken: 'fresh' }), { status: 200 }));
  vi.stubGlobal('fetch', fetchSpy);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function client(token = 'old') {
  let current = token;
  return new RestClient({
    baseUrl: 'https://example.test/api',
    getToken: () => current,
    onTokenRefreshed: (t) => {
      current = t;
    },
  });
}

describe('a picture for an event', () => {
  it('goes up as the person who is signed in, and a refusal says why', async () => {
    fetchSpy.mockImplementation(async (_url: string, { headers }: { headers: Record<string, string> }) =>
      headers.Authorization === 'Bearer old'
        ? new Response(JSON.stringify({ url: '/cdn/1/a.png', event: { id: '3' } }), { status: 201 })
        : new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Missing token' } }), { status: 401 }),
    );
    await expect(client().uploadEventImagePrecreate('2', photo())).resolves.toMatchObject({ url: '/cdn/1/a.png' });
    await expect(client().uploadEventImage('2', '3', photo())).resolves.toMatchObject({ event: { id: '3' } });
    const sent = fetchSpy.mock.calls.map(([url, { method, body }]) => [method, url, (body as FormData).get('file')]);
    expect(sent).toEqual([
      ['POST', 'https://example.test/api/guilds/2/event-image-uploads', expect.any(File)],
      ['POST', 'https://example.test/api/guilds/2/events/3/image', expect.any(File)],
    ]);
    fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ error: { code: 'BAD_REQUEST', message: 'That image can’t be read.' } }), { status: 400 }));
    await expect(client().uploadEventImage('2', '3', photo())).rejects.toMatchObject({ status: 400, message: 'That image can’t be read.' });
  });
});

describe('upload progress over XMLHttpRequest', () => {
  it('reports the bytes, then the body being all up, then answers like fetch', async () => {
    const events: string[] = [];
    const p = client().sendMessage(
      '42',
      { content: 'hi', files: [photo()], nonce: 'local-1' },
      {
        onUploadProgress: (loaded, total) => events.push(`${loaded}/${total}`),
        onUploadComplete: () => events.push('complete'),
      },
    );
    await nextTick();
    const xhr = FakeXHR.instances[0]!;
    expect(xhr.method).toBe('POST');
    expect(xhr.url).toBe('https://example.test/api/channels/42/messages');
    expect(xhr.headers.Authorization).toBe('Bearer old');
    // The refresh cookie rides along, as with fetch's credentials: 'include'.
    expect(xhr.withCredentials).toBe(true);
    expect(xhr.body).toBeInstanceOf(FormData);
    xhr.progress(100, 400);
    xhr.progress(400, 400);
    xhr.uploaded();
    xhr.respond(201, { message: { id: '9', nonce: 'local-1' } });
    await expect(p).resolves.toEqual({ message: { id: '9', nonce: 'local-1' } });
    expect(events).toEqual(['100/400', '400/400', 'complete']);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('turns the server’s error envelope into the same ApiError', async () => {
    const p = client().sendMessage('42', { content: '', files: [photo()] }, { onUploadProgress: () => {} });
    await nextTick();
    FakeXHR.instances[0]!.respond(400, {
      error: { code: 'BAD_REQUEST', message: 'Voice message attachment must be an audio file' },
    });
    const err = await p.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 400, code: 'BAD_REQUEST', message: 'Voice message attachment must be an audio file' });
  });

  it('refreshes on a 401 and replays the upload, its progress starting over', async () => {
    const events: string[] = [];
    const p = client().sendMessage(
      '42',
      { content: '', files: [photo()] },
      { onUploadProgress: (loaded, total) => events.push(`${loaded}/${total}`) },
    );
    await nextTick();
    const first = FakeXHR.instances[0]!;
    first.progress(400, 400);
    first.respond(401, { error: { code: 'UNAUTHORIZED', message: 'expired' } });
    await vi.waitFor(() => expect(FakeXHR.instances).toHaveLength(2));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const second = FakeXHR.instances[1]!;
    expect(second.headers.Authorization).toBe('Bearer fresh');
    second.progress(200, 400);
    second.respond(201, { message: { id: '10' } });
    await expect(p).resolves.toEqual({ message: { id: '10' } });
    expect(events).toEqual(['400/400', '0/null', '200/400']);
  });

  it('rejects a cancel with ABORTED, before and during the request', async () => {
    const early = new AbortController();
    early.abort();
    await expect(
      client().sendMessage('42', { content: '', files: [photo()] }, { onUploadProgress: () => {}, signal: early.signal }),
    ).rejects.toMatchObject({ code: 'ABORTED', status: 0 });

    const ctl = new AbortController();
    const p = client().sendMessage('42', { content: '', files: [photo()] }, { onUploadProgress: () => {}, signal: ctl.signal });
    await nextTick();
    const xhr = FakeXHR.instances.at(-1)!;
    xhr.progress(10, 400);
    ctl.abort();
    expect(xhr.aborted).toBe(true);
    await expect(p).rejects.toMatchObject({ code: 'ABORTED' });
  });

  it('reports a dropped connection as NETWORK, like fetch', async () => {
    const p = client().sendMessage('42', { content: '', files: [photo()] }, { onUploadProgress: () => {} });
    await nextTick();
    FakeXHR.instances[0]!.onerror?.();
    await expect(p).rejects.toMatchObject({ code: 'NETWORK', status: 0 });
  });

  it('answers a 204 with no body', async () => {
    const p = client().sendMessage('42', { content: '', files: [photo()] }, { onUploadProgress: () => {} });
    await nextTick();
    FakeXHR.instances[0]!.respond(204, undefined, '');
    await expect(p).resolves.toBeUndefined();
  });

  it('stays on fetch without progress callbacks, and with an injected fetch', async () => {
    // A cancel alone works on fetch.
    fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ message: { id: '1' } }), { status: 201 }));
    const ctl = new AbortController();
    await client().sendMessage('42', { content: '', files: [photo()] }, { signal: ctl.signal });
    expect(FakeXHR.instances).toHaveLength(0);
    expect((fetchSpy.mock.calls[0]![1] as RequestInit).signal).toBe(ctl.signal);

    // Tests and Node inject their fetch: never XHR, progress or not.
    const injected = vi.fn(async () => new Response(JSON.stringify({ message: { id: '2' } }), { status: 201 }));
    const c = new RestClient({ baseUrl: 'https://example.test/api', getToken: () => 't', fetch: injected as typeof fetch });
    await c.sendMessage('42', { content: '', files: [photo()] }, { onUploadProgress: () => {} });
    expect(injected).toHaveBeenCalledTimes(1);
    expect(FakeXHR.instances).toHaveLength(0);
  });

  it('cancels a fetch request too, as ABORTED', async () => {
    fetchSpy.mockImplementation(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }),
    );
    const ctl = new AbortController();
    const p = client().sendMessage('42', { content: 'x' }, { signal: ctl.signal });
    ctl.abort();
    await expect(p).rejects.toMatchObject({ code: 'ABORTED' });
  });
});
