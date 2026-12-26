import { afterEach, describe, expect, it, vi } from 'vitest';

const token = (sid: string) => `h.${btoa(JSON.stringify({ sub: '1', sid }))}.s`;

function storage(map: Map<string, string>) {
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

/** A page of a tab (`tab` = its sessionStorage) where `sid` is signed in. */
async function load(tab: Map<string, string>, sid: string | null) {
  vi.resetModules();
  vi.stubGlobal('localStorage', storage(new Map(sid ? [['zekktris.accessToken', token(sid)]] : [])));
  vi.stubGlobal('sessionStorage', storage(tab));
  const reload = vi.fn();
  vi.stubGlobal('window', { location: { reload } });
  return { ...(await import('../src/lib/drafts')), reload };
}

describe('what is typed and not sent', () => {
  afterEach(() => void vi.unstubAllGlobals());

  it('is there again after the reload for a new version, once', async () => {
    const tab = new Map<string, string>();
    const page = await load(tab, '5');
    page.writeDraft('1', 'half a sentence');
    page.writeDraft('2', 'gone');
    page.writeDraft('2', '');
    page.reloadWithDrafts();
    expect(page.reload).toHaveBeenCalledOnce();
    const next = await load(tab, '5');
    expect([next.readDraft('1'), next.readDraft('2')]).toEqual(['half a sentence', '']);
    expect(tab.size).toBe(0);
    expect((await load(tab, '5')).readDraft('1')).toBe('');
  });

  it('is for nobody else', async () => {
    for (const sid of ['6', null]) {
      const tab = new Map<string, string>();
      const page = await load(tab, '5');
      page.writeDraft('1', 'half a sentence');
      page.reloadWithDrafts();
      expect((await load(tab, sid)).readDraft('1')).toBe('');
      expect(tab.size).toBe(0);
    }
    const tab = new Map<string, string>();
    const signedOut = await load(tab, null);
    signedOut.writeDraft('1', 'half a sentence');
    signedOut.reloadWithDrafts();
    expect(tab.size).toBe(0);
  });

  it('stops no reload in a browser that keeps nothing', async () => {
    const page = await load(new Map(), '5');
    page.writeDraft('1', 'half a sentence');
    vi.stubGlobal('sessionStorage', { setItem: () => { throw new Error('denied'); } });
    page.reloadWithDrafts();
    expect(page.reload).toHaveBeenCalledOnce();
  });
});
