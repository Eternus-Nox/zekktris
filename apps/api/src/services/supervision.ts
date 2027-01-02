/**
 * Supervision (parental controls) service
 * ---------------------------------------
 * The relationship lifecycle and the queries that other parts of the
 * system use to answer "is this user supervised?", "who is their
 * parent?", and "should this DM be end-to-end encrypted?".
 *
 * Consent gate: a link is created `pending` by the parent and only
 * becomes `active` when the CHILD accepts (or the other way round). Nothing
 * about supervision takes effect until then — this is what stops the feature
 * being used to monitor a non-consenting party. A child that has a guardian
 * gets another one only with the yes of that one, too: until then the link
 * stays `pending`, with `agreed_at`. What a child has asked for, or what waits
 * for a guardian's yes, is over after 30 days (`ranOut`).
 *
 * Later phases layer monitoring, watch-word flagging, and restriction
 * enforcement on top of these primitives; this module is the foundation.
 */
import { createHash, createHmac } from 'node:crypto';
import { and, asc, count, desc, eq, exists, gt, inArray, isNotNull, isNull, ne, not, or, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { Database } from '@zekktris/db';
import { db, schema } from '../db';
import { env } from '../env';
import { log } from '../log';
import { nextSnowflake } from '../snowflake';
import { AppError, errors } from '../errors';
import { RateLimiter } from '../lib/rateLimit';
import { ageOnDate, adultCutoffDob, isMinorDob, ADULT_AGE, MINOR_GRACE_DAYS } from '../lib/age';
import { looksOffline } from '../lib/dto';
import { cutText } from '../lib/text';
import { isCurrentlyBanned } from './instanceBans';
import type { EmailVerificationLink } from './emailVerification';
import { leaveWithBots } from './guilds';
import { holdMembership } from './members';
import { blockedForThem } from './relationships';
import { mustStillBeThere } from './tombstones';
import * as dispatch from '../gateway/dispatch';

/**
 * The pool, or the transaction the caller is in. Inside a transaction these
 * must ask on its connection: one more from the pool, and as many callers at
 * once as the pool is large hold a connection each and wait for another one,
 * for good, and with them the whole API.
 */
type DbHandle = Omit<Database, '$client'>;

/**
 * Supervision caps. "Up to two people can supervise an account, and a
 * guardian can supervise up to six accounts." Enforced on ACTIVE links
 * (pending requests don't count — they aren't control yet) at both
 * request and accept time.
 */
export const MAX_PARENTS_PER_CHILD = 2;
export const MAX_CHILDREN_PER_PARENT = 6;


/** Best-effort display name for a user id (for notification labels). */
async function displayNameFor(userId: bigint): Promise<string> {
  const [u] = await db
    .select({ username: schema.users.username, displayName: schema.users.displayName })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  return u?.displayName || u?.username || 'Account';
}

const userSummary = {
  id: schema.users.id,
  username: schema.users.username,
  displayName: schema.users.displayName,
  avatarUrl: schema.users.avatarUrl,
  status: schema.users.status,
  customStatus: schema.users.customStatus,
};

/** A userSummary row for the wire. Invisible reads as offline to the other
 *  side of a link, as it does everywhere else. */
function summaryUser<U extends { id: bigint; status: string; customStatus: string | null }>(u: U) {
  const hidden = looksOffline(u.status);
  return {
    ...u,
    id: String(u.id),
    status: hidden ? 'offline' : u.status,
    customStatus: hidden ? null : u.customStatus,
  };
}

// ── Guardian invites by email ────────────────────────────────────────────
//
// The child-initiated path takes an email address, so it must not become a
// way to learn who owns an address, or to mail strangers from the instance:
// only an unlinked minor can use it, the answer is the same whether or not
// the address has an account, and these caps bound both mail and probing.

const DAY_MS = 24 * 60 * 60_000;
/** Guardian invites one child can send per day. */
export const PARENT_INVITES_PER_DAY = 3;
const parentInvitesByChild = new RateLimiter(
  PARENT_INVITES_PER_DAY,
  DAY_MS,
  'family-parent-invite-child',
);
/** At most one invitation email of each kind per address per day, however many
 *  accounts ask: one that asks its owner to sign up, and one with the link
 *  that confirms the address once an account has it. Counted apart, or a
 *  parent who signs up after the first, in a phone app that doesn't insist on
 *  confirming, would get no link until the next day. Both per-address limiters
 *  key on a hash, never the address itself. */
const parentInviteMailByAddress = new RateLimiter(1, DAY_MS, 'family-parent-invite-mail');
/** New requests landing on one guardian's account per day. Not one, like the
 *  mail: siblings often ask the same parent on the same evening. A guardian
 *  can't take on more children than this anyway. */
const parentRequestsByAddress = new RateLimiter(
  MAX_CHILDREN_PER_PARENT,
  DAY_MS,
  'family-parent-invite-request',
);

let inviteHandleKey: Buffer | undefined;

/**
 * The id a child's own /family/me shows for a guardian they invited, until
 * that guardian accepts. It stands in for the guardian's user id, which would
 * say whose account the typed address belongs to. The child's id is part of
 * the input, so two children's handles for one guardian differ. 62 bits keeps
 * it a valid snowflake for DELETE /family/links/:otherId, which is how every
 * client cancels the invite.
 */
export function guardianInviteHandle(childId: bigint, parentId: bigint): string {
  inviteHandleKey ??= createHmac('sha256', env.JWT_SECRET)
    .update('zekktris/guardian-invite-handle/v1')
    .digest();
  const mac = createHmac('sha256', inviteHandleKey).update(`${childId}:${parentId}`).digest();
  return (mac.readBigUInt64BE(0) >> 2n).toString();
}

/** How the child sees a guardian invite that hasn't been accepted: the address
 *  they typed (the account's email IS that address: the lookup matched it
 *  exactly, and an address change drops the invite, see dropGuardianInvitesTo;
 *  migration 0142 dropped the invites from before that)
 *  under the handle, in the FamilyUser shape every client decodes. No name,
 *  avatar or presence of the account behind it. */
function pendingGuardianInvite(childId: bigint, parentId: bigint, email: string) {
  return {
    id: guardianInviteHandle(childId, parentId),
    username: email,
    displayName: email,
    avatarUrl: null,
    status: 'offline',
    customStatus: null,
  };
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const links = schema.parentChildLinks;

/** Nobody has answered for 30 days. From then on it is no different from none,
 *  and once a day it is deleted (deleteUnanswered). */
const ranOut = (since: SQLWrapper) => sql<boolean>`coalesce(${since} <= now() - interval '30 days', false)`;
export const requestRanOut = and(eq(schema.childRequests.status, 'pending'), ranOut(schema.childRequests.createdAt))!;
/** One that a child has asked for, or that waits for a guardian. What an adult
 *  has asked for stays until somebody answers. */
export const linkRanOut = and(
  eq(links.status, 'pending'),
  ranOut(sql`coalesce(${links.agreedAt}, CASE WHEN ${links.initiatedBy} = 'child' THEN ${links.createdAt} END)`),
)!;

/** Whoever was asked has said yes. */
const agreed = and(eq(links.status, 'pending'), isNotNull(links.agreedAt), not(linkRanOut))!;

/** Who has to say yes to another guardian of a child: whoever is one, also while
 *  the child's age says that it needs none, for that may not be its real one. But
 *  one who is banned for good never answers. `keeper` is their account. */
const hasASay = (keeper: SQL) => sql<boolean>`NOT (${keeper}.banned_at IS NOT NULL AND ${keeper}.banned_until IS NULL)`;

/** And the child has a guardian, who hasn't said yes yet. As soon as it has
 *  none, this is a link that nobody has answered: nobody becomes a guardian by
 *  somebody else leaving. */
const waitsForGuardian = () => sql<boolean>`(${agreed} AND EXISTS (
  SELECT 1 FROM parent_child_links h JOIN users keeper ON keeper.id = h.parent_id
  WHERE h.child_id = ${links.childId} AND h.status = 'active' AND ${hasASay(sql`keeper`)}))`;

/**
 * Drop the guardian invites that children sent this account by email and that
 * don't hold yet. Run in the transaction that changes the account's address
 * (confirmEmailChange, /auth/change-unverified-email, the staff change): the
 * child typed the old address, and their /family/me shows the account's
 * current one under the invite (pendingGuardianInvite), so a kept invite
 * would hand them the new address. A child who knows it can invite it again.
 * Nothing to push to the child: a pending invite never changed what they may
 * do.
 */
export async function dropGuardianInvitesTo(tx: Tx, parentId: bigint): Promise<void> {
  await tx
    .delete(schema.parentChildLinks)
    .where(
      and(
        eq(schema.parentChildLinks.parentId, parentId),
        eq(schema.parentChildLinks.status, 'pending'),
        eq(schema.parentChildLinks.initiatedBy, 'child'),
      ),
    );
}

/**
 * The 403 for accepting a child's request by email before confirming the
 * address (acceptChildInitiatedLink). Its own class so the accept route can
 * answer with the EMAIL_NOT_VERIFIED code, which the apps key a "Resend
 * verification email" button on; anywhere else it is a plain FORBIDDEN with
 * the same message, which older apps match on.
 */
export class EmailNotVerifiedError extends AppError {
  constructor() {
    super('FORBIDDEN', 'Verify your email address first, then accept the request.');
  }
}

/** Parent sends a supervision request to a child account (by username). */
/** True if this user is a supervised-age minor (13–17) — a minor can only be
 *  supervised, never act as a guardian. */
async function isMinorUser(userId: bigint): Promise<boolean> {
  const [u] = await db
    .select({ dateOfBirth: schema.users.dateOfBirth })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  return isMinorDob(u?.dateOfBirth ?? null, new Date());
}

export async function requestLink(parentId: bigint, childUsername: string) {
  // A minor can't supervise anyone — they can only be supervised.
  if (await isMinorUser(parentId)) {
    throw errors.forbidden('Minors cannot supervise other accounts');
  }
  const handle = childUsername.trim();
  const child = await db.query.users.findFirst({
    where: and(
      sql`lower(${schema.users.username}) = lower(${handle})`,
      eq(schema.users.isBot, false),
      isNull(schema.users.deletedAt),
    ),
    columns: { id: true, username: true, displayName: true, avatarUrl: true },
  });
  if (!child) throw errors.badRequest('No account with that username');
  if (child.id === parentId) throw errors.badRequest("You can't supervise your own account");

  await db.transaction(async (tx) => {
    await holdPair(tx, parentId, child.id);

    // Reject a duplicate (pending or active) in either direction so we
    // can't create a supervision cycle or a redundant request.
    if (await areLinked(parentId, child.id, tx)) {
      throw errors.conflict('A supervision link with this account already exists');
    }

    // Capacity caps (active links only — a pending request isn't control).
    const taken = await placesTaken(tx, child.id, parentId);
    if (taken.children >= MAX_CHILDREN_PER_PARENT) {
      throw errors.badRequest(`You can supervise up to ${MAX_CHILDREN_PER_PARENT} accounts`);
    }
    if (taken.guardians >= MAX_PARENTS_PER_CHILD) {
      throw errors.badRequest(
        `That account already has the maximum of ${MAX_PARENTS_PER_CHILD} guardians`,
      );
    }

    // A link that is over may have been the child's wish. This one isn't: it
    // is the child who has to accept it, and who sees who asks.
    const pending = { status: 'pending', initiatedBy: 'parent', createdAt: new Date(), agreedAt: null, acceptedAt: null, revokedAt: null } as const;
    await tx
      .insert(schema.parentChildLinks)
      .values({ parentId, childId: child.id, ...pending })
      .onConflictDoUpdate({
        target: [schema.parentChildLinks.parentId, schema.parentChildLinks.childId],
        set: pending,
      });
    await mustStillBeThere(tx, parentId, child.id);
  });

  return child;
}

/** Before one of two people asks for a link. If they ask each other at the same
 *  moment, both would find none, or each would wait for a row of the other's. */
async function holdPair(tx: Tx, a: bigint, b: bigint): Promise<void> {
  const pair = a < b ? `${a}:${b}` : `${b}:${a}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`suplink:${pair}`}, 0))`);
}

/** The link between two people, whichever of them is the guardian. */
const linkBetween = (a: bigint, b: bigint) =>
  and(
    or(
      and(eq(schema.parentChildLinks.parentId, a), eq(schema.parentChildLinks.childId, b)),
      and(eq(schema.parentChildLinks.parentId, b), eq(schema.parentChildLinks.childId, a)),
    ),
    not(linkRanOut),
  );

/** Or one of them has asked the other. */
const areLinked = async (a: bigint, b: bigint, exec: DbHandle = db): Promise<boolean> =>
  (await exec.$count(links, and(linkBetween(a, b), ne(links.status, 'revoked')))) > 0;

const nobodyWaits = (): AppError => errors.badRequest('No pending request from that account');

/**
 * Before one becomes the guardian of the other, and how many each has then. Two
 * who say yes at the same moment wait for each other here, or both would find a
 * place that is free for one. Child THEN parent, always, and nobody waits for
 * good.
 */
async function lockFamily(tx: Tx, childId: bigint, parentId: bigint) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`supchild:${childId}`}))`);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`supparent:${parentId}`}))`);
  return placesTaken(tx, childId, parentId);
}

/** `withASay`: see `hasASay`. */
async function placesTaken(tx: Tx, childId: bigint, parentId: bigint) {
  const [[ofChild], children] = await Promise.all([
    tx
      .select({ guardians: count(), withASay: sql<number>`count(*) FILTER (WHERE ${hasASay(sql`${schema.users}`)})`.mapWith(Number) })
      .from(links)
      .innerJoin(schema.users, eq(schema.users.id, links.parentId))
      .where(and(eq(links.childId, childId), eq(links.status, 'active'))),
    getActiveChildIds(parentId, tx),
  ]);
  return { ...ofChild!, children: children.length };
}

/**
 * Whoever was asked says yes. It holds from then on, unless the child has a
 * guardian already: that one has to say yes too (acceptOtherGuardian). Whether
 * it waits for that.
 */
async function sayYes(
  childId: bigint,
  parentId: bigint,
  askedBy: 'parent' | 'child',
  full: { guardians: string; children: string },
): Promise<boolean> {
  const now = new Date();
  const { waits, isNew } = await db.transaction(async (tx) => {
    const taken = await lockFamily(tx, childId, parentId);
    const waits = taken.withASay > 0;
    const [link] = await tx
      .update(links)
      .set(waits ? { agreedAt: sql`coalesce(${links.agreedAt}, ${now.toISOString()}::timestamptz)` } : { status: 'active', acceptedAt: now })
      .where(
        and(
          eq(links.parentId, parentId),
          eq(links.childId, childId),
          eq(links.status, 'pending'),
          // Nobody says yes to what they have asked for themselves.
          eq(links.initiatedBy, askedBy),
          not(linkRanOut),
        ),
      )
      .returning({ agreedAt: links.agreedAt });
    // Before the caps: who has how many guardians or children is only for those
    // who were asked. Throwing takes the yes back.
    if (!link) throw nobodyWaits();
    if (taken.guardians >= MAX_PARENTS_PER_CHILD) throw errors.badRequest(full.guardians);
    if (taken.children >= MAX_CHILDREN_PER_PARENT) throw errors.badRequest(full.children);
    return { waits, isNew: link.agreedAt?.getTime() === now.getTime() };
  });
  if (!waits) await beginLink(childId);
  else if (isNew) await askGuardians(childId, 'guardian', async () => `have ${await displayNameFor(parentId)} as another guardian`);
  return waits;
}

/** After a link has become active. */
async function beginLink(childId: bigint): Promise<void> {
  // Make sure a restrictions row exists with defaults.
  await ensureRestrictions(childId);
  // Activation changes the child's effective restrictions (an unlinked minor
  // goes from STRICT lockdown to the guardian's row); push it now.
  await notifyFamily(childId);
}

/** Child accepts a pending request. Whether it still waits for a guardian. */
export const acceptLink = (childId: bigint, parentId: bigint): Promise<boolean> =>
  sayYes(childId, parentId, 'parent', {
    guardians: `You already have the maximum of ${MAX_PARENTS_PER_CHILD} guardians`,
    children: `That guardian is already supervising the maximum of ${MAX_CHILDREN_PER_PARENT} accounts`,
  });

/**
 * A guardian says yes to another one, to whom everybody else has said yes. What
 * isn't so is all the same: that one was never asked, doesn't wait, or holds
 * already, or the child isn't theirs.
 */
export async function acceptOtherGuardian(guardianId: bigint, childId: bigint, otherId: bigint): Promise<void> {
  if (await isMinorUser(otherId)) throw nobodyWaits();
  await db.transaction(async (tx) => {
    const taken = await lockFamily(tx, childId, otherId);
    // The deletion of the child's account takes that first, and then all its links.
    await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, childId)).for('key share');
    // They may be leaving at this moment. Their yes counts if they are a
    // guardian for as long as this takes.
    const [mine] = await tx
      .select({ childId: links.childId })
      .from(links)
      .innerJoin(schema.users, eq(schema.users.id, links.childId))
      .where(and(eq(links.parentId, guardianId), eq(links.childId, childId), eq(links.status, 'active'), isUnderAge()))
      .for('share', { of: links });
    const begun = mine && (await tx
      .update(links)
      .set({ status: 'active', acceptedAt: new Date() })
      .where(and(eq(links.parentId, otherId), eq(links.childId, childId), agreed))
      .returning({ childId: links.childId }));
    if (!begun?.length) throw nobodyWaits();
    if (taken.guardians >= MAX_PARENTS_PER_CHILD) {
      throw errors.badRequest(`That account already has the maximum of ${MAX_PARENTS_PER_CHILD} guardians`);
    }
    if (taken.children >= MAX_CHILDREN_PER_PARENT) {
      throw errors.badRequest(`That guardian is already supervising the maximum of ${MAX_CHILDREN_PER_PARENT} accounts`);
    }
  });
  await beginLink(childId);
}

/** Or no: then it is as if that one had never been asked. */
export async function refuseOtherGuardian(guardianId: bigint, childId: bigint, otherId: bigint): Promise<void> {
  const refused = (await isParentOf(guardianId, childId))
    ? await db.delete(links).where(and(eq(links.parentId, otherId), eq(links.childId, childId), agreed)).returning({ childId: links.childId })
    : [];
  if (refused.length === 0) throw nobodyWaits();
  await notifyFamily(childId);
  await notifySupervisionChanged(otherId);
}

/**
 * Child invites a parent to supervise them, BY EMAIL (the reverse of
 * requestLink). If a live account has PROVEN that address, create a pending
 * child-initiated link the PARENT must accept; otherwise email the address:
 * a link that proves it when an account has it unproven, an invite to sign up
 * when none has it. We never create a dangling link row for a non-existent
 * account.
 *
 * The answer is `pending` whichever way it went, so it can't tell the caller
 * whether the address has an account; the child's /family/me shows the
 * address, not the account behind it (pendingGuardianInvite).
 */
export async function requestParentByEmail(
  childId: bigint,
  rawEmail: string,
): Promise<{ status: 'pending' }> {
  const email = rawEmail.trim().toLowerCase(); // emails are stored lowercased

  // Only a minor with no guardian yet needs this. A supervised child gets a
  // second guardian the other way round (that guardian requests them by
  // username), and an adult has no use for it at all.
  const [me] = await db
    .select({
      email: schema.users.email,
      dateOfBirth: schema.users.dateOfBirth,
      username: schema.users.username,
      displayName: schema.users.displayName,
    })
    .from(schema.users)
    .where(eq(schema.users.id, childId))
    .limit(1);
  if (!me || !isMinorDob(me.dateOfBirth, new Date())) {
    throw errors.forbidden('Only accounts for people under 18 can invite a guardian.');
  }
  if ((await getActiveParentIds(childId)).length > 0) {
    throw errors.forbidden(
      'Your account already has a guardian. Another parent or guardian can send you a request from their own account.',
    );
  }

  // Without mail the server proves no address (every signup is auto-verified
  // there), so an account "having" the typed address would mean nothing.
  const { isEmailConfigured, mailErrorForLog, sendParentLinkInvitationEmail } =
    await import('./email');
  if (!isEmailConfigured()) {
    throw errors.badRequest(
      "This server can't send email, so guardians can't be invited by email. Ask your parent or guardian to send a request to your username from their own account (Parental Controls → Supervise a child account).",
    );
  }
  if (email === me.email.toLowerCase()) {
    throw errors.badRequest("That's your own email. Enter your parent or guardian's email.");
  }

  // Counted before the lookup, so every address costs the same.
  const rl = await parentInvitesByChild.consume(childId.toString());
  if (!rl.ok) {
    throw new AppError(
      'RATE_LIMITED',
      `You can send up to ${PARENT_INVITES_PER_DAY} guardian invites a day. Try again tomorrow.`,
      { retryAfterSeconds: Math.ceil(rl.retryAfterMs / 1000) },
    );
  }

  const holder = await db.query.users.findFirst({
    where: eq(schema.users.email, email),
    columns: {
      id: true,
      emailProvenAt: true,
      deletedAt: true,
      isBot: true,
      bannedAt: true,
      bannedUntil: true,
    },
  });
  const liveHuman =
    !!holder && holder.deletedAt === null && !holder.isBot && !isCurrentlyBanned(holder);
  // Both per-address caps skip silently, so hitting one answers like anything else.
  const addressKey = createHash('sha256').update(email).digest('hex');

  if (holder && liveHuman && holder.emailProvenAt) {
    // The proven owner of the address gets the request. Any other account only
    // CLAIMS the address (anyone can sign up with it, or move an unverified
    // account onto it, and one verified while the server had no mail proved
    // nothing), so it never matches here.
    // Already asked or linked: nothing to add, and no different answer. The
    // guardian's own cap is enforced when they accept.
    if (
      !(await areLinked(holder.id, childId)) &&
      (await parentRequestsByAddress.consume(addressKey)).ok
    ) {
      await db.transaction(async (tx) => {
        await holdPair(tx, holder.id, childId);
        // Only while the account still has the typed address, checked under
        // its row lock: an address change (which drops these invites, see
        // dropGuardianInvitesTo) that lands after the lookup above would
        // otherwise leave an invite showing the child the new address.
        const [still] = await tx
          .select({ id: schema.users.id })
          .from(schema.users)
          .where(and(eq(schema.users.id, holder.id), eq(schema.users.email, email)))
          .for('update');
        if (!still) return;
        await tx
          .insert(schema.parentChildLinks)
          .values({ parentId: holder.id, childId, status: 'pending', initiatedBy: 'child' })
          .onConflictDoUpdate({
            target: [schema.parentChildLinks.parentId, schema.parentChildLinks.childId],
            set: {
              status: 'pending',
              initiatedBy: 'child',
              createdAt: new Date(),
              agreedAt: null,
              acceptedAt: null,
              revokedAt: null,
            },
            // One that has begun since the look above is no wish any more.
            setWhere: or(eq(schema.parentChildLinks.status, 'revoked'), linkRanOut),
          });
        await mustStillBeThere(tx, childId);
      });
    }
  } else if (!holder || liveHuman) {
    // No account, or one that hasn't proven this address: mail the address,
    // whose owner is the person the child means.
    const kind = holder ? 'confirm' : 'signup';
    if ((await parentInviteMailByAddress.consume(`${kind}:${addressKey}`)).ok) {
      const childName = me.displayName || me.username;
      const unprovenHolderId = holder ? holder.id : null;
      // Not awaited: an SMTP round trip takes long enough to tell this branch
      // from the one above, and from a banned or bot account's. (The one above
      // still takes a few ms more for its writes. That gives nothing away: the
      // child's /family/me lists the invite once it has reached an account.)
      void (async () => {
        let confirm: EmailVerificationLink | null = null;
        if (unprovenHolderId !== null) {
          // The account on the address gets a link that proves it, inside the
          // invite: the apps offer one only on a refused accept, and there is
          // no request to accept yet. Opened by anyone but that account's
          // holder, it proves nothing (/auth/verify-email needs its session).
          const { createEmailVerificationLink } = await import('./emailVerification');
          confirm = await createEmailVerificationLink(unprovenHolderId, email);
          // Proven or moved since the lookup, or an address that receives no
          // mail: there is no link to send.
          if (!confirm) return;
        }
        await sendParentLinkInvitationEmail({ to: email, childName, confirm });
      })().catch((err) => {
        // The error's kind only: an SMTP error message can quote the address.
        log.warn('guardian invite email failed', mailErrorForLog(err));
      });
    }
  }
  // Otherwise a deleted, banned or bot account holds the address: nothing to do.
  return { status: 'pending' };
}

/** Parent accepts a CHILD-initiated supervision request. Whether it still waits
 *  for a guardian. */
export async function acceptChildInitiatedLink(parentId: bigint, childId: bigint): Promise<boolean> {
  // A minor can't accept a guardian role over another account.
  if (await isMinorUser(parentId)) {
    throw errors.forbidden('Minors cannot supervise other accounts');
  }
  // These requests are addressed by email, so only the proven owner of the
  // address may accept one. That also covers requests made before the lookup
  // required a verified address, which may sit on an account that only claims it.
  const { isEmailConfigured } = await import('./email');
  if (!isEmailConfigured()) {
    throw errors.badRequest(
      "This server can't send email, so a request made by email can't be accepted. Send them a request from Supervise a child account instead.",
    );
  }
  // Proven, not just verified: an account verified while the server had no
  // mail proved nothing (users.email_proven_at). Its owner can prove it with
  // the link the apps offer on this refusal (/auth/resend-verification).
  const [acceptor] = await db
    .select({ emailProvenAt: schema.users.emailProvenAt })
    .from(schema.users)
    .where(eq(schema.users.id, parentId))
    .limit(1);
  if (!acceptor?.emailProvenAt) throw new EmailNotVerifiedError();
  return sayYes(childId, parentId, 'child', {
    guardians: `That account already has the maximum of ${MAX_PARENTS_PER_CHILD} guardians`,
    children: `You can supervise up to ${MAX_CHILDREN_PER_PARENT} accounts`,
  });
}

/**
 * End a link. The PARENT may always remove it (cancel a pending request
 * or unlink an active child). The CHILD may only decline/cancel a request
 * that is still PENDING — once they've accepted supervision they cannot
 * unilaterally remove a guardian. This is core to parental controls: a
 * kid shouldn't be able to switch off oversight on their own.
 *
 * Per-child restrictions/watch-words remain keyed to the child and go
 * dormant if no active link remains (re-linking reuses them).
 */
export async function removeLinkBetween(actorId: bigint, otherId: bigint) {
  const gone = await db.transaction(async (tx) => {
    // Locked, or it could be accepted between this look and the deletion. One
    // that is over can lie beside one the other way round that isn't.
    const [link] = await tx
      .select({
        parentId: schema.parentChildLinks.parentId,
        childId: schema.parentChildLinks.childId,
        status: schema.parentChildLinks.status,
        initiatedBy: schema.parentChildLinks.initiatedBy,
        agreedAt: schema.parentChildLinks.agreedAt,
      })
      .from(schema.parentChildLinks)
      .where(linkBetween(actorId, otherId))
      .orderBy(eq(schema.parentChildLinks.status, 'revoked'), schema.parentChildLinks.parentId)
      .limit(1)
      .for('update');
    if (!link) return null;

    const actorIsChild = link.childId === actorId;
    // The child is never shown the account behind a guardian invite before it's
    // accepted, so a raw user id here can only be a guess at it. Ignore it, or
    // "did my invite disappear?" would confirm the guess. The handle cancels it.
    if (actorIsChild && link.status === 'pending' && link.initiatedBy === 'child') return null;
    if (actorIsChild && link.status === 'active') {
      throw errors.forbidden('Only a guardian can remove parental supervision');
    }

    await tx
      .delete(schema.parentChildLinks)
      .where(
        and(
          eq(schema.parentChildLinks.parentId, link.parentId),
          eq(schema.parentChildLinks.childId, link.childId),
        ),
      );
    return link;
  });
  if (gone === null) {
    // Not a user this account is linked with: maybe the handle /family/me
    // shows for one of its own guardian invites. Otherwise there is nothing to
    // remove (idempotent).
    await cancelGuardianInvite(actorId, otherId);
    return;
  }

  // Ending a link flips the child's effective restrictions the other way — an
  // adult child is released outright, a 13–17 child drops to the unlinked
  // STRICT profile. Either way their device must stop using the old set now.
  // Audience is the child even when the PARENT removed the link (they're the
  // subject of the state that changed); the removing parent already has the
  // result in their own response. Those who still watch over the child see who
  // does so with them, and who wants to.
  await (gone.status === 'active' || gone.agreedAt ? notifyFamily(gone.childId) : notifySupervisionChanged(gone.childId));
}

/** The child withdrawing a pending guardian invite by its handle. Nothing to
 *  push to the child afterwards: a pending invite never changed what it may do.
 *  But its guardian may have been asked about this one. */
async function cancelGuardianInvite(childId: bigint, handle: bigint) {
  const invites = await db
    .select({ parentId: schema.parentChildLinks.parentId })
    .from(schema.parentChildLinks)
    .where(
      and(
        eq(schema.parentChildLinks.childId, childId),
        eq(schema.parentChildLinks.status, 'pending'),
        eq(schema.parentChildLinks.initiatedBy, 'child'),
        not(linkRanOut),
      ),
    );
  const wanted = handle.toString();
  const invite = invites.find((r) => guardianInviteHandle(childId, r.parentId) === wanted);
  if (!invite) return;
  const [gone] = await db
    .delete(schema.parentChildLinks)
    .where(
      and(
        eq(schema.parentChildLinks.parentId, invite.parentId),
        eq(schema.parentChildLinks.childId, childId),
        eq(schema.parentChildLinks.status, 'pending'),
        eq(schema.parentChildLinks.initiatedBy, 'child'),
      ),
    )
    .returning({ agreedAt: schema.parentChildLinks.agreedAt });
  if (gone?.agreedAt) await notifyFamily(childId);
}

export async function ensureRestrictions(childId: bigint) {
  await db
    .insert(schema.childRestrictions)
    .values({ childId })
    .onConflictDoNothing({ target: schema.childRestrictions.childId });
}

/** Not 18 yet, as far as we know. */
const isUnderAge = () => or(isNull(schema.users.dateOfBirth), gt(schema.users.dateOfBirth, adultCutoffDob()));

/** Active parent ids for a child (usually 0 or 1, up to 2 guardians).
 *
 * 18+ release is computed HERE, on the fly: a link is ignored once the child
 * turns 18 (DOB <= today-18y), so every consumer of "who supervises this
 * child" — restrictions, E2EE, the parent's review access — sees the release
 * immediately, independent of the periodic sweep. A null DOB is treated as
 * still-supervised (we don't know the age, and the link was set up
 * deliberately). */
export async function getActiveParentIds(childId: bigint, exec: DbHandle = db): Promise<bigint[]> {
  const rows = await exec
    .select({ parentId: schema.parentChildLinks.parentId })
    .from(schema.parentChildLinks)
    .innerJoin(schema.users, eq(schema.users.id, schema.parentChildLinks.childId))
    .where(
      and(
        eq(schema.parentChildLinks.childId, childId),
        eq(schema.parentChildLinks.status, 'active'),
        isUnderAge(),
      ),
    )
    .orderBy(schema.parentChildLinks.parentId);
  return rows.map((r) => r.parentId);
}

/** Active child ids supervised by a parent. As in getActiveParentIds, somebody
 *  who is 18 by now is none of them, before the sweep has ended the link. */
export async function getActiveChildIds(parentId: bigint, exec: DbHandle = db): Promise<bigint[]> {
  const rows = await exec
    .select({ childId: schema.parentChildLinks.childId })
    .from(schema.parentChildLinks)
    .innerJoin(schema.users, eq(schema.users.id, schema.parentChildLinks.childId))
    .where(
      and(
        eq(schema.parentChildLinks.parentId, parentId),
        eq(schema.parentChildLinks.status, 'active'),
        isUnderAge(),
      ),
    );
  return rows.map((r) => r.childId);
}

/** Whether the caller actively supervises the given child. */
const isParentOf = async (parentId: bigint, childId: bigint): Promise<boolean> =>
  (await getActiveParentIds(childId)).includes(parentId);

/** Throw unless the caller actively supervises the given child. */
export async function assertParentOf(parentId: bigint, childId: bigint): Promise<void> {
  if (!(await isParentOf(parentId, childId))) {
    throw errors.forbidden('You do not supervise this account');
  }
}

/**
 * E2EE policy for a 1:1 DM between two users. A supervised child's DMs
 * are NOT end-to-end encrypted so the parent can review them — EXCEPT a
 * DM between the child and one of their own active parents, which stays
 * encrypted and private. Returns true when E2EE is permitted.
 */
export async function isE2eeAllowedBetween(a: bigint, b: bigint): Promise<boolean> {
  const [aParents, bParents] = await Promise.all([
    getActiveParentIds(a),
    getActiveParentIds(b),
  ]);
  // If A is a supervised child, E2EE only allowed when B is A's parent.
  if (aParents.length > 0 && !aParents.includes(b)) return false;
  // Symmetric for B.
  if (bParents.length > 0 && !bParents.includes(a)) return false;
  return true;
}

/**
 * Batched version for serializing many DMs at once. Loads every active
 * parent link for the given user ids in ONE query and returns a synchronous
 * predicate `allowed(a, b)` — true when E2EE is permitted for that pair.
 * `suppressed = !allowed(a, b)`.
 */
export async function buildE2eePolicy(
  userIds: Iterable<bigint>,
): Promise<(a: bigint, b: bigint) => boolean> {
  const ids = [...new Set([...userIds].map((u) => u.toString()))].map((s) => BigInt(s));
  const parentsByChild = new Map<string, Set<string>>();
  if (ids.length > 0) {
    const cutoff = adultCutoffDob();
    const rows = await db
      .select({
        parentId: schema.parentChildLinks.parentId,
        childId: schema.parentChildLinks.childId,
      })
      .from(schema.parentChildLinks)
      .innerJoin(schema.users, eq(schema.users.id, schema.parentChildLinks.childId))
      .where(
        and(
          eq(schema.parentChildLinks.status, 'active'),
          inArray(schema.parentChildLinks.childId, ids),
          // 18+ release on the fly (mirror getActiveParentIds) so a just-adult
          // user's DMs aren't kept plaintext by a stale link.
          or(isNull(schema.users.dateOfBirth), gt(schema.users.dateOfBirth, cutoff)),
        ),
      );
    for (const r of rows) {
      const key = r.childId.toString();
      let set = parentsByChild.get(key);
      if (!set) parentsByChild.set(key, (set = new Set()));
      set.add(r.parentId.toString());
    }
  }
  return (a: bigint, b: bigint) => {
    const aParents = parentsByChild.get(a.toString());
    const bParents = parentsByChild.get(b.toString());
    if (aParents && aParents.size > 0 && !aParents.has(b.toString())) return false;
    if (bParents && bParents.size > 0 && !bParents.has(a.toString())) return false;
    return true;
  };
}

/** Everything the /family/me endpoint needs for the current user. */
export async function supervisionSummary(userId: bigint) {
  const myRestrictions = await getEffectiveRestrictions(userId);
  const [me] = await db
    .select({ dateOfBirth: schema.users.dateOfBirth, createdAt: schema.users.createdAt })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  const asParent = await db
    .select({
      status: schema.parentChildLinks.status,
      initiatedBy: schema.parentChildLinks.initiatedBy,
      createdAt: schema.parentChildLinks.createdAt,
      waits: waitsForGuardian(),
      child: userSummary,
    })
    .from(schema.parentChildLinks)
    .innerJoin(schema.users, eq(schema.users.id, schema.parentChildLinks.childId))
    .where(
      and(
        eq(schema.parentChildLinks.parentId, userId),
        inArray(schema.parentChildLinks.status, ['pending', 'active']),
        not(linkRanOut),
      ),
    )
    .orderBy(schema.parentChildLinks.createdAt, schema.parentChildLinks.childId);
  const others = await otherGuardians(userId);

  const asChild = await db
    .select({
      status: schema.parentChildLinks.status,
      initiatedBy: schema.parentChildLinks.initiatedBy,
      createdAt: schema.parentChildLinks.createdAt,
      waits: waitsForGuardian(),
      parent: userSummary,
      // Only for my own guardian invites, which show the address instead.
      parentEmail: schema.users.email,
    })
    .from(schema.parentChildLinks)
    .innerJoin(schema.users, eq(schema.users.id, schema.parentChildLinks.parentId))
    .where(
      and(
        eq(schema.parentChildLinks.childId, userId),
        inArray(schema.parentChildLinks.status, ['pending', 'active']),
        not(linkRanOut),
      ),
    )
    .orderBy(schema.parentChildLinks.createdAt, schema.parentChildLinks.parentId);

  // Age-driven minor state (server-computed so the client does no clock math).
  const now = new Date();
  const dob = me?.dateOfBirth ?? null;
  const minor = isMinorDob(dob, now);
  const hasActiveParent = asChild.some((r) => r.status === 'active');
  const createdMs = me ? now.getTime() - new Date(me.createdAt).getTime() : 0;
  const graceMs = MINOR_GRACE_DAYS * 86_400_000;
  const unlinkedMinor = minor && !hasActiveParent;
  // An unlinked minor is restricted immediately now (no grace enforcement).
  // graceDaysRemaining is kept purely informational — a soft "you have N days
  // before this is permanent"-style countdown the client may show — but it no
  // longer gates anything. graceActive stays false so clients don't render the
  // old "you're fine for now" state.
  const graceActive = false;
  const restrictedHeavily = unlinkedMinor;
  const graceDaysRemaining = unlinkedMinor
    ? Math.max(0, Math.ceil((graceMs - createdMs) / 86_400_000))
    : null;

  return {
    // The current user's own restrictions, if they're a supervised
    // child (null otherwise). Lets the client disable restricted
    // actions and offer the "ask your parent" path proactively.
    restrictions: myRestrictions ? toRestrictionsDTO(myRestrictions) : null,
    // Age-driven supervision state for the current user.
    isMinor: minor,
    graceActive,
    graceDaysRemaining,
    restrictedHeavily,
    // Children I supervise (active) + requests I sent that await the child.
    children: asParent
      .filter((r) => r.status === 'active')
      .map((r) => ({
        ...summaryUser(r.child),
        since: r.createdAt,
        // Who else does so, and who would: they wait for my yes.
        guardians: others('active', r.child.id),
        askingGuardians: others('pending', r.child.id),
      })),
    outgoingRequests: asParent
      .filter((r) => r.status === 'pending' && (r.initiatedBy === 'parent' || r.waits))
      .map((r) => ({ ...summaryUser(r.child), ...waiting(r) })),
    // Child-initiated requests awaiting MY (the parent's) acceptance.
    incomingChildRequests: asParent
      .filter((r) => r.status === 'pending' && r.initiatedBy === 'child' && !r.waits)
      .map((r) => summaryUser(r.child)),
    // Parents supervising me (active) + parent-initiated requests awaiting me.
    supervisedBy: asChild
      .filter((r) => r.status === 'active')
      .map((r) => ({ ...summaryUser(r.parent), since: r.createdAt })),
    incomingRequests: asChild
      .filter((r) => r.status === 'pending' && r.initiatedBy === 'parent' && !r.waits)
      .map((r) => summaryUser(r.parent)),
    // Parent invites I (the child) sent that await the parent's acceptance:
    // the address I typed, never the account behind it until it is my guardian.
    // And those to whom I have said yes, who wait for the guardian I have.
    outgoingParentRequests: asChild
      .filter((r) => r.status === 'pending' && (r.initiatedBy === 'child' || r.waits))
      .map((r) => ({
        ...(r.initiatedBy === 'child' ? pendingGuardianInvite(userId, r.parent.id, r.parentEmail) : summaryUser(r.parent)),
        ...waiting(r),
      })),
  };
}

const waiting = (link: { waits: boolean }) => (link.waits ? { waitsForGuardian: true } : {});

/** For each child someone watches over: the other guardians, and those who wait
 *  for a yes to become one. No status: they may not know each other. */
async function otherGuardians(guardianId: bigint) {
  const { users } = schema;
  const found = await db
    .select({ childId: links.childId, status: links.status, dateOfBirth: users.dateOfBirth, id: users.id, username: users.username, displayName: users.displayName, avatarUrl: users.avatarUrl })
    .from(links)
    .innerJoin(users, eq(users.id, links.parentId))
    .where(and(inArray(links.childId, await getActiveChildIds(guardianId)), ne(links.parentId, guardianId), or(eq(links.status, 'active'), agreed)))
    .orderBy(links.parentId);
  const now = new Date();
  return (status: 'active' | 'pending', childId: bigint) =>
    found
      .filter((one) => one.childId === childId && one.status === status && (status === 'active' || !isMinorDob(one.dateOfBirth, now)))
      .map(({ id, username, displayName, avatarUrl }) => ({ id: String(id), username, displayName, avatarUrl }));
}

// ── Restrictions ─────────────────────────────────────────────────────────

const DEFAULT_RESTRICTIONS = {
  canAddFriends: true,
  canRemoveFriends: true,
  allowVoice: true,
  allowVideo: true,
  allowStream: true,
  allowCreateGuild: true,
  allowJoinGuilds: true,
  allowMessaging: true,
  // Friends-only by default for a supervised child; the parent can widen to
  // 'all' or tighten to 'none'.
  dmPolicy: 'friends' as string,
  // Mask swear words in the child's message views by default (parent can lift).
  filterProfanity: true,
};

/** The "restrict heavily" profile for a 13–17 account with NO guardian link.
    Everything off, no DMs — the only thing an unlinked minor can do is invite
    a guardian. Applied immediately on account creation (no grace window). */
const STRICT_RESTRICTIONS = {
  canAddFriends: false,
  canRemoveFriends: false,
  allowVoice: false,
  allowVideo: false,
  allowStream: false,
  allowCreateGuild: false,
  allowJoinGuilds: false,
  allowMessaging: false,
  dmPolicy: 'none' as string,
  // A locked-down unlinked minor also gets profanity masked.
  filterProfanity: true,
};

/**
 * THE restriction chokepoint. Every restriction gate (create-guild, add/remove
 * friend, voice/video/stream) calls this and only acts when it returns a row
 * with the relevant field false; `null` means "no restrictions". The age-driven
 * minor lifecycle is folded in here so all gates honor it with zero per-gate
 * logic:
 *
 *   - 18+ (DOB present, age >= 18)            → null   (fully released)
 *   - has an active parent link               → the parent's configured row
 *                                                (DEFAULTS until they set any)
 *   - no DOB (legacy account), unlinked       → null   (treated as adult)
 *   - 13–17, unlinked                         → STRICT (restrict heavily NOW)
 *
 * A bot is held to what its owner is, or making one would be all it takes to
 * write where a guardian doesn't want it.
 *
 * Unlinked minors are restricted IMMEDIATELY on account creation — no grace
 * window. The only thing they can do is invite a guardian (the supervision
 * routes aren't gated by this). The 30-day counter is now purely informational
 * (surfaced via the summary) — it no longer relaxes enforcement.
 */
export async function getEffectiveRestrictions(
  userId: bigint,
  exec: DbHandle = db,
): Promise<typeof schema.childRestrictions.$inferSelect | null> {
  const [u] = await exec
    .select({ dateOfBirth: schema.users.dateOfBirth, botOwnerId: schema.users.botOwnerId })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  if (u?.botOwnerId) return getEffectiveRestrictions(u.botOwnerId, exec);
  const now = new Date();
  const dob = u?.dateOfBirth ?? null;
  const age = dob ? ageOnDate(dob, now) : null;

  // 18+ → fully released regardless of any stale link/restriction row.
  if (age !== null && age >= ADULT_AGE) return null;

  // Linked → the parent's configured restrictions (defaults until they edit).
  const parents = await getActiveParentIds(userId, exec);
  if (parents.length > 0) {
    const [row] = await exec
      .select()
      .from(schema.childRestrictions)
      .where(eq(schema.childRestrictions.childId, userId))
      .limit(1);
    return row ?? { childId: userId, ...DEFAULT_RESTRICTIONS, updatedAt: new Date() };
  }

  // Unlinked from here.
  if (age === null) return null; // legacy account, no DOB → treat as adult
  // 13–17, unlinked → strict lockdown immediately (connect a guardian to lift).
  return { childId: userId, ...STRICT_RESTRICTIONS, updatedAt: new Date() };
}

/**
 * DM-policy gate for supervised minors — symmetric, so it protects the minor
 * whether they initiate the DM or receive it. Returns true if a DM between
 * `a` and `b` is BLOCKED by either side's supervision:
 *   - dmPolicy 'all'     → that side imposes no extra constraint
 *   - dmPolicy 'friends' → the two must be mutual friends
 *   - dmPolicy 'none'    → no DMs at all
 * The stricter of the two policies wins. Adults / unsupervised users get a null
 * restriction row and impose no constraint.
 */
export async function dmBlockedBySupervision(a: bigint, b: bigint): Promise<boolean> {
  if (a === b) return false;
  const [ra, rb] = await Promise.all([
    getEffectiveRestrictions(a),
    getEffectiveRestrictions(b),
  ]);
  const policies: string[] = [];
  if (ra) policies.push(ra.dmPolicy);
  if (rb) policies.push(rb.dmPolicy);
  if (policies.length === 0) return false;
  if (policies.includes('none')) return true;
  if (policies.includes('friends')) {
    const { areFriends } = await import('./relationships');
    if (!(await areFriends(a, b))) return true;
  }
  return false;
}

/**
 * Explicit field pick for the wire — NOT a spread of the row. Every reader
 * (parent GET, the child's own summary, and the FAMILY_SUPERVISION_UPDATE
 * frame) goes through here so a column added to child_restrictions can't
 * silently reach one surface and not the others, and so the three shapes
 * can't drift apart.
 */
type RestrictionRowLike = Omit<typeof schema.childRestrictions.$inferSelect, 'childId' | 'updatedAt'>;

function toRestrictionsDTO(r: RestrictionRowLike) {
  return {
    canAddFriends: r.canAddFriends,
    canRemoveFriends: r.canRemoveFriends,
    allowVoice: r.allowVoice,
    allowVideo: r.allowVideo,
    allowStream: r.allowStream,
    allowCreateGuild: r.allowCreateGuild,
    allowJoinGuilds: r.allowJoinGuilds,
    allowMessaging: r.allowMessaging,
    dmPolicy: r.dmPolicy,
    filterProfanity: r.filterProfanity,
  };
}

/** Parent-facing read of a child's restrictions (defaults if no row yet). */
export async function getRestrictions(childId: bigint) {
  const [row] = await db
    .select()
    .from(schema.childRestrictions)
    .where(eq(schema.childRestrictions.childId, childId))
    .limit(1);
  return toRestrictionsDTO(row ?? { childId, ...DEFAULT_RESTRICTIONS, updatedAt: new Date() });
}

/**
 * The subject's OWN supervision snapshot: the effective restrictions plus
 * the age/link state their client gates on. Everything here is already
 * visible to that user via GET /family/me, and NOTHING here identifies a
 * guardian — this DTO is what we push to the child, so it must never carry
 * parent-side data.
 */
export async function supervisionStateFor(userId: bigint) {
  const [effective, parents, blockedGuildIds, minor] = await Promise.all([
    getEffectiveRestrictions(userId),
    getActiveParentIds(userId),
    listBlockedGuildIds(userId),
    isMinorUser(userId),
  ]);
  return {
    restrictions: effective ? toRestrictionsDTO(effective) : null,
    supervised: parents.length > 0,
    isMinor: minor,
    // Mirrors supervisionSummary: an unlinked 13–17 account is locked down.
    restrictedHeavily: minor && parents.length === 0,
    blockedGuildIds,
  };
}

/**
 * Push the subject's supervision state to their own connections.
 *
 * Call this after ANY write that changes what that user may do: a guardian
 * editing restrictions, a link activating or ending, a server being
 * blocked/unblocked, the 18+ auto-release. Without it a connected device
 * keeps enforcing the restrictions it loaded at startup — a parent lifting
 * a DM/messaging restriction did nothing until the child cold-started the
 * app, which is the wrong latency for a parental control.
 *
 * Audience is the subject alone, so the guardian's own Family view is not
 * touched (and the child learns nothing new about the guardian).
 *
 * Best-effort: the write has already committed, so a bus/serialization
 * failure must not turn a successful mutation into an error response.
 */
export async function notifySupervisionChanged(userId: bigint): Promise<void> {
  try {
    dispatch.familySupervisionUpdate({
      childId: userId,
      state: await supervisionStateFor(userId),
    });
  } catch {
    /* best-effort */
  }
}

/**
 * Somebody else watches over a child, or wants to. Its guardians hear of that
 * too, also a new one: their apps then ask again who belongs to the family. When
 * the last one is gone, it is those who have waited for their yes. Each gets
 * their own state, which says nothing of the others.
 */
async function notifyFamily(childId: bigint): Promise<void> {
  const guardians = await getActiveParentIds(childId).catch(() => []);
  const others = guardians.length > 0 ? guardians : await whoWaited(childId).catch(() => []);
  for (const userId of [childId, ...others]) await notifySupervisionChanged(userId);
}

async function whoWaited(childId: bigint): Promise<bigint[]> {
  const waited = await db.select({ id: links.parentId }).from(links).where(and(eq(links.childId, childId), agreed)).orderBy(links.parentId);
  return waited.map((one) => one.id);
}

export type RestrictionPatch = Partial<{
  canAddFriends: boolean;
  canRemoveFriends: boolean;
  allowVoice: boolean;
  allowVideo: boolean;
  allowStream: boolean;
  allowCreateGuild: boolean;
  allowJoinGuilds: boolean;
  allowMessaging: boolean;
  dmPolicy: 'none' | 'friends' | 'all';
  filterProfanity: boolean;
}>;

export async function setRestrictions(parentId: bigint, childId: bigint, patch: RestrictionPatch) {
  await assertParentOf(parentId, childId);
  await db
    .insert(schema.childRestrictions)
    .values({ childId, ...patch })
    .onConflictDoUpdate({
      target: schema.childRestrictions.childId,
      set: { ...patch, updatedAt: new Date() },
    });
  // Live-apply on the child's devices instead of at their next cold start.
  await notifySupervisionChanged(childId);
  return getRestrictions(childId);
}

// ── Blocked guilds ───────────────────────────────────────────────────────

export async function listBlockedGuildIds(childId: bigint): Promise<string[]> {
  const rows = await db
    .select({ guildId: schema.childBlockedGuilds.guildId })
    .from(schema.childBlockedGuilds)
    .where(eq(schema.childBlockedGuilds.childId, childId))
    .orderBy(schema.childBlockedGuilds.guildId);
  return rows.map((r) => r.guildId.toString());
}

export async function setGuildBlocked(
  parentId: bigint,
  childId: bigint,
  guildId: bigint,
  blocked: boolean,
) {
  await assertParentOf(parentId, childId);
  const gone = blocked ? await blockGuild(parentId, childId, guildId) : [];
  if (!blocked) await db.delete(schema.childBlockedGuilds).where(guildBlock(childId, guildId));
  // blockedGuildIds rides the same snapshot, so a block/unblock reaches the
  // child's UI as fast as a restriction change does.
  await notifySupervisionChanged(childId);
  const { announceLeave } = await import('./joins');
  for (const userId of gone) await announceLeave(guildId, userId);
}

const guildBlock = (childId: bigint, guildId: bigint) =>
  and(eq(schema.childBlockedGuilds.childId, childId), eq(schema.childBlockedGuilds.guildId, guildId));

/**
 * What a guardian may know of: a server that everybody can find, that one of the
 * two is in, or that the child was in or has asked for. A block of any other
 * would tell them that it is there, and its name.
 */
function mayBeBlocked(parentId: bigint, childId: bigint) {
  const { guilds: g, guildMembers: m, auditLogEntries: deed, childRequests: r, childBlockedGuilds: b } = schema;
  return or(
    eq(g.discoverable, true),
    exists(db.select().from(m).where(and(eq(m.guildId, g.id), inArray(m.userId, [parentId, childId])))),
    exists(db.select().from(deed).where(and(eq(deed.guildId, g.id), eq(deed.actorId, childId)))),
    exists(db.select().from(r).where(and(eq(r.guildId, g.id), eq(r.childId, childId)))),
    exists(db.select().from(b).where(and(eq(b.guildId, g.id), eq(b.childId, childId)))),
  );
}

/**
 * A block wins: it takes the child out of the server, for everybody there as if
 * they had left. Not out of one of their own: a server has its owner in it.
 * Who went.
 */
async function blockGuild(parentId: bigint, childId: bigint, guildId: bigint): Promise<bigint[]> {
  return db.transaction(async (tx) => {
    // Every way in takes this too. Whoever is just coming in goes again, and
    // whoever comes after this finds the block.
    await holdMembership(tx, guildId, childId);
    // Nobody hands it to them meanwhile.
    const [guild] = await tx
      .select({ id: schema.guilds.id, ownerId: schema.guilds.ownerId })
      .from(schema.guilds)
      .where(and(eq(schema.guilds.id, guildId), isNull(schema.guilds.deletedAt), mayBeBlocked(parentId, childId)))
      .for('share');
    // The same as for one that never was.
    if (!guild) throw new AppError('NOT_FOUND', 'This was just deleted');
    const gone = await leaveWithBots(tx, guild, childId);
    // Only now: the deletion of their account takes the membership first, and
    // then the account, which this row names.
    await tx.insert(schema.childBlockedGuilds).values({ childId, guildId }).onConflictDoNothing();
    await mustStillBeThere(tx, childId);
    return gone;
  });
}

/** Servers a child is kept out of, for its guardians. */
export async function listBlockedGuilds(childId: bigint) {
  return db
    .select({ id: schema.guilds.id, name: schema.guilds.name, iconUrl: schema.guilds.iconUrl })
    .from(schema.childBlockedGuilds)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.childBlockedGuilds.guildId))
    .where(and(eq(schema.childBlockedGuilds.childId, childId), isNull(schema.guilds.deletedAt)))
    .orderBy(schema.guilds.id);
}

/** Enforcement: is this guild off-limits for this (supervised) user? */
export async function isGuildBlockedForChild(
  childId: bigint,
  guildId: bigint,
  exec: DbHandle = db,
): Promise<boolean> {
  const parents = await getActiveParentIds(childId, exec);
  if (parents.length === 0) return false;
  const [row] = await exec
    .select({ g: schema.childBlockedGuilds.guildId })
    .from(schema.childBlockedGuilds)
    .where(guildBlock(childId, guildId))
    .limit(1);
  return !!row;
}

// ── Approval requests ────────────────────────────────────────────────────

const MAX_OPEN_REQUESTS = 50;

async function saveRequest(request: typeof schema.childRequests.$inferInsert): Promise<void> {
  await db.transaction(async (tx) => {
    const open = await tx.$count(
      schema.childRequests,
      and(eq(schema.childRequests.childId, request.childId), eq(schema.childRequests.status, 'pending'), not(requestRanOut)),
    );
    if (open >= MAX_OPEN_REQUESTS) {
      throw errors.badRequest(`${MAX_OPEN_REQUESTS} of your requests are still waiting for an answer`);
    }
    await tx.insert(schema.childRequests).values(request);
    await mustStillBeThere(tx, request.childId, ...(request.targetUserId ? [request.targetUserId] : []));
  });
}

export async function createFriendApproval(childId: bigint, targetUserId: bigint, note?: string) {
  // Must actually be supervised + restricted, else there's nothing to approve.
  const restr = await getEffectiveRestrictions(childId);
  if (!restr || restr.canAddFriends) {
    throw errors.badRequest('You can add this friend yourself');
  }
  const id = nextSnowflake();
  await saveRequest({ id, childId, type: 'friend', targetUserId, note: note ?? null });
  await askGuardians(childId, 'friend', async () => `add ${await displayNameFor(targetUserId)}`);
  return id.toString();
}

/** Something waits for the answer of a guardian. It does so even if none hears
 *  of it now. `label` is what they would allow. */
async function askGuardians(childId: bigint, kind: 'friend' | 'guild' | 'guardian', label: () => Promise<string>): Promise<void> {
  try {
    dispatch.familyRequestCreate({
      parentIds: await getActiveParentIds(childId),
      childId,
      childName: await displayNameFor(childId),
      kind,
      label: await label(),
    });
  } catch {
    /* best-effort */
  }
}

export async function createGuildApproval(
  childId: bigint,
  inviteCode: string,
  guildId: bigint | null,
  note?: string,
) {
  if (!(await getEffectiveRestrictions(childId))) {
    throw errors.badRequest('You can join this server yourself');
  }
  const id = nextSnowflake();
  await saveRequest({ id, childId, type: 'guild', inviteCode, guildId, note: note ?? null });
  await askGuardians(childId, 'guild', async () => {
    const [guild] = guildId ? await db.select({ name: schema.guilds.name }).from(schema.guilds).where(eq(schema.guilds.id, guildId)).limit(1) : [];
    return guild?.name ? `join “${guild.name}”` : 'join a server';
  });
  return id.toString();
}

const reqUser = {
  id: schema.users.id,
  username: schema.users.username,
  displayName: schema.users.displayName,
  avatarUrl: schema.users.avatarUrl,
};

/** A yes to it would not pass: that person is blocked by the child's side, or
 *  the child is kept out of that server. Whether the other one has blocked the
 *  child is for nobody to know. */
const isBlocked = sql<boolean>`EXISTS (SELECT 1 FROM relationships r
  WHERE r.user_id = ${schema.childRequests.childId} AND r.target_id = ${schema.childRequests.targetUserId} AND r.type = 'blocked')
  OR EXISTS (SELECT 1 FROM child_blocked_guilds b WHERE b.child_id = ${schema.childRequests.childId}
    AND b.guild_id = coalesce(${schema.childRequests.guildId}, (SELECT i.guild_id FROM invites i WHERE i.code = ${schema.childRequests.inviteCode})))`;

/** Pending approval requests across all of a parent's supervised children. */
export async function listParentRequests(parentId: bigint) {
  const childIds = await getActiveChildIds(parentId);
  if (childIds.length === 0) return [];
  const rows = await db
    .select({
      id: schema.childRequests.id,
      type: schema.childRequests.type,
      note: schema.childRequests.note,
      createdAt: schema.childRequests.createdAt,
      inviteCode: schema.childRequests.inviteCode,
      guildId: schema.childRequests.guildId,
      childId: schema.childRequests.childId,
      childUsername: schema.users.username,
      childDisplayName: schema.users.displayName,
      isBlocked,
    })
    .from(schema.childRequests)
    .innerJoin(schema.users, eq(schema.users.id, schema.childRequests.childId))
    .where(
      and(
        inArray(schema.childRequests.childId, childIds),
        eq(schema.childRequests.status, 'pending'),
        not(requestRanOut),
      ),
    )
    .orderBy(desc(schema.childRequests.createdAt), desc(schema.childRequests.id))
    .limit(MAX_CHILDREN_PER_PARENT * MAX_OPEN_REQUESTS);

  // Hydrate friend targets + guild names in small follow-up queries.
  const targetIds = await db
    .select({ id: schema.childRequests.id, targetUserId: schema.childRequests.targetUserId })
    .from(schema.childRequests)
    .where(inArray(schema.childRequests.id, rows.map((r) => r.id)));
  const targetByReq = new Map(targetIds.map((t) => [t.id.toString(), t.targetUserId]));
  const distinctTargets = [...new Set(targetIds.map((t) => t.targetUserId).filter((x): x is bigint => x !== null))];
  const targetUsers = distinctTargets.length
    ? await db.select(reqUser).from(schema.users).where(inArray(schema.users.id, distinctTargets))
    : [];
  const targetUserById = new Map(targetUsers.map((u) => [u.id.toString(), u]));

  const guildIds = [...new Set(rows.map((r) => r.guildId).filter((x): x is bigint => x !== null))];
  const guildRows = guildIds.length
    ? await db
        .select({ id: schema.guilds.id, name: schema.guilds.name })
        .from(schema.guilds)
        .where(inArray(schema.guilds.id, guildIds))
    : [];
  const guildById = new Map(guildRows.map((g) => [g.id.toString(), g.name]));

  return rows.map((r) => {
    const tid = targetByReq.get(r.id.toString());
    const tu = tid ? targetUserById.get(tid.toString()) : null;
    return {
      id: r.id.toString(),
      type: r.type,
      note: r.note,
      createdAt: r.createdAt,
      child: {
        id: r.childId.toString(),
        username: r.childUsername,
        displayName: r.childDisplayName,
      },
      target: tu ? { id: tu.id.toString(), username: tu.username, displayName: tu.displayName } : null,
      guild: r.guildId ? { id: r.guildId.toString(), name: guildById.get(r.guildId.toString()) ?? null } : null,
      inviteCode: r.inviteCode,
      ...(r.isBlocked ? { isBlocked: true } : {}),
    };
  });
}

/**
 * A block wins over a yes, unless the yes lifts it (`unblock`). Each of these
 * is one transaction with the answer, under the lock that such a block takes
 * too: whoever comes last wins, and nothing of it is left if it can't be.
 */
export async function approveRequest(parentId: bigint, requestId: bigint, unblock = false) {
  const [req] = await db
    .select()
    .from(schema.childRequests)
    .where(and(eq(schema.childRequests.id, requestId), not(requestRanOut)))
    .limit(1);
  // Nobody else learns that there is one.
  if (!req || req.status !== 'pending' || !(await isParentOf(parentId, req.childId))) {
    throw errors.badRequest('Request not found');
  }
  const answer = (tx: Tx) => answerRequest(tx, parentId, requestId, 'approved');

  if (req.type === 'friend' && req.targetUserId) {
    const { limitFriendRequests, sendFriendRequest } = await import('./relationships');
    await limitFriendRequests(req.childId);
    await sendFriendRequest(req.childId, req.targetUserId, { unblock, answer });
  } else if (req.guildId || req.inviteCode) {
    const { announceJoin, limitJoins } = await import('./joins');
    await limitJoins(req.childId);
    const { joined, lifted } = await db.transaction(async (tx) => {
      const guildId = req.guildId ?? (await guildOfInvite(tx, req.inviteCode!));
      await holdMembership(tx, guildId, req.childId);
      if (!unblock && (await isGuildBlockedForChild(req.childId, guildId, tx))) throw blockedForThem();
      // Key the join on the STABLE guild id (resolved + stored when the child
      // made the request), NOT the mutable invite code — which may have been
      // revoked / expired / regenerated since, breaking or mis-associating an
      // otherwise-valid approval. Fall back to the invite code only for legacy
      // rows that never resolved a guild id at request time.
      const { joinGuildByApproval, acceptInvite } = await import('./invites');
      const joined = req.guildId
        ? await joinGuildByApproval(guildId, req.childId, tx)
        : await acceptInvite(req.inviteCode!, req.childId, tx);
      // Only now: the deletion of their account takes the membership and the
      // account first, and then these two.
      const lifted = unblock && (await tx.delete(schema.childBlockedGuilds).where(guildBlock(req.childId, guildId)).returning()).length > 0;
      await answer(tx);
      return { joined, lifted };
    });
    // Before they come in: their apps show nothing of a server that is blocked.
    if (lifted) await notifySupervisionChanged(req.childId);
    if (!joined.alreadyMember) await announceJoin(joined.guildId, req.childId);
  } else {
    await db.transaction(answer);
  }
}

async function guildOfInvite(tx: Tx, code: string): Promise<bigint> {
  const [invite] = await tx
    .select({ guildId: schema.invites.guildId })
    .from(schema.invites)
    .where(eq(schema.invites.code, code));
  if (!invite) throw errors.notFound('Invite');
  return invite.guildId;
}

/** The first answer counts. For whoever comes later, also at the same moment,
 *  there is nothing to answer any more. */
async function answerRequest(exec: DbHandle, parentId: bigint, requestId: bigint, status: 'approved' | 'denied') {
  const answered = await exec
    .update(schema.childRequests)
    .set({ status, resolvedAt: new Date() })
    .where(
      and(
        eq(schema.childRequests.id, requestId),
        eq(schema.childRequests.status, 'pending'),
        not(requestRanOut),
        inArray(schema.childRequests.childId, await getActiveChildIds(parentId, exec)),
      ),
    )
    .returning({ id: schema.childRequests.id });
  // Nobody else learns that there is one.
  if (answered.length === 0) throw errors.badRequest('Request not found');
}

export const denyRequest = (parentId: bigint, requestId: bigint) =>
  answerRequest(db, parentId, requestId, 'denied');

// ── Watch words + flagging ───────────────────────────────────────────────

export async function listWatchWords(parentId: bigint, childId: bigint): Promise<string[]> {
  await assertParentOf(parentId, childId);
  const rows = await db
    .select({ word: schema.childWatchWords.word })
    .from(schema.childWatchWords)
    .where(eq(schema.childWatchWords.childId, childId))
    .orderBy(schema.childWatchWords.word);
  return rows.map((r) => r.word);
}

/** For each child, whoever of the guardians adds them: every message is looked
 *  through for all of them. */
const MAX_WATCH_WORDS = 500;

export async function addWatchWord(parentId: bigint, childId: bigint, input: string) {
  await assertParentOf(parentId, childId);
  // Accept a single word or a comma-separated list. Normalize each:
  // trim, lowercase, drop empties, cap length, dedupe.
  const words = [
    ...new Set(
      input
        .split(',')
        .map((w) => w.trim().toLowerCase())
        .filter((w) => w.length > 0 && w.length <= 64),
    ),
  ];
  if (words.length === 0) throw errors.badRequest('Enter at least one word');
  await db.transaction(async (tx) => {
    // One at a time, or two guardians could both find room for theirs.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`watch-words:${childId}`}, 0))`);
    await tx
      .insert(schema.childWatchWords)
      .values(words.map((word) => ({ childId, word })))
      .onConflictDoNothing();
    if ((await tx.$count(schema.childWatchWords, eq(schema.childWatchWords.childId, childId))) > MAX_WATCH_WORDS) {
      throw errors.badRequest(`You can watch for up to ${MAX_WATCH_WORDS} words`);
    }
  });
  return listWatchWords(parentId, childId);
}

export async function removeWatchWord(parentId: bigint, childId: bigint, word: string) {
  await assertParentOf(parentId, childId);
  await db
    .delete(schema.childWatchWords)
    .where(
      and(
        eq(schema.childWatchWords.childId, childId),
        eq(schema.childWatchWords.word, word.trim().toLowerCase()),
      ),
    );
  return listWatchWords(parentId, childId);
}

async function watchWordsFor(childId: bigint): Promise<string[]> {
  const rows = await db
    .select({ word: schema.childWatchWords.word })
    .from(schema.childWatchWords)
    .where(eq(schema.childWatchWords.childId, childId))
    .orderBy(asc(schema.childWatchWords.word));
  return rows.map((r) => r.word);
}

/**
 * Scan a newly-created message against the watch words of any supervised
 * child it touches, and record flags. Best-effort + fire-and-forget from
 * the caller — must never block or fail a send.
 *
 *   • SENT: the author is a supervised child → check the author's words.
 *   • RECEIVED: a 1:1 DM where the OTHER party is a supervised child →
 *     check that child's words. (Supervised DMs are plaintext, so the
 *     content is readable here.)
 *
 * Guild "received" is intentionally out of scope — it would mean scanning
 * every channel member per message, which is both expensive and noisy.
 */
// Process-level cache of the ids of children under ACTIVE supervision. The
// per-message flag scan runs (fire-and-forget) on EVERY message send, so
// without this an instance with NO parental controls still paid 1 query per
// guild message and 2-3 per DM. The fast path below short-circuits when this
// set is empty (the common case) or doesn't contain the candidate. 15s TTL —
// a newly supervised child starts being scanned within that window.
let supervisedChildIdsCache: Set<bigint> | null = null;
let supervisedChildIdsCacheAt = 0;
const SUPERVISED_CACHE_MS = 15_000;

async function getSupervisedChildIds(): Promise<Set<bigint>> {
  if (supervisedChildIdsCache && Date.now() - supervisedChildIdsCacheAt < SUPERVISED_CACHE_MS) {
    return supervisedChildIdsCache;
  }
  let ids: Set<bigint>;
  try {
    const rows = await db
      .selectDistinct({ childId: schema.parentChildLinks.childId })
      .from(schema.parentChildLinks)
      .where(eq(schema.parentChildLinks.status, 'active'));
    ids = new Set(rows.map((r) => r.childId));
  } catch {
    // Table missing (migration not applied) → treat as no supervision active.
    ids = new Set();
  }
  supervisedChildIdsCache = ids;
  supervisedChildIdsCacheAt = Date.now();
  return ids;
}

export async function scanMessageForFlags(input: {
  messageId: bigint;
  channelId: bigint;
  channelType: string;
  authorId: bigint | null;
  content: string;
  /** For an edit: the content before it. Words already present there were
   *  scanned (and flagged) when that version was posted, so only newly added
   *  words raise a flag. */
  previousContent?: string;
}): Promise<void> {
  const content = (input.content || '').toLowerCase();
  if (!content.trim() || !input.authorId) return;
  const previous = (input.previousContent ?? '').toLowerCase();

  // Fast path: no children under active supervision → nothing to scan, zero
  // queries. (This is the steady state for most self-hosted instances.)
  const supervised = await getSupervisedChildIds();
  if (supervised.size === 0) return;

  const candidates: Array<{ childId: bigint; direction: 'sent' | 'received' }> = [
    { childId: input.authorId, direction: 'sent' },
  ];
  if (input.channelType === 'dm') {
    const { getOtherRecipient } = await import('./dms');
    const peer = await getOtherRecipient(input.channelId, input.authorId);
    if (peer) candidates.push({ childId: peer, direction: 'received' });
  }

  for (const cand of candidates) {
    if (!supervised.has(cand.childId)) continue; // not a supervised child
    const words = await watchWordsFor(cand.childId);
    if (words.length === 0) continue;
    const parents = await getActiveParentIds(cand.childId);
    if (parents.length === 0) continue; // not supervised (cache raced a revoke)
    const matched = [
      ...new Set(words.filter((w) => content.includes(w) && !previous.includes(w))),
    ];
    if (matched.length === 0) continue;
    const matchedWord = cutText(matched.join(', '), 200);
    await db.insert(schema.flaggedMessages).values({
      id: nextSnowflake(),
      childId: cand.childId,
      messageId: input.messageId,
      channelId: input.channelId,
      matchedWord,
      direction: cand.direction,
    });
    // Push to the supervising parent(s) so the flag surfaces live.
    try {
      const childName = await displayNameFor(cand.childId);
      dispatch.familyFlagCreate({
        parentIds: parents,
        childId: cand.childId,
        childName,
        matchedWord,
        direction: cand.direction,
      });
    } catch {
      /* notification is best-effort */
    }
  }
}

export async function listFlags(parentId: bigint, childId: bigint, limit = 100) {
  await assertParentOf(parentId, childId);
  const rows = await db
    .select({
      id: schema.flaggedMessages.id,
      messageId: schema.flaggedMessages.messageId,
      channelId: schema.flaggedMessages.channelId,
      matchedWord: schema.flaggedMessages.matchedWord,
      direction: schema.flaggedMessages.direction,
      createdAt: schema.flaggedMessages.createdAt,
      reviewedAt: schema.flaggedMessages.reviewedAt,
      content: schema.messages.content,
      authorId: schema.messages.authorId,
    })
    .from(schema.flaggedMessages)
    .leftJoin(schema.messages, eq(schema.messages.id, schema.flaggedMessages.messageId))
    .where(
      and(
        eq(schema.flaggedMessages.childId, childId),
        // Reviewed flags drop off the alert list — once the parent has
        // seen one it's cleared and won't resurface on refresh.
        isNull(schema.flaggedMessages.reviewedAt),
      ),
    )
    .orderBy(desc(schema.flaggedMessages.createdAt), desc(schema.flaggedMessages.id))
    .limit(limit);
  return rows.map((r) => ({
    id: r.id.toString(),
    messageId: r.messageId.toString(),
    channelId: r.channelId.toString(),
    matchedWord: r.matchedWord,
    direction: r.direction,
    createdAt: r.createdAt,
    reviewed: r.reviewedAt !== null,
    byChild: r.authorId !== null && r.authorId === childId,
    snippet: r.content ? cutText(r.content, 280) : null,
  }));
}

export async function markFlagReviewed(parentId: bigint, flagId: bigint) {
  // In one statement, so that somebody else's flag is no different from none:
  // which messages are flagged is for the guardians alone.
  const seen = await db
    .update(schema.flaggedMessages)
    .set({ reviewedAt: new Date() })
    .where(
      and(
        eq(schema.flaggedMessages.id, flagId),
        inArray(schema.flaggedMessages.childId, await getActiveChildIds(parentId)),
      ),
    )
    .returning({ id: schema.flaggedMessages.id });
  if (seen.length === 0) throw errors.badRequest('Flag not found');
}
