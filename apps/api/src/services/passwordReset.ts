/**
 * Password reset: issuing the link, and what completing one takes away.
 *
 * issuePasswordReset mints a single-use token (only its SHA-256 is stored) and
 * mails the plaintext link to the account's address. It is shared by the
 * public POST /auth/forgot-password and the staff "Send password reset" action
 * (Admin → Account Info) so both produce the identical token, expiry and
 * email. Staff never see the link or choose a password — the only thing a
 * staff member can do is make the email go out.
 *
 * Completing the reset (POST /auth/reset-password) rotates the hash, runs
 * clearOnPasswordReset in the same transaction, and revokes every session.
 */

import { createHash, randomBytes } from 'node:crypto';
import { and, eq, isNotNull, isNull, or } from 'drizzle-orm';
import { db, schema } from '../db';
import { env } from '../env';
import { log } from '../log';
import { nextSnowflake } from '../snowflake';
import { cancelEmailChanges } from './accountChanges';
import type { ResetRemovals } from './email';
import { deleteAllPushRegistrations } from './push';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const PASSWORD_RESET_EXPIRY_MS = 60 * 60_000;

export async function issuePasswordReset(user: { id: bigint; email: string }): Promise<void> {
  // URL-safe base64 so the token survives a query string without encoding.
  const plaintext = randomBytes(32)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const tokenHash = createHash('sha256').update(plaintext).digest('hex');

  // A link must only ever work for the address it was mailed to: an old inbox
  // must not reset an account that has moved on, and on a never-verified
  // account the reset also verifies the address (see clearOnPasswordReset).
  // The token is stored only while the account (row-locked) still has
  // `user.email`; whatever changes the address deletes outstanding tokens in
  // that transaction, under the same lock (accountChanges.ts voidMailedLinks),
  // and /auth/reset-password takes that lock before claiming one. Sends
  // nothing if the address changed since the caller read it.
  const stored = await db.transaction(async (tx) => {
    const [u] = await tx
      .select({ email: schema.users.email })
      .from(schema.users)
      .where(eq(schema.users.id, user.id))
      .for('update');
    if (!u || u.email !== user.email) return false;
    await tx.insert(schema.passwordResets).values({
      id: nextSnowflake(),
      userId: user.id,
      tokenHash,
      expiresAt: new Date(Date.now() + PASSWORD_RESET_EXPIRY_MS),
    });
    return true;
  });
  if (!stored) return;

  // The web app's /reset-password page reads the token and submits it to
  // /auth/reset-password.
  const resetUrl = `${env.PUBLIC_URL}/reset-password?token=${encodeURIComponent(plaintext)}`;
  const { sendPasswordResetEmail } = await import('./email');
  await sendPasswordResetEmail({
    to: user.email,
    resetUrl,
    expiresInMinutes: Math.floor(PASSWORD_RESET_EXPIRY_MS / 60_000),
  });
}

/**
 * What a completed reset takes away, run in the transaction that sets the new
 * password. A reset proves control of the inbox, not of any session, and is
 * often done to get someone else out, so beyond the session revoke it ends:
 *
 *  - every push registration (Web Push, APNs, FCM): one added from a stolen
 *    session would keep receiving message previews. The apps register again
 *    when they sign back in.
 *  - pending email changes: one requested with the old password could still
 *    be confirmed, moving the account to an address its requester holds.
 *  - other reset links: one someone else asked for while they had a look into
 *    the inbox would still set a password of theirs for the rest of its hour.
 *    (A password change in the settings leaves them: whoever makes it may not
 *    be the owner, who may have just asked for one.)
 *
 * `reclaim` is for an account whose address was never proven
 * (users.email_proven_at): never verified, or verified only because the
 * server had no mail at signup. Signup doesn't prove the address, so whoever
 * registered it may not own it, and may have set the account up before the
 * owner ever got in: a passkey or 2FA that survives the new password, bots
 * with live tokens, supervision requests in flight. This reset is the first
 * proof of who holds the inbox, so it is treated as the owner reclaiming the
 * account: those go, and the address counts as verified and proven from here
 * on (so a later reset doesn't wipe what the owner sets up next).
 *
 * Active supervision stays, in both directions. The iOS and Android apps never
 * ask anyone to verify, so most such resets are a real family's child or
 * parent who forgot a password, and a reset must not be a child's way out of
 * a guardian (removeLinkBetween refuses the child that). A guardian a
 * squatter set up is left to staff: the squatter's minor birth date is locked
 * on the account too, and only staff can change that.
 *
 * Returns what the reclaim removed, for the notice mailed once it commits
 * (null when this reset was no reclaim).
 */
export async function clearOnPasswordReset(
  tx: Tx,
  userId: bigint,
  opts: { reclaim: boolean },
): Promise<{ removed: ResetRemovals | null }> {
  const now = new Date();
  await deleteAllPushRegistrations(tx, userId);
  await cancelEmailChanges(tx, userId);
  // The one being used is already marked so.
  await tx
    .delete(schema.passwordResets)
    .where(and(eq(schema.passwordResets.userId, userId), isNull(schema.passwordResets.usedAt)));
  if (!opts.reclaim) return { removed: null };

  // Login factors: passkeys, and 2FA with its recovery codes. Whether 2FA was
  // on is read first, for the notice (a setup never confirmed doesn't count).
  const passkeys = await tx
    .delete(schema.webauthnCredentials)
    .where(eq(schema.webauthnCredentials.userId, userId))
    .returning({ id: schema.webauthnCredentials.id });
  await tx.delete(schema.userRecoveryCodes).where(eq(schema.userRecoveryCodes.userId, userId));
  const [before] = await tx
    .select({ totpEnabled: schema.users.totpEnabled })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  await tx
    .update(schema.users)
    .set({
      emailVerified: true,
      emailProvenAt: now,
      totpSecret: null,
      totpEnabled: false,
      totpVerifiedAt: null,
      totpLastStep: null,
      updatedAt: now,
    })
    .where(eq(schema.users.id, userId));

  // Supervision requests nobody has answered yet, both directions. Active
  // links stay (see above). The child's own pending approval requests go only
  // when no guardian is left to answer them; with one, they are the family's
  // ordinary business.
  const invites = await tx
    .delete(schema.parentChildLinks)
    .where(
      and(
        or(
          eq(schema.parentChildLinks.parentId, userId),
          eq(schema.parentChildLinks.childId, userId),
        ),
        eq(schema.parentChildLinks.status, 'pending'),
      ),
    )
    .returning({ parentId: schema.parentChildLinks.parentId });
  const [guardian] = await tx
    .select({ parentId: schema.parentChildLinks.parentId })
    .from(schema.parentChildLinks)
    .where(
      and(
        eq(schema.parentChildLinks.childId, userId),
        eq(schema.parentChildLinks.status, 'active'),
      ),
    )
    .limit(1);
  if (!guardian) {
    await tx
      .delete(schema.childRequests)
      .where(
        and(eq(schema.childRequests.childId, userId), eq(schema.childRequests.status, 'pending')),
      );
  }

  // Bots it owns: the API token, and the event callback, which would keep
  // POSTing guild messages to whoever set it. The owner can mint a new token.
  const bots = await tx
    .update(schema.users)
    .set({ botTokenHash: null, botEventUrl: null, botEventSecret: null, updatedAt: now })
    .where(
      and(
        eq(schema.users.botOwnerId, userId),
        eq(schema.users.isBot, true),
        or(
          isNotNull(schema.users.botTokenHash),
          isNotNull(schema.users.botEventUrl),
          isNotNull(schema.users.botEventSecret),
        ),
      ),
    )
    .returning({ id: schema.users.id });

  return {
    removed: {
      passkeys: passkeys.length,
      twoFactor: before?.totpEnabled ?? false,
      botTokens: bots.length,
      pendingFamilyInvites: invites.length,
    },
  };
}

/**
 * Tell the address a reclaiming reset just verified what that reset removed
 * (sendResetRemovalsNotice), once its transaction has committed. Nothing when
 * nothing was removed or the server can't send mail. Fire-and-forget: the
 * reset is done, and a mail failure must never fail it.
 */
export function notifyResetRemovals(to: string, removed: ResetRemovals): void {
  void (async () => {
    const mail = await import('./email');
    if (!mail.isEmailConfigured() || mail.resetRemovalLines(removed).length === 0) return;
    try {
      await mail.sendResetRemovalsNotice({ to, removed });
    } catch (err) {
      log.warn('password reset: the notice of what it removed failed', mail.mailErrorForLog(err));
    }
  })().catch(() => {
    /* the module failed to load: nothing more to report */
  });
}
