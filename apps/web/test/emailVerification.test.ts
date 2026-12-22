import { describe, expect, it } from 'vitest';
import { ApiError } from '@zekktris/client';
import { isEmailNotVerified, resendFailureText } from '../src/lib/emailVerification';

// Parental Controls offers "Resend verification email" when accepting a
// child's request is refused for an unproven address, with the same rules
// and wording as the iOS and Android apps.

describe('isEmailNotVerified', () => {
  it('is the EMAIL_NOT_VERIFIED code, or an older server’s 403 wording', () => {
    expect(isEmailNotVerified(new ApiError(403, 'EMAIL_NOT_VERIFIED', 'Verify your email address first, then accept the request.'))).toBe(true);
    expect(isEmailNotVerified(new ApiError(403, 'FORBIDDEN', 'Verify your email address first, then accept the request.'))).toBe(true);
  });

  it('is nothing else', () => {
    expect(isEmailNotVerified(new ApiError(400, 'BAD_REQUEST', 'Verify your email address first'))).toBe(false);
    expect(isEmailNotVerified(new ApiError(403, 'FORBIDDEN', 'Minors cannot supervise other accounts'))).toBe(false);
    expect(isEmailNotVerified(new Error('Verify your email'))).toBe(false);
    expect(isEmailNotVerified(null)).toBe(false);
  });
});

describe('resendFailureText', () => {
  it('words a rate limit itself, and otherwise shows the server’s reason', () => {
    expect(resendFailureText(new ApiError(429, 'RATE_LIMITED', 'Too many requests'))).toBe(
      "You've asked for a few emails already. Try again in a few minutes.",
    );
    expect(resendFailureText(new ApiError(400, 'BAD_REQUEST', 'Your email address is already confirmed.'))).toBe(
      'Your email address is already confirmed.',
    );
    expect(resendFailureText(new ApiError(500, 'INTERNAL', '  '))).toBe("Couldn't send the email. Try again later.");
    expect(resendFailureText(new TypeError('Failed to fetch'))).toBe("Couldn't send the email. Try again later.");
  });
});
