/**
 * Confirming the account's email address, as the iOS and Android apps do it
 * (EmailVerification.swift / EmailVerification.kt).
 *
 * Accepting a child's guardian request needs the address proven, so the
 * server refuses it with 403 EMAIL_NOT_VERIFIED until it is, including on an
 * account the server marked verified while it had no mail (that proved
 * nothing). Parental Controls then offers the link: POST
 * /auth/resend-verification mails it, and opening it signed in as this
 * account proves the address.
 */
import { ApiError } from '@zekktris/client';

/** The code a server gives when an action needs a proven email address. */
export const EMAIL_NOT_VERIFIED = 'EMAIL_NOT_VERIFIED';

/**
 * Whether a failed request was refused because the address isn't confirmed.
 * A server that predates the code still says so in its 403 message ("Verify
 * your email address first, then accept the request."), so that counts too,
 * but only on a 403: other answers can mention verifying without being this.
 */
export function isEmailNotVerified(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  if (err.code === EMAIL_NOT_VERIFIED) return true;
  return err.status === 403 && err.message.includes('erify your email');
}

/**
 * What to say when asking for a new link failed. The server's own words,
 * which say why (already confirmed, no mail on this server), except for its
 * bare rate-limit answer, too terse to act on.
 */
export function resendFailureText(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 429) {
      return "You've asked for a few emails already. Try again in a few minutes.";
    }
    const text = err.message.trim();
    if (text) return text;
  }
  return "Couldn't send the email. Try again later.";
}
