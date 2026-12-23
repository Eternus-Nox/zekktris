/**
 * Single-line names (display names, server/channel/role names, webhook
 * personas, DM nicknames, name tags) must not be blank or bidi-spoofed, while
 * real text keeps working: emoji sequences, flags, and scripts that need
 * ZWNJ/ZWJ. And the word filter has to see through the same invisible
 * characters. Every invisible character below is written as an escape, never
 * pasted.
 */
import { describe, it, expect } from 'vitest';
import type { ZodTypeAny } from 'zod';
import {
  cleanNameText,
  hasVisibleChar,
  foldForWordMatch,
  displayNameSchema,
  guildNameSchema,
  channelNameSchema,
  roleNameSchema,
  webhookUsernameSchema,
  nicknameSchema,
  tagLabelSchema,
} from '../src/lib/validation';

const accepts = (schema: ZodTypeAny, value: string) => schema.safeParse(value).success;

const FAMILY = '\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}';
const TECHNOLOGIST = '\u{1F468}\u{200D}\u{1F4BB}';
const RED_HEART = '\u{2764}\u{FE0F}';
const THUMBS_MEDIUM = '\u{1F44D}\u{1F3FD}';
const KEYCAP_ONE = '1\u{FE0F}\u{20E3}';
const FLAG_US = '\u{1F1FA}\u{1F1F8}';
const FLAG_SCOTLAND = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}';
const RAINBOW_FLAG = '\u{1F3F3}\u{FE0F}\u{200D}\u{1F308}';
/** "Alireza", written with a ZWNJ between the two parts. */
const PERSIAN_NAME = '\u{639}\u{644}\u{6CC}\u{200C}\u{631}\u{636}\u{627}';
/** "Sri" in Sinhala: the yansaya conjunct needs its ZWJ. */
const SINHALA_SRI = '\u{DC1}\u{DCA}\u{200D}\u{DBB}\u{DD3}';
/** "Mohan" in Malayalam, its final chillu in the older virama + ZWJ spelling. */
const MALAYALAM_MOHAN = '\u{D2E}\u{D4B}\u{D39}\u{D28}\u{D4D}\u{200D}';

const BLANKS = [
  '\u{3164}', // Hangul filler
  '\u{3164}\u{3164}\u{3164}',
  '\u{FFA0}', // halfwidth Hangul filler
  '\u{115F}\u{1160}', // Hangul choseong/jungseong fillers
  '\u{2800}', // blank braille cell
  '\u{200E}', // LRM alone renders as nothing
  '\u{200D}', // a lone joiner
  '\u{200C}\u{200D}',
  '\u{AD}', // soft hyphen
  '\u{301}', // a combining mark with nothing under it
  ' \u{3000} ', // whitespace only
  '\u{E0041}\u{E0042}', // tag characters (hidden text)
];

describe('cleanNameText', () => {
  it('strips bidi marks, embeddings, overrides and isolates', () => {
    expect(cleanNameText('evil\u{202E}gnp.exe')).toBe('evilgnp.exe');
    expect(cleanNameText('a\u{200E}b\u{200F}c\u{61C}d')).toBe('abcd');
    expect(cleanNameText('\u{2066}x\u{2069} \u{202A}y\u{202C}')).toBe('x y');
  });

  it('strips zero-width and other invisible formatting characters', () => {
    for (const ch of ['\u{200B}', '\u{2060}', '\u{2061}', '\u{2062}', '\u{2063}', '\u{2064}', '\u{FEFF}', '\u{180E}', '\u{AD}', '\u{34F}']) {
      expect(cleanNameText(`ab${ch}cd`)).toBe('abcd');
    }
  });

  it('strips the Hangul fillers and the blank braille cell', () => {
    for (const ch of ['\u{115F}', '\u{1160}', '\u{3164}', '\u{FFA0}', '\u{2800}']) {
      expect(cleanNameText(`ab${ch}cd`)).toBe('abcd');
    }
  });

  it('keeps ZWNJ in Persian and ZWJ in Sinhala', () => {
    expect(cleanNameText(PERSIAN_NAME)).toBe(PERSIAN_NAME);
    expect(cleanNameText(SINHALA_SRI)).toBe(SINHALA_SRI);
  });

  it('keeps ideographic variation selectors (a CJK name picks its glyph with one)', () => {
    expect(cleanNameText('\u{845B}\u{E0100}\u{57CE}')).toBe('\u{845B}\u{E0100}\u{57CE}');
  });

  it('keeps emoji sequences whole: ZWJ families, skin tones, keycaps, flags', () => {
    for (const e of [FAMILY, TECHNOLOGIST, RED_HEART, THUMBS_MEDIUM, KEYCAP_ONE, FLAG_US, FLAG_SCOTLAND, RAINBOW_FLAG]) {
      expect(cleanNameText(`gg ${e} gg`)).toBe(`gg ${e} gg`);
    }
  });

  it('drops tag characters that are not part of a flag', () => {
    expect(cleanNameText('Bob\u{E0068}\u{E0069}')).toBe('Bob');
    // A black flag with no cancel tag is not a flag sequence.
    expect(cleanNameText('\u{1F3F4}\u{E0067}\u{E0062}')).toBe('\u{1F3F4}');
  });

  it('strips C0/C1 controls other than tab, newline and CR', () => {
    expect(cleanNameText('a\x00b\x1Bc\x7Fd\x85e\x0Bf\x0Cg')).toBe('abcdefg');
  });

  it('trims whitespace and joiners at the ends, and leaves inner line breaks for the schema', () => {
    expect(cleanNameText('  \u{200D}Bob\u{200C} \n')).toBe('Bob');
    expect(cleanNameText(`gg ${THUMBS_MEDIUM}\u{200D}\u{200D}`)).toBe(`gg ${THUMBS_MEDIUM}`);
    expect(cleanNameText('Bob\nSmith')).toBe('Bob\nSmith');
  });

  it('keeps a final ZWJ that completes a letter after a virama', () => {
    expect(cleanNameText(` ${MALAYALAM_MOHAN} `)).toBe(MALAYALAM_MOHAN);
    expect(cleanNameText(`${MALAYALAM_MOHAN}\u{200D}`)).toBe(MALAYALAM_MOHAN);
  });

  it('runs in linear time on long runs of spaces and joiners', () => {
    // An anchored \s+$ trim backtracks quadratically: this input took ~16s.
    const n = 200_000;
    const started = performance.now();
    expect(cleanNameText(`a${' '.repeat(n)}b`)).toBe(`a${' '.repeat(n)}b`);
    expect(cleanNameText(`a${' \u{200D}'.repeat(n)}b`)).toBe(`a${' \u{200D}'.repeat(n)}b`);
    expect(cleanNameText(`${' \u{200D}'.repeat(n)}b${' \u{200D}'.repeat(n)}`)).toBe('b');
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('hasVisibleChar', () => {
  it('is false for whitespace, joiners, variation selectors, lone marks and tags', () => {
    for (const v of ['', ' ', '\u{200D}', '\u{FE0F}', '\u{301}\u{302}', '\u{E0041}', '\u{3000}']) {
      expect(hasVisibleChar(v)).toBe(false);
    }
  });
  it('is false for uncleaned invisible text too', () => {
    for (const v of BLANKS) expect(hasVisibleChar(v)).toBe(false);
    expect(hasVisibleChar('\u{202E}\u{2066}\u{AD}\x07')).toBe(false);
  });
  it('is true for letters, digits, punctuation and emoji', () => {
    for (const v of ['a', '7', '.', FAMILY, FLAG_US, PERSIAN_NAME]) {
      expect(hasVisibleChar(v)).toBe(true);
    }
  });
});

describe('displayNameSchema', () => {
  it('rejects names that are blank once invisible characters are gone', () => {
    for (const v of BLANKS) expect(accepts(displayNameSchema, v)).toBe(false);
  });

  it('rejects line breaks and tabs inside the name', () => {
    for (const v of ['Bob\nSmith', 'Bob\r\nSmith', 'Bob\rSmith', 'Bob\tSmith', 'Bob\u{2028}Smith', 'Bob\u{2029}Smith']) {
      expect(accepts(displayNameSchema, v)).toBe(false);
    }
  });

  it('trims a pasted trailing newline instead of rejecting it', () => {
    expect(displayNameSchema.parse('bob\n')).toBe('Bob');
  });

  it('strips bidi and invisible characters from an otherwise good name', () => {
    expect(displayNameSchema.parse('\u{202E}bob\u{AD}\u{2062}by')).toBe('Bobby');
    expect(displayNameSchema.parse('Ali\u{3164}ce')).toBe('Alice');
  });

  it('keeps names that need joiners', () => {
    expect(displayNameSchema.parse(PERSIAN_NAME)).toBe(PERSIAN_NAME);
    expect(displayNameSchema.parse(SINHALA_SRI)).toBe(SINHALA_SRI);
    expect(displayNameSchema.parse(MALAYALAM_MOHAN)).toBe(MALAYALAM_MOHAN);
  });

  it('does not require letters', () => {
    expect(displayNameSchema.parse('...')).toBe('...');
    expect(displayNameSchema.parse('42')).toBe('42');
  });

  it('still rejects emoji and still caps the length after cleaning', () => {
    expect(accepts(displayNameSchema, `Bob ${FAMILY}`)).toBe(false);
    expect(accepts(displayNameSchema, FLAG_US)).toBe(false);
    expect(accepts(displayNameSchema, 'a'.repeat(33))).toBe(false);
    // Invisible padding doesn't count toward the 32.
    expect(displayNameSchema.parse(`${'a'.repeat(32)}\u{200B}\u{200B}`)).toBe(`A${'a'.repeat(31)}`);
  });

  it('refuses a huge raw value up front, with the usual message', () => {
    // The clean-up never sees a body-sized string: zod stops at the raw cap.
    const huge = `Bob${'\u{200B}'.repeat(4 * 1024 * 1024)}`;
    const started = performance.now();
    const r = displayNameSchema.safeParse(huge);
    expect(performance.now() - started).toBeLessThan(250);
    expect(r.success).toBe(false);
    expect(r.error?.issues.map((i) => i.message)).toEqual(['Display name must be at most 32 characters']);
    // A paste with a few hundred invisible characters still goes through.
    expect(displayNameSchema.parse(`Bob${'\u{200B}'.repeat(900)}`)).toBe('Bob');
  });
});

describe('server, channel and role names', () => {
  it('accept emoji-only names, sequences and flags included', () => {
    expect(guildNameSchema.parse(`${FAMILY}${FAMILY}`)).toBe(`${FAMILY}${FAMILY}`);
    expect(channelNameSchema.parse(TECHNOLOGIST)).toBe(TECHNOLOGIST);
    expect(channelNameSchema.parse(FLAG_SCOTLAND)).toBe(FLAG_SCOTLAND);
    expect(roleNameSchema.parse(RED_HEART)).toBe(RED_HEART);
    expect(roleNameSchema.parse(KEYCAP_ONE)).toBe(KEYCAP_ONE);
  });

  it('reject blank names', () => {
    for (const schema of [guildNameSchema, channelNameSchema, roleNameSchema]) {
      for (const v of BLANKS) expect(accepts(schema, v)).toBe(false);
    }
  });

  it('reject names with line breaks or tabs', () => {
    for (const schema of [guildNameSchema, channelNameSchema, roleNameSchema]) {
      expect(accepts(schema, 'two\nlines')).toBe(false);
      expect(accepts(schema, 'tab\there')).toBe(false);
    }
  });

  it('strip bidi overrides and keep the rest', () => {
    expect(channelNameSchema.parse('general\u{202E}')).toBe('general');
    expect(guildNameSchema.parse('\u{2067}My Server\u{2069}')).toBe('My Server');
    expect(roleNameSchema.parse('Mods')).toBe('Mods');
  });

  it('keep the minimum length check', () => {
    expect(accepts(guildNameSchema, 'a')).toBe(false);
    expect(accepts(guildNameSchema, 'a\u{200B}')).toBe(false);
    expect(accepts(guildNameSchema, 'ab')).toBe(true);
  });

  it('report an over-long raw value like an over-long name', () => {
    for (const schema of [guildNameSchema, channelNameSchema, roleNameSchema]) {
      const r = schema.safeParse(`ab${' '.repeat(5000)}cd`);
      expect(r.success).toBe(false);
      expect(r.error?.issues.map((i) => i.message)).toEqual([
        'Too big: expected string to have <=100 characters',
      ]);
    }
  });
});

describe('webhookUsernameSchema', () => {
  it('rejects a blank or multi-line persona name', () => {
    expect(accepts(webhookUsernameSchema, '\u{3164}')).toBe(false);
    expect(accepts(webhookUsernameSchema, 'Git\nHub')).toBe(false);
  });
  it('accepts a normal one, emoji included', () => {
    expect(webhookUsernameSchema.parse(' GitHub ')).toBe('GitHub');
    expect(webhookUsernameSchema.parse(`Bot ${RED_HEART}`)).toBe(`Bot ${RED_HEART}`);
  });
});

describe('nicknameSchema and tagLabelSchema', () => {
  it('turn a blank value into an empty string (the routes treat that as "clear")', () => {
    for (const v of BLANKS) {
      expect(nicknameSchema.parse(v)).toBe('');
      expect(tagLabelSchema.parse(v)).toBe('');
    }
  });

  it('strip invisible characters before the length cap', () => {
    expect(tagLabelSchema.parse('G\u{200B}G')).toBe('GG');
    expect(tagLabelSchema.parse('ABCD\u{AD}')).toBe('ABCD');
    expect(accepts(tagLabelSchema, 'ABCDE')).toBe(false);
    expect(nicknameSchema.parse('\u{202E}bestie')).toBe('bestie');
  });

  it('reject line breaks and tabs', () => {
    expect(accepts(nicknameSchema, 'a\nb')).toBe(false);
    expect(accepts(tagLabelSchema, 'a\tb')).toBe(false);
  });

  it('keep emoji in tags', () => {
    expect(tagLabelSchema.parse(THUMBS_MEDIUM)).toBe(THUMBS_MEDIUM);
  });
});

describe('foldForWordMatch', () => {
  it('removes invisible characters hidden inside a word, joiners included', () => {
    for (const ch of ['\u{AD}', '\u{2062}', '\u{34F}', '\u{200B}', '\u{200C}', '\u{200D}', '\u{FE0F}', '\u{3164}', '\u{FFA0}', '\u{2800}', '\u{E0061}', '\u{202E}']) {
      expect(foldForWordMatch(`bad${ch}word`)).toBe('badword');
    }
  });

  it('folds fullwidth letters, styled math letters and ligatures (NFKC)', () => {
    expect(foldForWordMatch('\u{FF42}\u{FF41}\u{FF44}')).toBe('bad');
    expect(foldForWordMatch('\u{1D41B}\u{1D41A}\u{1D41D}')).toBe('bad');
    expect(foldForWordMatch('\u{FB01}ne')).toBe('fine');
  });

  it('leaves ordinary text as it is', () => {
    expect(foldForWordMatch('Hello there, friend')).toBe('Hello there, friend');
    expect(foldForWordMatch('Jos\u{E9}')).toBe('Jos\u{E9}');
  });

  it('lets a whole-word matcher like the filter\u{2019}s see the hidden word', () => {
    const re = /\b(badword)\b/i;
    const hidden = 'bad\u{AD}word';
    expect(re.exec(hidden)).toBeNull();
    expect(re.exec(foldForWordMatch(hidden))?.[1]).toBe('badword');
  });
});
