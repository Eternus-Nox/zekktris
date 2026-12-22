/**
 * Account changes service
 * -----------------------
 * Two flows:
 *
 *   1. Username change — once, then a 90-day cooldown. Service
 *      verifies the password, checks the cooldown, validates the
 *      new username, ensures it isn't taken, and atomically updates
 *      the row + stamps usernameChangedAt.
 *
 *   2. Email change — verification-link flow modeled on the existing
 *      password-reset code path. Two phases:
 *        a. requestEmailChange — verify password, validate new
 *           address, then (detached, like forgot-password) generate a
 *           plaintext token + store SHA-256 hash and mail the
 *           verification link to the NEW address.
 *        b. confirmEmailChange — hash the token from the URL, look
 *           up the row, gate on used_at IS NULL + expires_at > now,
 *           re-check email uniqueness (race protection), atomically
 *           update (the new address counts as verified) + mark used,
 *           then tell the OLD address.
 *
 *      The verification goes to the NEW address (not the old one)
 *      because users often change email BECAUSE they lost access to
 *      the old one. Sending to old would lock them out of the exact
 *      migration we're trying to support.
 */

import { and, eq, isNull, gt, sql } from 'drizzle-orm';
import { createHash, randomBytes } from 'crypto';
import { db, isUniqueViolation, schema } from '../db';
import { env } from '../env';
import { errors } from '../errors';
import { isReservedEmailDomain } from '../lib/validation';
import { log } from '../log';
import { nextSnowflake } from '../snowflake';
import { verifyPassword } from '../auth/passwords';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const USERNAME_COOLDOWN_DAYS = 90;
const EMAIL_CHANGE_TOKEN_BYTES = 32; // 256 bits → URL-safe base64
const EMAIL_CHANGE_EXPIRES_MINUTES = 60;

// ── Username change ────────────────────────────────────────────────────

/**
 * Eligibility check, separated from the change call so the UI can
 * surface the next-eligible-at date without firing a write.
 */
export function usernameCooldownRemainingMs(usernameChangedAt: Date | null): number {
  if (!usernameChangedAt) return 0;
  const now = Date.now();
  const eligibleAt =
    usernameChangedAt.getTime() + USERNAME_COOLDOWN_DAYS * 24 * 60 * 60 * 1000;
  return Math.max(0, eligibleAt - now);
}

export async function changeUsername(args: {
  userId: bigint;
  currentPassword: string;
  /** Already validated + lowercased by the route's zod schema. */
  newUsername: string;
}): Promise<{ user: typeof schema.users.$inferSelect }> {
  const [user] = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.id, args.userId))
    .limit(1);
  if (!user) throw errors.notFound('User not found');

  // Re-verify the password every time. We don't trust an auth cookie
  // alone to authorize identity changes — the chair-jacking attack
  // surface (someone walks up to an unlocked laptop) is bad enough
  // that re-prompting for the password is worth the friction.
  const ok = await verifyPassword(args.currentPassword, user.passwordHash);
  if (!ok) throw errors.forbidden('Wrong password');

  // Cooldown check. Null usernameChangedAt = never changed → always
  // eligible. Otherwise enforce 90 days from the last change.
  const remaining = usernameCooldownRemainingMs(user.usernameChangedAt);
  if (remaining > 0) {
    const days = Math.ceil(remaining / (24 * 60 * 60 * 1000));
    throw errors.badRequest(
      `You can change your username again in ${days} day${days === 1 ? '' : 's'}.`,
    );
  }

  // No-op short-circuit: if the user "changed" to their existing
  // name, don't burn their cooldown for nothing.
  if (args.newUsername === user.username) {
    throw errors.badRequest("That's already your username.");
  }

  // Atomically check-and-update so two concurrent change requests
  // can't both win. The WHERE clause re-asserts the cooldown state
  // we just read; if another tab raced us, the UPDATE returns zero
  // rows and we report the cooldown error.
  const cooldownThreshold = new Date(
    Date.now() - USERNAME_COOLDOWN_DAYS * 24 * 60 * 60 * 1000,
  );
  const [updated] = await db
    .update(schema.users)
    .set({
      username: args.newUsername,
      usernameChangedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.users.id, args.userId),
        // Either never changed OR changed before the cooldown window.
        sql`(${schema.users.usernameChangedAt} IS NULL OR ${schema.users.usernameChangedAt} <= ${cooldownThreshold.toISOString()}::timestamptz)`,
      ),
    )
    .returning();
  if (!updated) {
    // Either the username was taken (unique violation would surface
    // separately — see catch below at the route layer) or the
    // cooldown re-check failed. Both are user-actionable as the
    // same generic error.
    throw errors.badRequest('Username change rejected — try again.');
  }

  return { user: updated };
}

// ── Email change ───────────────────────────────────────────────────────

function generateToken(): { plain: string; hash: string } {
  const buf = randomBytes(EMAIL_CHANGE_TOKEN_BYTES);
  // URL-safe base64 (no padding) so the token can be passed in a
  // GET query string without escaping.
  const plain = buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const hash = createHash('sha256').update(plain).digest('hex');
  return { plain, hash };
}

/** The link the web app's /confirm-email page reads the token from. */
function confirmUrlFor(token: string): string {
  return `${env.PUBLIC_URL.replace(/\/$/, '')}/confirm-email?token=${encodeURIComponent(token)}`;
}

/**
 * Phase 1: user submits desired new email + current password.
 *
 * Only checks that don't depend on other accounts run before the response:
 * the password, "already your email", and a domain that can't receive mail.
 * Whether another account holds the address decides whether a token is
 * stored and a link mailed, and that work (DB writes, an SMTP round trip) is
 * slow, so it runs detached in issueEmailChange, as forgot-password does.
 * Awaiting it made a registered address answer measurably faster than a free
 * one, and an SMTP failure a 500 on the free branch only.
 *
 * `token` is always null: the link is mailed from here, never handed back.
 */
export async function requestEmailChange(args: {
  userId: bigint;
  /** The session asking. Signed out before the link is stored, it gets none. */
  sessionId: bigint;
  currentPassword: string;
  /** Already lowercased + validated by the route's zod schema. */
  newEmail: string;
}): Promise<{ token: null; expiresInMinutes: number; newEmail: string }> {
  const [user] = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.id, args.userId))
    .limit(1);
  if (!user) throw errors.notFound('User not found');

  const ok = await verifyPassword(args.currentPassword, user.passwordHash);
  if (!ok) throw errors.forbidden('Wrong password');

  if (user.email === args.newEmail) {
    throw errors.badRequest("That's already your email.");
  }
  if (isReservedEmailDomain(args.newEmail)) {
    throw errors.badRequest('That email domain can’t receive mail — use a real address.');
  }

  // Not awaited, on purpose: see above. Failures are logged; the user can
  // simply ask again.
  void issueEmailChange(args.userId, args.newEmail, {
    passwordHash: user.passwordHash,
    email: user.email,
    sessionId: args.sessionId,
  }).catch(async (err) => {
    // The error's kind only: an SMTP error message can quote the address.
    const { mailErrorForLog } = await import('./email');
    log.error('email change request background task failed', mailErrorForLog(err));
  });

  return { token: null, expiresInMinutes: EMAIL_CHANGE_EXPIRES_MINUTES, newEmail: args.newEmail };
}

/**
 * The detached half of requestEmailChange. It replaces any outstanding
 * request with a fresh token and mails the link to the NEW address. If
 * another account already has the address it cancels the outstanding request
 * all the same and stops there: the requester was told the same thing either
 * way, and an earlier link of their own that still worked would have told
 * them the address is taken.
 *
 * `checked` is what the request was checked against. If the password or the
 * address has changed since, or the session was signed out, nothing is
 * stored: each of those cancels the changes asked for before
 * (cancelEmailChanges), and this one would slip in behind it. Exported for
 * tests.
 */
export async function issueEmailChange(
  userId: bigint,
  newEmail: string,
  checked?: { passwordHash: string; email: string; sessionId: bigint },
): Promise<void> {
  const { isEmailConfigured, sendEmailChangeVerification } = await import('./email');
  if (!isEmailConfigured()) return;

  const { plain, hash } = generateToken();
  const stored = await db.transaction(async (tx) => {
    // One request at a time per user, so two quick submits can't both slip
    // past the invalidation below and leave two live tokens.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${'email-change:' + userId.toString()}, 0))`,
    );
    const [account] = await tx
      .select({ passwordHash: schema.users.passwordHash, email: schema.users.email })
      .from(schema.users)
      .where(and(eq(schema.users.id, userId), isNull(schema.users.deletedAt)))
      .for('update');
    if (!account) return false;
    if (checked) {
      if (account.passwordHash !== checked.passwordHash || account.email !== checked.email) {
        return false;
      }
      const [session] = await tx
        .select({ revokedAt: schema.sessions.revokedAt })
        .from(schema.sessions)
        .where(eq(schema.sessions.id, checked.sessionId))
        .limit(1);
      if (!session || session.revokedAt !== null) return false;
    }
    // One live link at a time, or a user could hold several, each to another
    // address.
    await cancelEmailChanges(tx, userId);
    const [taken] = await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.email, newEmail))
      .limit(1);
    if (taken) return false;
    await tx.insert(schema.emailChangeRequests).values({
      id: nextSnowflake(),
      userId,
      tokenHash: hash,
      newEmail,
      expiresAt: new Date(Date.now() + EMAIL_CHANGE_EXPIRES_MINUTES * 60 * 1000),
    });
    return true;
  });
  if (!stored) return;

  await sendEmailChangeVerification({
    to: newEmail,
    confirmUrl: confirmUrlFor(plain),
    expiresInMinutes: EMAIL_CHANGE_EXPIRES_MINUTES,
  });
}

/**
 * Phase 2: user clicks the verification link. Token from the URL
 * gets SHA-256 hashed, we look up the unused row, gate on expiry,
 * re-check that the target email is still free, then apply the
 * update and tell the address it replaced.
 *
 * Returns the userId so the route can dispatch a USER_UPDATE
 * gateway event (other sessions see the new email immediately).
 */
export async function confirmEmailChange(plainToken: string): Promise<{
  userId: bigint;
  newEmail: string;
}> {
  if (!plainToken || plainToken.length < 8 || plainToken.length > 200) {
    throw errors.badRequest('Invalid verification token.');
  }
  const hash = createHash('sha256').update(plainToken).digest('hex');

  const [row] = await db
    .select()
    .from(schema.emailChangeRequests)
    .where(
      and(
        eq(schema.emailChangeRequests.tokenHash, hash),
        isNull(schema.emailChangeRequests.usedAt),
        gt(schema.emailChangeRequests.expiresAt, new Date()),
      ),
    )
    .limit(1);
  if (!row) {
    throw errors.badRequest('Verification link is invalid or expired.');
  }

  // Race re-check: someone else may have grabbed the target email
  // in the gap between request and confirm. We don't want to
  // collide on the users.email unique index — explicit check
  // produces a clearer error than letting the DB constraint fire.
  const [conflict] = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(
      and(
        eq(schema.users.email, row.newEmail),
        // Allow the SAME user (idempotent re-confirm in same
        // browser tab race) — only fail on a DIFFERENT user.
        sql`${schema.users.id} <> ${row.userId}`,
      ),
    )
    .limit(1);
  if (conflict) {
    throw errors.badRequest('That email was claimed by another account.');
  }

  // Consume the token and apply the change in ONE transaction. The consume is
  // a compare-and-swap (usedAt IS NULL) so two concurrent confirms of the same
  // token can't both apply it — the loser matches 0 rows and returns the
  // idempotent success without re-applying. A concurrent cross-user collision
  // on the target email (two users each pending a change to the same address,
  // confirming at once) surfaces as the clean 400 below instead of a raw
  // Postgres 23505 → 500.
  const replaced = await db.transaction(async (tx) => {
    // The account row first, then its links: the order everything that
    // touches both takes them in (voidMailedLinks). Read under the lock, this
    // is the address being replaced, for the notice after commit.
    const [before] = await tx
      .select({ email: schema.users.email })
      .from(schema.users)
      .where(eq(schema.users.id, row.userId))
      .for('update');
    const consumed = await tx
      .update(schema.emailChangeRequests)
      .set({ usedAt: new Date() })
      .where(
        and(
          eq(schema.emailChangeRequests.id, row.id),
          isNull(schema.emailChangeRequests.usedAt),
        ),
      )
      .returning({ id: schema.emailChangeRequests.id });
    if (consumed.length === 0) {
      // Loser of a double-click / retry: the winner already applied the
      // identical change (and sent the notice). Nothing more to do.
      if (before?.email === row.newEmail) return null;
      // Cancelled since the read above: by a newer request, a password reset
      // or a change staff made.
      throw errors.badRequest('Verification link is invalid or expired.');
    }

    // The link was opened from the new address's inbox, which proves it: the
    // account is verified and proven from here on, even if the old address
    // never was. Left unproven, a later reset from that inbox would count as
    // its first proof and reclaim the account (clearOnPasswordReset), removing
    // its 2FA and passkeys: a change made with a stolen password and session
    // would end in a takeover that no second factor stops.
    try {
      const now = new Date();
      await tx
        .update(schema.users)
        .set({ email: row.newEmail, emailVerified: true, emailProvenAt: now, updatedAt: now })
        .where(eq(schema.users.id, row.userId));
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw errors.badRequest('That email was claimed by another account.');
      }
      throw err;
    }
    await voidMailedLinks(tx, row.userId);
    const { dropGuardianInvitesTo } = await import('./supervision');
    await dropGuardianInvitesTo(tx, row.userId);
    return before?.email ?? null;
  });

  if (replaced && replaced !== row.newEmail) notifyReplacedAddress(replaced, row.newEmail);

  return { userId: row.userId, newEmail: row.newEmail };
}

/**
 * Void the links mailed for an account that nobody has opened yet: password
 * resets, address verifications and pending address changes. Run by everything
 * that changes the account's address (confirmEmailChange, the staff change,
 * /auth/change-unverified-email), in that transaction, once the account row is
 * locked.
 *
 * A reset link works for an hour. Without this, one asked for from the old
 * inbox shortly before the change still set a new password on the account at
 * its new address, though shutting that inbox out can be the point of the
 * change. And a change an intruder asked for with a stolen password could
 * still be confirmed after staff had moved the account to its owner's new
 * address. The routes that open such links lock the account row before the
 * link, so one racing the change either comes first or finds the link gone.
 */
export async function voidMailedLinks(tx: Tx, userId: bigint): Promise<void> {
  await tx
    .delete(schema.passwordResets)
    .where(and(eq(schema.passwordResets.userId, userId), isNull(schema.passwordResets.usedAt)));
  await tx
    .delete(schema.emailVerifications)
    .where(
      and(eq(schema.emailVerifications.userId, userId), isNull(schema.emailVerifications.usedAt)),
    );
  await cancelEmailChanges(tx, userId);
}

/**
 * Cancel the account's address changes nobody has confirmed yet. Run with
 * every change of address, and in the transaction that sets a new password
 * (a password change, a reset): one asked for with the old password could
 * otherwise still be confirmed, and move the account to an address whoever
 * knew that password holds. Signing other devices out cancels them too
 * (cancelEmailChangesOf). Marked used rather than deleted, like one a newer
 * request replaces (issueEmailChange).
 */
export async function cancelEmailChanges(tx: Tx, userId: bigint): Promise<void> {
  await tx
    .update(schema.emailChangeRequests)
    .set({ usedAt: new Date() })
    .where(
      and(eq(schema.emailChangeRequests.userId, userId), isNull(schema.emailChangeRequests.usedAt)),
    );
}

/**
 * cancelEmailChanges by itself, for signing someone else out: every other
 * session (auth/sessions.ts revokeAllUserSessions), one from the list, or a
 * staff reset. The session signed out may have asked for the change, whose
 * link works signed out, for an hour, and asks for no second factor. Without
 * this a thief locked out by 2FA could still move the account to an address of
 * theirs, and reset its password from there. Logging out yourself doesn't
 * cancel your own.
 */
export async function cancelEmailChangesOf(userId: bigint): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .for('update');
    await cancelEmailChanges(tx, userId);
  });
}

/**
 * Tell the old address its account moved to another one. Whoever made the
 * change had the password and a live session; if that wasn't the owner, this
 * notice is the owner's only sign their recovery address is gone. Used by
 * confirmEmailChange and /auth/change-unverified-email. Fire-and-forget: the
 * change is committed, and a mail failure must never fail it.
 */
export function notifyReplacedAddress(oldEmail: string, newEmail: string): void {
  void (async () => {
    const mail = await import('./email');
    if (!mail.isEmailConfigured()) return;
    try {
      await mail.sendEmailChangedNotice({ to: oldEmail, newEmail });
    } catch (err) {
      // The error's kind only: an SMTP error message can quote the address.
      log.warn('email change notice to the old address failed', mail.mailErrorForLog(err));
    }
  })().catch(() => {
    /* the module failed to load: nothing more to report */
  });
}
