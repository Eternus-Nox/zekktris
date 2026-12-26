import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type E2ee = typeof import('../src/lib/e2ee');

const DM = '1';
const key = (byte: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(byte)));

/** Each tab has the module for itself, and they share what the browser keeps. */
async function tab(): Promise<E2ee> {
  vi.resetModules();
  return import('../src/lib/e2ee');
}

describe('the password of an encrypted chat in two tabs', () => {
  beforeEach(() => {
    const kept = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => kept.get(k) ?? null,
      setItem: (k: string, v: string) => void kept.set(k, v),
      removeItem: (k: string) => void kept.delete(k),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('takes the new one that was typed in the other tab', async () => {
    const [a, b] = [await tab(), await tab()];
    a.saveLocalKey(DM, key(1));
    expect(b.hasLocalKey(DM)).toBe(true);
    a.saveLocalKey(DM, key(2));
    const verifier = await a.computeVerifier(key(2));
    const before = b.getKeyVersion();
    expect(await b.fittingKey(DM, verifier)).toEqual(new Uint8Array(32).fill(2));
    expect(b.getKeyVersion()).toBeGreaterThan(before);
    expect((await tab()).hasLocalKey(DM)).toBe(true);
  });

  it('asks for the new one if only the old one is there', async () => {
    const a = await tab();
    a.saveLocalKey(DM, key(1));
    const verifier = await a.computeVerifier(key(2));
    const before = a.getKeyVersion();
    expect(await a.fittingKey(DM, verifier)).toBeNull();
    expect(a.hasLocalKey(DM)).toBe(false);
    expect(a.getKeyVersion()).toBeGreaterThan(before);
    // Asked again, nothing has changed.
    const after = a.getKeyVersion();
    expect(await a.fittingKey(DM, verifier)).toBeNull();
    expect(a.getKeyVersion()).toBe(after);
    a.saveLocalKey(DM, key(2));
    expect(await a.fittingKey(DM, verifier)).toEqual(new Uint8Array(32).fill(2));
  });

  it('leaves the new one alone in a tab that has not heard of it yet', async () => {
    const [a, b] = [await tab(), await tab()];
    const [old, present] = [await a.computeVerifier(key(1)), await a.computeVerifier(key(2))];
    a.saveLocalKey(DM, key(2));
    expect(await b.fittingKey(DM, old)).toBeNull();
    expect(b.hasLocalKey(DM)).toBe(false);
    expect((await tab()).hasLocalKey(DM)).toBe(true);
    // Now it has.
    expect(await b.fittingKey(DM, present)).toEqual(new Uint8Array(32).fill(2));
    expect(b.hasLocalKey(DM)).toBe(true);
  });

  it('is gone everywhere once encryption is turned off', async () => {
    const a = await tab();
    a.saveLocalKey(DM, key(1));
    a.clearLocalKey(DM);
    expect(a.hasLocalKey(DM)).toBe(false);
    expect((await tab()).hasLocalKey(DM)).toBe(false);
  });
});
