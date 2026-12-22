import { describe, expect, it } from 'vitest';
import { E2EE_PASSWORD_MIN_CHARS, newE2eePasswordProblem } from '../src/lib/e2eeNewPassword';

// A new encrypted-chat password needs at least 10 characters: the server keeps
// the salt and a verifier, so a short one can be guessed offline. (Unlocking
// with an existing password has no such rule; DmSettingsPanel only runs this
// when encryption is being turned on.)
describe('newE2eePasswordProblem', () => {
  it('asks for at least 10 characters', () => {
    expect(E2EE_PASSWORD_MIN_CHARS).toBe(10);
    expect(newE2eePasswordProblem('')).toBe('Use at least 10 characters.');
    expect(newE2eePasswordProblem('abcd')).toBe('Use at least 10 characters.');
    expect(newE2eePasswordProblem('123456789')).toBe('Use at least 10 characters.');
  });

  it('accepts 10 characters or more', () => {
    expect(newE2eePasswordProblem('1234567890')).toBeNull();
    expect(newE2eePasswordProblem('correct horse battery staple')).toBeNull();
  });

  it('counts characters, not UTF-16 units', () => {
    // Five emoji are ten UTF-16 units but five characters.
    expect(newE2eePasswordProblem('\u{1F600}'.repeat(5))).toBe('Use at least 10 characters.');
    expect(newE2eePasswordProblem('\u{1F600}'.repeat(10))).toBeNull();
    expect(newE2eePasswordProblem('pässwörd12')).toBeNull();
  });
});
