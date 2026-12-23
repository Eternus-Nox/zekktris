/**
 * containsListedWord (the identity word filter: usernames, display names,
 * name tags, DM nicknames) has to see a listed word through invisible
 * characters and fullwidth/styled letters, and must keep every match the
 * plain text already had. The DB is stubbed: the filter config and the word
 * list come from the two tables below.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/db', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/db')>();
  const rowsFor = (table: unknown) =>
    table === real.schema.securityConfig
      ? [
          {
            id: 1,
            spamEnabled: false,
            spamMaxMessages: 8,
            spamWindowSeconds: 10,
            spamCooldownSeconds: 600,
            wordFilterEnabled: true,
          },
        ]
      : [
          { word: 'badword', severity: 'blocked' },
          { word: 'meh', severity: 'watch' },
        ];
  const db = {
    select: () => ({
      from: (table: unknown) =>
        Object.assign(Promise.resolve(rowsFor(table)), {
          limit: async () => rowsFor(table),
          orderBy: async () => rowsFor(table),
        }),
    }),
  };
  return { ...real, db };
});

import { containsListedWord } from '../src/services/security';

describe('containsListedWord', () => {
  it('matches the plain word, whole words only, as before', async () => {
    expect(await containsListedWord('BadWord')).toBe('badword');
    expect(await containsListedWord('a badword here')).toBe('badword');
    expect(await containsListedWord('badwordy')).toBeNull();
    expect(await containsListedWord('nice name')).toBeNull();
    expect(await containsListedWord('')).toBeNull();
    expect(await containsListedWord(null)).toBeNull();
  });

  it('sees through invisible characters hidden inside the word', async () => {
    for (const ch of ['\u{AD}', '\u{2062}', '\u{34F}', '\u{200B}', '\u{200C}', '\u{200D}', '\u{FE0F}', '\u{3164}', '\u{E0061}']) {
      expect(await containsListedWord(`bad${ch}word`)).toBe('badword');
    }
  });

  it('sees through fullwidth and styled letters', async () => {
    // "badword" in fullwidth letters, then in mathematical bold.
    expect(await containsListedWord('\u{FF42}\u{FF41}\u{FF44}\u{FF57}\u{FF4F}\u{FF52}\u{FF44}')).toBe('badword');
    expect(
      await containsListedWord('\u{1D41B}\u{1D41A}\u{1D41D}\u{1D430}\u{1D428}\u{1D42B}\u{1D41D}'),
    ).toBe('badword');
  });

  it('covers the watch tier the same way', async () => {
    expect(await containsListedWord('so m\u{AD}eh')).toBe('meh');
  });

  it('keeps a match that only the plain text has', async () => {
    // The soft hyphen ends the word in the raw text; folding glues it on.
    expect(await containsListedWord('badword\u{AD}y')).toBe('badword');
  });

  it('does not invent a match where the folded text is still not the word', async () => {
    expect(await containsListedWord('bad\u{AD}wordy')).toBeNull();
  });
});
