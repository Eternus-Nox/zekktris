import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isAnotherBuild } from '../src/lib/anotherBuild';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

/** public/sw.js, with `answer` as the server. */
function worker(answer: () => Response) {
  const listeners: Record<string, (e: object) => void> = {};
  const kept = new Map<string, string>();
  const took: string[] = [];
  const caches = {
    open: async () => ({
      addAll: async () => {},
      put: async (key: string, res: Response) => void kept.set(key, await res.text()),
      match: async (key: string) => (kept.has(key) ? new Response(kept.get(key)) : undefined),
    }),
  };
  const self = {
    addEventListener: (type: string, fn: (e: object) => void) => void (listeners[type] = fn),
    skipWaiting: async () => void took.push('over'),
    location: { origin: 'https://zk.test' },
  };
  new Function('self', 'caches', 'fetch', read('../public/sw.js'))(self, caches, async () => answer());
  const dispatch = async (type: string, init: object) => {
    const pending: Promise<unknown>[] = [];
    const add = (p: Promise<unknown>) => void pending.push(p);
    listeners[type]!({ ...init, waitUntil: add, respondWith: add });
    return (await Promise.all(pending))[0];
  };
  const open = async (path: string) => {
    const res = await dispatch('fetch', { request: { method: 'GET', mode: 'navigate', url: `https://zk.test${path}` } });
    return (res as Response).text();
  };
  return { dispatch, open, kept, took };
}
const html = (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });

describe('a new version', () => {
  it('waits until somebody asks for it: the pages of older ones load themselves anew with it', async () => {
    const sw = worker(() => html(''));
    await sw.dispatch('install', {});
    expect(sw.took).toEqual([]);
    await sw.dispatch('message', { data: { type: 'SKIP_WAITING' } });
    expect(sw.took).toEqual(['over']);
  });

  it('is told from the page that is open by the files it is made of', () => {
    const page = (build: string) =>
      read('../index.html').replace(
        '</head>',
        `<script type="module" crossorigin src="/assets/index-${build}.js"></script>
         <link rel="modulepreload" crossorigin href="/assets/react-vendor-Dr4FihiI.js">
         <link rel="stylesheet" crossorigin href="/assets/index-BXRp7KGu.css"></head>`,
      );
    const open = ['/assets/index-one.js', '/assets/react-vendor-Dr4FihiI.js', '/assets/index-BXRp7KGu.css', '/assets/SettingsView-x.js'];
    const has = (file: string) => open.includes(file);
    expect(isAnotherBuild(page('one'), has)).toBe(false);
    expect(isAnotherBuild(page('two'), has)).toBe(true);
    expect(isAnotherBuild('Bad gateway', has)).toBe(true);
  });
});

describe('the page kept for when there is no connection', () => {
  it('is the app, not whatever else an address of the server answered with', async () => {
    let answer = html('the app');
    const sw = worker(() => {
      if (answer.type === 'error') throw new TypeError('offline');
      return answer;
    });
    const opened = async (path: string, res: Response) => {
      answer = res;
      return sw.open(path);
    };
    expect(await opened('/channels/1', html('the app'))).toBe('the app');
    expect(await opened('/channels/1', html('Bad gateway', 502))).toBe('Bad gateway');
    expect(await opened('/site/', html('the website'))).toBe('the website');
    expect(await opened('/desktop/updates/Zekktris.exe', new Response('MZ'))).toBe('MZ');
    expect(await opened('/channels/1', Response.error())).toBe('the app');
  });
});
