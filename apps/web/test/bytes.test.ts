import { describe, expect, it } from 'vitest';
import { fromBase64, fromUtf8, toBase64, utf8 } from '../src/lib/bytes';

describe('base64', () => {
  it('agrees with RFC 4648, section 10', () => {
    const vectors = { '': '', f: 'Zg==', fo: 'Zm8=', foo: 'Zm9v', foob: 'Zm9vYg==', fooba: 'Zm9vYmE=', foobar: 'Zm9vYmFy' };
    for (const [text, encoded] of Object.entries(vectors)) {
      expect(toBase64(utf8(text))).toBe(encoded);
      expect(fromUtf8(fromBase64(encoded))).toBe(text);
    }
    expect(toBase64(Uint8Array.of(0xfb, 0xff, 0xfe))).toBe('+//+');
  });

  it('keeps every byte, also of a long text', () => {
    const bytes = Uint8Array.from({ length: 100_000 }, (_, i) => (i * 31 + (i >> 8)) & 255);
    expect(fromBase64(toBase64(bytes))).toEqual(bytes);
  });

  it('refuses what no app writes', () => {
    for (const bad of ['Zg', 'Zg=', 'Zg= =', ' Zg==', 'Zg==\n', 'Zm9v=', '-_-_', 'Zm9vZg==Zm9v', '=', 'Zm9vé']) {
      expect(() => fromBase64(bad), JSON.stringify(bad)).toThrow(TypeError);
    }
  });
});

describe('utf-8', () => {
  it('goes both ways, a leading byte order mark included', () => {
    for (const text of ['', 'é', '🌷👨‍👩‍👧', '\u0000', '﻿x']) expect(fromUtf8(utf8(text))).toBe(text);
  });

  it('is not guessed: bytes that are something else throw', () => {
    for (const bytes of [[0xff], [0xc3], [0xe2, 0x82], [0xc0, 0xaf], [0xed, 0xa0, 0x80]]) {
      expect(() => fromUtf8(Uint8Array.from(bytes))).toThrow();
    }
  });
});
