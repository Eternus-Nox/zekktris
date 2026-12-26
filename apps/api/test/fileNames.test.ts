import { describe, expect, it } from 'vitest';
import { sanitizeFilename } from '../src/services/uploads';

describe('sanitizeFilename', () => {
  it('drops the path and what a path or a disk would take for something else', () => {
    expect(sanitizeFilename('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFilename('C:\\Users\\a\\cat.png')).toBe('cat.png');
    expect(sanitizeFilename('a<b>:c|d?.txt')).toBe('a_b_c_d_.txt');
    expect(sanitizeFilename('..hidden')).toBe('_hidden');
    expect(sanitizeFilename('  ')).toBe('untitled');
  });

  it('keeps a name that fits, however it is written', () => {
    for (const name of ['a'.repeat(250) + '.png', '猫'.repeat(83) + '.png', '🐈'.repeat(62) + '.png'])
      expect(sanitizeFilename(name)).toBe(name);
  });

  // Linux refuses names of more than 255 bytes; the upload failed.
  it('cuts a long one to what a disk takes, between two letters and before its kind', () => {
    expect(sanitizeFilename('a'.repeat(400) + '.png')).toBe('a'.repeat(250) + '.png');
    expect(sanitizeFilename('猫'.repeat(100) + '.png')).toBe('猫'.repeat(83) + '.png');
    expect(sanitizeFilename('🐈'.repeat(100) + '.png')).toBe('🐈'.repeat(62) + '.png');
    expect(sanitizeFilename('é'.repeat(200) + '.mov.zke')).toBe('é'.repeat(123) + '.mov.zke');
    expect(sanitizeFilename('a'.repeat(300))).toBe('a'.repeat(254));
    expect(sanitizeFilename('.' + 'a'.repeat(300) + '.' + 'b'.repeat(300))).toHaveLength(254);
  });
});
