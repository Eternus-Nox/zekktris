/**
 * Error codes the clients act on that the shared ErrorCode list (errors.ts)
 * doesn't carry. A route answers with one through codedError, in the same
 * { error: { code, message } } envelope every other error uses, so a client
 * that doesn't know the code still shows the message.
 *
 *   SIGN_IN_TO_VERIFY   401  POST /auth/verify-email with no session: the web
 *                            page sends the user to sign in and back.
 *   WRONG_ACCOUNT       403  POST /auth/verify-email signed in as a different
 *                            account from the link's.
 *   EMAIL_NOT_VERIFIED  403  Accepting a child's guardian request made by
 *                            email before confirming the address: the apps
 *                            offer to resend the verification email.
 */
import type { Context } from 'hono';

export type ClientErrorCode = 'SIGN_IN_TO_VERIFY' | 'WRONG_ACCOUNT' | 'EMAIL_NOT_VERIFIED';

export function codedError(
  c: Context,
  status: 401 | 403,
  code: ClientErrorCode,
  message: string,
): Response {
  return c.json({ error: { code, message } }, status);
}
