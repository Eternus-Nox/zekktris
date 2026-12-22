/**
 * Email verification links: the single-use tokens behind /verify-email.
 *
 * Opening one, signed in to its own account, proves the address it was mailed
 * to (users.email_proven_at). Issued at signup, on "Resend verification email",
 * after /change-unverified-email, and with a child's guardian invite to an
 * address whose account hasn't proven it (services/supervision.ts).
 */

import { createHash, randomBytes } from 'crypto';
import { eq } from 'drizzle-orm';
import { db, schema } from '../db';
import { env } from '../env';
import { isReservedEmailDomain } from '../lib/validation';
import { nextSnowflake } from '../snowflake';

/** How long a verification link works. */
export const EMAIL_VERIFICATION_EXPIRY_MS = 24 * 60 * 60_000; // 24h

/** A stored link, ready to mail to the address it was made for. */
export interface EmailVerificationLink {
  verifyUrl: string;
  expiresInMinutes: number;
  /** Already marked verified (verified while the server had no mail), so the
      mail shouldn't read like a signup's. */
  alreadyVerified: boolean;
}

/**
 * Store a single-use verification token for the account and return the link
 * to mail to `email`, or null when there is nothing to prove. Caller is
 * responsible for gating on isEmailConfigured().
 *
 * A token only ever verifies the address it was mailed to. The rows don't
 * record that address, so it's held as a lock-ordered invariant instead: the
 * token is stored only while the account (row-locked) still has `email`, and
 * /change-unverified-email deletes every token in the same transaction that
 * changes the address, under the same lock; /verify-email takes that lock
 * before claiming. Without it a concurrent change could let a link mailed to
 * one inbox verify another address (e.g. BOOTSTRAP_ADMIN_EMAIL). Null if the
 * address changed (or got proven) meanwhile, and for the server's own
 * placeholder addresses (bots, deleted accounts), which receive no mail.
 */
export async function createEmailVerificationLink(
  userId: bigint,
  email: string,
): Promise<EmailVerificationLink | null> {
  if (isReservedEmailDomain(email)) return null;
  const plaintext = randomBytes(32)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const tokenHash = createHash('sha256').update(plaintext).digest('hex');
  const stored = await db.transaction(async (tx) => {
    const [u] = await tx
      .select({
        email: schema.users.email,
        emailVerified: schema.users.emailVerified,
        emailProvenAt: schema.users.emailProvenAt,
      })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .for('update');
    // Due until the address is proven, even on an account already marked
    // verified: one auto-verified while the server had no mail has proven
    // nothing (users.email_proven_at).
    if (!u || u.email !== email || u.emailProvenAt) return null;
    await tx.insert(schema.emailVerifications).values({
      id: nextSnowflake(),
      userId,
      tokenHash,
      expiresAt: new Date(Date.now() + EMAIL_VERIFICATION_EXPIRY_MS),
    });
    return { alreadyVerified: u.emailVerified };
  });
  if (!stored) return null;
  return {
    verifyUrl: `${env.PUBLIC_URL}/verify-email?token=${encodeURIComponent(plaintext)}`,
    expiresInMinutes: Math.floor(EMAIL_VERIFICATION_EXPIRY_MS / 60_000),
    alreadyVerified: stored.alreadyVerified,
  };
}

/**
 * Store a verification token and mail its link to `email`. True when a mail
 * went out; false when there was nothing to send (see
 * createEmailVerificationLink). Mirrors the password-reset flow.
 */
export async function issueEmailVerification(userId: bigint, email: string): Promise<boolean> {
  const link = await createEmailVerificationLink(userId, email);
  if (!link) return false;
  const { sendEmailVerification } = await import('./email');
  await sendEmailVerification({
    to: email,
    verifyUrl: link.verifyUrl,
    expiresInMinutes: link.expiresInMinutes,
    alreadyVerified: link.alreadyVerified,
  });
  return true;
}
