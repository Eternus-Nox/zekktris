/**
 * The rule for a NEW encrypted-chat password: the one picked when turning
 * encryption on for a DM. Never applied to a password typed to unlock, which
 * is checked against the conversation's verifier and nothing else, so a
 * conversation whose password was set before this rule (or on an older app)
 * still opens.
 *
 * Why a floor: the key is PBKDF2 of the password with a salt the server keeps
 * next to a verifier of the key, so whoever holds the database can test
 * guesses offline, without the server or the other person. A short password
 * falls to that in minutes.
 */
export const E2EE_PASSWORD_MIN_CHARS = 10;

/** What's wrong with `password` as a new conversation password, or null. */
export function newE2eePasswordProblem(password: string): string | null {
  // Code points, not UTF-16 units: an emoji counts once, not twice.
  if (Array.from(password).length < E2EE_PASSWORD_MIN_CHARS) {
    return `Use at least ${E2EE_PASSWORD_MIN_CHARS} characters.`;
  }
  return null;
}
