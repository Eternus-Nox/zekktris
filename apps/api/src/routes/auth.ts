/**
 * Auth routes
 * -----------
 * POST /api/v1/auth/register   create account, auto-login
 * POST /api/v1/auth/login      sign in with email + password
 * POST /api/v1/auth/refresh    exchange refresh cookie for new access token
 * POST /api/v1/auth/logout     revoke current session, clear cookie
 */

import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { codedError } from '../lib/clientCodes';
import { validate } from '../lib/validate';
import { z } from 'zod';
import { and, desc, eq, gt, isNull, lt } from 'drizzle-orm';
import { db, schema, isUniqueViolation, takenOfAccount } from '../db';
import { isCurrentlyBanned } from '../services/instanceBans';
import { errors } from '../errors';
import { log } from '../log';
import { nextSnowflake } from '../snowflake';
import { hashPassword, verifyPassword } from '../auth/passwords';
import { assertStepUp, assertStepUpPassword } from '../auth/stepUp';
import { signAccessToken, signIntentToken } from '../auth/tokens';
import * as twoFactor from '../services/twoFactor';
import {
  createSession,
  findActiveSessionByRefreshToken,
  rotateSession,
  revokeSession,
  revokeAllUserSessions,
  cancelWhatSessionsLeft,
  getSession,
  detectRefreshTokenReuse,
  recoverRotatedRefreshToken,
} from '../auth/sessions';
import { noteRecoveredRotation } from '../auth/refresh-replay';
import { logEvent } from '../services/security';
import { issueEmailVerification } from '../services/emailVerification';
import {
  setRefreshCookie,
  clearRefreshCookie,
  readRefreshCookie,
} from '../auth/cookies';
import { gateSignup, refundSignupCode } from '../auth/signup';
import { toSelfUser } from '../lib/dto';
import { getApp, getClientIp, getUserAgent } from '../lib/request';
import {
  requireAuth,
  requireUserId,
  requireSessionId,
  requireHumanSession,
  assertSessionLive,
  isSessionLive,
} from '../auth/middleware';
import { isReservedEmailDomain, snowflakeSchema } from '../lib/validation';
import {
  registrationOptions,
  verifyRegistration,
  authenticationOptions,
  verifyAuthentication,
  isCredentialId,
} from '../lib/webauthn';
import { challengeStore, newChallengeId } from '../auth/webauthn-challenges';
import { quickLoginStore } from '../auth/quick-login-store';
import {
  deviceLoginStore,
  normalizeUserCode,
  formatUserCode,
  guessPlatform,
  sanitizeDeviceName,
  parseLocale,
  sameNetwork,
} from '../auth/device-login-store';
import { RateLimiter } from '../lib/rateLimit';
import {
  emailSchema,
  newEmailSchema,
  passwordSchema,
  usernameSchema,
  displayNameSchema,
} from '../lib/validation';
import { ageOnDate, MIN_SIGNUP_AGE } from '../lib/age';
import { env } from '../env';
import { ACHIEVEMENT_CATALOG } from '../services/achievements';

export const authRouter = new Hono();

// ── Rate limiters (in-memory, per-process) ─────────────────────────────────
//   - login per email: 10 attempts / 15 min
//   - login per IP:    50 attempts / 15 min
//   - register per IP:  5 attempts / 1 hour
const loginByEmail = new RateLimiter(10, 15 * 60_000, 'login-email');
const loginByIp = new RateLimiter(50, 15 * 60_000, 'login-ip');
const registerByIp = new RateLimiter(5, 60 * 60_000, 'register-ip');
// Second-factor guesses get their own per-USER budget. The per-email limiter
// alone can't be the 2FA throttle: the legitimate no-code → code two-step
// would double-charge it, and any path that refunds it for UX reopens
// distributed brute-force of the 6-digit space.
const twoFactorByUser = new RateLimiter(5, 15 * 60_000, 'login-2fa-user');
// Confirm-email-change consumes a token — throttle per IP like verify-email so
// the token space can't be brute-forced (every other token-consume endpoint has
// a limiter; this one was missing).
const confirmEmailChangeByIp = new RateLimiter(50, 60 * 60_000, 'confirm-email-change-ip');
// Quick-login (log in on another device): generating is per-USER (guards
// re-randomize spam); redeeming is per-IP (brute-force guard on the 16-digit
// code, on top of single-use + 90s TTL).
// DEPRECATED — see the /quick-login/* block below. Delete with those routes.
const quickLoginCreateByUser = new RateLimiter(15, 60_000, 'quicklogin-create');
const quickLoginRedeemByIp = new RateLimiter(15, 15 * 60_000, 'quicklogin-redeem-ip');
// Device-approval login (the inverted flow — the LOGGED-OUT device asks, the
// logged-in phone approves). Four different things need throttling here:
//   start   per IP   — cheap to call and allocates store entries; a flood guard.
//   poll    per IP    — also a flood guard, NOT a brute-force guard: the
//                       deviceCode is 256 bits, so guessing is not the threat;
//                       resource abuse is. Generous enough for a large NAT
//                       (a single attempt polls ~60 times over its 5-min life).
//   lookup  per USER — THIS is the userCode brute-force guard. The userCode is
//                      only ~40 bits, and lookup is the only oracle that says
//                      whether one exists. 20/min per authenticated user means
//                      an attacker needs ~1e11 accounts-minutes per hit.
//   decide  per USER — approve+deny share a budget; same reasoning as lookup.
const deviceLoginStartByIp = new RateLimiter(10, 15 * 60_000, 'devicelogin-start-ip');
const deviceLoginPollByIp = new RateLimiter(600, 15 * 60_000, 'devicelogin-poll-ip');
const deviceLoginLookupByUser = new RateLimiter(20, 60_000, 'devicelogin-lookup-user');
const deviceLoginDecideByUser = new RateLimiter(20, 60_000, 'devicelogin-decide-user');

/**
 * The session that was signed out in a browser, by its id. The cookie alone
 * doesn't say: it is the browser's, for all of its tabs, and by the time we
 * hear of a sign-out it can be the next person's.
 */
const ENDED_SESSION = 'x-ended-session';

/**
 * Ends the session that the browser or app has a cookie of. False if that is
 * another one than the page has named.
 */
async function endSessionOfCookie(c: Context): Promise<boolean> {
  const token = readRefreshCookie(c);
  if (!token) return true;
  const session = await findActiveSessionByRefreshToken(token);
  // A refresh still on its way back when the tab signed out has replaced
  // this token already. Its session is the one being signed out all the
  // same; left alone it stayed valid for a month, and kept its push.
  const id = session?.id ?? (await detectRefreshTokenReuse(token))?.sessionId;
  if (id === undefined) return true;
  const named = c.req.header(ENDED_SESSION);
  if (named !== undefined && named !== id.toString()) return false;
  await revokeSession(id);
  return true;
}

/**
 * Signs this browser or app in. If somebody signed out there and we haven't
 * heard of it yet, their session ends with that: its cookie, by which it could
 * still be ended, is replaced. (Not without being told: Safari gives a copy of
 * its cookie to a web app that is put on the Home Screen, and stays signed in.)
 *
 * `user` is as we found them when they showed who they are. `by` is the session
 * whose word let them in here, if it was one.
 */
async function signIn(c: Context, user: typeof schema.users.$inferSelect, by: bigint | null = null): Promise<string> {
  if (c.req.header(ENDED_SESSION) !== undefined) await endSessionOfCookie(c);
  const { session, refreshToken } = await createSession({
    userId: user.id,
    userAgent: getUserAgent(c),
    app: getApp(c),
    ipAddress: getClientIp(c),
  });
  // Whoever shuts them out ends all of their sessions, if need be after another
  // password or a ban. Either they find this one as well, or we find what they
  // did. The password alone doesn't say it: with the word of another session it
  // is read after that was given, and it can stay the same.
  const [now] = await db
    .select()
    .from(schema.users)
    .where(and(eq(schema.users.id, user.id), isNull(schema.users.deletedAt)));
  if (
    !now ||
    now.passwordHash !== user.passwordHash ||
    isCurrentlyBanned(now) ||
    (by !== null && !(await isSessionLive(user.id, by)))
  ) {
    await revokeSession(session.id);
    throw errors.invalidCredentials();
  }
  setRefreshCookie(c, refreshToken);
  return signAccessToken({ userId: user.id, sessionId: session.id });
}

// ───────────────────────────────────────────────────────────────────────────
// POST /register
// ───────────────────────────────────────────────────────────────────────────

// Age helpers (MIN_SIGNUP_AGE under-13 reject; ageOnDate) live in lib/age.ts
// so the minor-supervision lifecycle reuses the exact same age math.

// YYYY-MM-DD, a real calendar date, not in the future, sane lower bound, and
// at least MIN_SIGNUP_AGE years old. The age check lives in the schema so it
// surfaces as a normal 400 with a clear message the client can show.
const dateOfBirthSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter your date of birth.')
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    // Round-trip guards against non-calendar dates (e.g. 2011-02-30 → Mar 2).
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, 'Enter a valid date of birth.')
  .refine((s) => {
    const year = Number(s.slice(0, 4));
    return year >= 1900;
  }, 'Enter a valid date of birth.')
  .refine((s) => ageOnDate(s, new Date()) >= MIN_SIGNUP_AGE, {
    message: `You must be at least ${MIN_SIGNUP_AGE} years old to use Zekktris.`,
  });

const registerSchema = z.object({
  // An address being claimed: never one under a reserved domain (see
  // newEmailSchema). Login and forgot-password keep emailSchema, so an
  // account that already holds one can still sign in.
  email: newEmailSchema,
  username: usernameSchema,
  displayName: displayNameSchema,
  password: passwordSchema,
  dateOfBirth: dateOfBirthSchema,
  /** Required when ALLOW_REGISTRATION === 'invite-only'. */
  code: z.string().trim().min(1).max(64).optional(),
});

authRouter.post('/register', validate('json', registerSchema), async (c) => {
  const body = c.req.valid('json');
  const ip = getClientIp(c);

  if (ip) {
    const r = await registerByIp.consume(ip);
    if (!r.ok) throw errors.rateLimited(Math.ceil(r.retryAfterMs / 1000));
  }

  // Apply registration policy *before* DB writes (avoids leaking timing info
  // about whether an email is already taken to anonymous attackers when
  // registration is closed/invite-only).
  await gateSignup({ email: body.email, code: body.code });

  try {
    // Identity fields must not contain vulgar words (blocked OR watch) — a
    // username / display name is visible next to everything the user does.
    const { containsListedWord } = await import('../services/security');
    if (await containsListedWord(body.username)) {
      throw errors.badRequest('That username contains a word that isn’t allowed.');
    }
    if (await containsListedWord(body.displayName)) {
      throw errors.badRequest('That display name contains a word that isn’t allowed.');
    }

    // Insert; rely on DB unique constraints to detect duplicates atomically.
    const passwordHash = await hashPassword(body.password);
    const id = nextSnowflake();
    const [user] = await db
      .insert(schema.users)
      .values({
        id,
        email: body.email,
        username: body.username,
        displayName: body.displayName,
        passwordHash,
        dateOfBirth: body.dateOfBirth,
        // Locked at signup — declared their age here; only an admin can reset
        // it. (Prevents a minor signing up honestly then flipping to 18.)
        dobLocked: true,
        // Seed the achievement ledger as initialized: a brand-new account has
        // nothing earned yet, so every achievement it earns from here on is a
        // real, notifiable unlock (no silent backfill needed) — at this
        // catalog too, or its first sync would be a catalog backfill.
        achievementsSeeded: true,
        achievementsCatalog: ACHIEVEMENT_CATALOG,
      })
      .returning();
    if (!user) throw errors.internal('User creation returned no row');

    // Email verification gate. When email is configured, the account
    // starts unverified and we send a verification link. When email
    // ISN'T configured there's no way to verify, so we mark verified
    // immediately — otherwise the account could never be used. That proves
    // nothing about the address, so email_proven_at stays NULL: if the
    // server gets mail later, whatever needs proof (guardian requests by
    // email, a reset's reclaim) still treats the address as unproven.
    const { isEmailConfigured, mailErrorForLog } = await import('../services/email');
    let verifiedUser = user;
    if (isEmailConfigured()) {
      // Fire-and-forget so signup isn't blocked on SMTP, but log at ERROR (not
      // warn): a failure here leaves a freshly-created account unverified with
      // no email — ops needs to see it. The user can recover via
      // /resend-verification.
      void issueEmailVerification(user.id, user.email).catch((err) =>
        // The error's kind only: an SMTP error message can quote the address.
        log.error('signup verification email failed — account created but unverified', {
          userId: user.id.toString(),
          ...mailErrorForLog(err),
        }),
      );
    } else {
      const [u] = await db
        .update(schema.users)
        .set({ emailVerified: true })
        .where(eq(schema.users.id, user.id))
        .returning();
      if (u) verifiedUser = u;
      // First account on a fresh self-hosted server, registered with
      // BOOTSTRAP_ADMIN_EMAIL → admin now, not after a restart.
      const { promoteIfBootstrapAdmin } = await import('../bootstrap-admin');
      if (await promoteIfBootstrapAdmin(user.id)) verifiedUser = { ...verifiedUser, isAdmin: true };
    }

    const accessToken = await signIn(c, user);
    log.info('user registered', { userId: user.id.toString() });

    return c.json(
      {
        user: toSelfUser(verifiedUser),
        accessToken,
        expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
      },
      201,
    );
  } catch (err: unknown) {
    // Registration failed after gateSignup consumed an invite-code use —
    // refund it so a failed attempt (duplicate email/username, a word that
    // isn't allowed) doesn't permanently burn a redemption. Best-effort; see
    // refundSignupCode.
    if (env.ALLOW_REGISTRATION === 'invite-only' && body.code) {
      await refundSignupCode(body.code).catch(() => undefined);
    }
    // Different message for email vs username makes the form UX nicer.
    const taken = takenOfAccount(err);
    if (taken === 'email') throw errors.conflict('Email is already registered');
    if (taken === 'username') throw errors.conflict('Username is already taken');
    throw err;
  }
});

// ───────────────────────────────────────────────────────────────────────────
// POST /login
// ───────────────────────────────────────────────────────────────────────────

const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(1024), // Don't apply min-length here — leak-free errors
  /** TOTP or recovery code for accounts with 2FA enabled. Optional
      on the first call — when omitted but 2FA is on, the response
      is a 401 with `requires2FA: true` and the client re-submits
      with the user-entered code. We deliberately keep this as one
      endpoint (rather than a separate /login/verify) to avoid
      stashing a half-authenticated "challenge token" anywhere;
      the password is re-sent over TLS each time. */
  code: z.string().min(1).max(32).optional(),
});

authRouter.post('/login', validate('json', loginSchema), async (c) => {
  const body = c.req.valid('json');
  const ip = getClientIp(c);

  // Rate-limit before doing the work. Per-email blocks credential stuffing
  // even if attackers rotate IPs.
  if (ip) {
    const r = await loginByIp.consume(ip);
    if (!r.ok) throw errors.rateLimited(Math.ceil(r.retryAfterMs / 1000));
  }
  {
    const r = await loginByEmail.consume(body.email);
    if (!r.ok) throw errors.rateLimited(Math.ceil(r.retryAfterMs / 1000));
  }

  // Look up user. We always compute scrypt to keep timing similar between
  // "no such user" and "wrong password" — but for a real user we use the
  // stored hash; for an unknown email we use a precomputed dummy hash.
  const rows = await db
    .select()
    .from(schema.users)
    .where(and(eq(schema.users.email, body.email), isNull(schema.users.deletedAt)))
    .limit(1);
  const user = rows[0];

  const storedHash = user?.passwordHash ?? (await getDummyHash());
  const ok = await verifyPassword(body.password, storedHash);

  if (!user || !ok) {
    throw errors.invalidCredentials();
  }

  // Reject banned accounts at the credential layer. We deliberately
  // surface a distinct error code so the client can render a
  // specific message ("This account has been disabled by an admin")
  // rather than the generic "invalid credentials" — bans aren't a
  // password-guess concealment scenario, the admin who issued the
  // ban wants the user to know they're banned.
  if (isCurrentlyBanned(user)) {
    throw errors.forbidden('This account has been disabled');
  }

  // Two-factor check. If the account has 2FA enabled, the second
  // factor must succeed before we issue a session. We treat both
  // TOTP and recovery codes as valid codes (the service handles
  // the dispatch). Failure returns 401 just like a bad password —
  // we don't distinguish "wrong password" from "bad 2FA code" to
  // avoid leaking whether the password was right.
  if (user.totpEnabled) {
    if (!body.code) {
      // Do NOT refund the per-email counter here, even though the password
      // was correct: a refund on this branch lets an attacker who knows the
      // password interleave no-code requests between wrong-code guesses and
      // keep the counter pinned at zero — unlimited distributed TOTP
      // brute-force. A legitimate 2FA login costs 2 of the 10 slots
      // (password step + code step), which leaves several full retries
      // before any lockout, and a successful login resets the counter.
      //
      // Client needs to prompt the user. Use a 401 with a hint flag
      // so the existing error-handling path takes over.
      return c.json({ requires2FA: true }, 401);
    }
    // Per-user budget for second-factor guesses, independent of email/IP.
    {
      const r = await twoFactorByUser.consume(user.id.toString());
      if (!r.ok) throw errors.rateLimited(Math.ceil(r.retryAfterMs / 1000));
    }
    const codeOk = await twoFactor.verifyForLogin({ userId: user.id, code: body.code });
    if (!codeOk) {
      throw errors.invalidCredentials();
    }
    await twoFactorByUser.reset(user.id.toString());
  }

  // Successful login — reset the per-email counter so a legitimate user
  // doesn't lock themselves out by mistyping a few times.
  await loginByEmail.reset(body.email);

  const accessToken = await signIn(c, user);
  log.info('user login', { userId: user.id.toString() });

  return c.json({
    user: toSelfUser(user),
    accessToken,
    expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Quick login — log in on another device via QR / 16-digit code
//
//   *** DEPRECATED — superseded by /auth/device-login/* below. ***
//
// This is the WEAKER direction: the code that gets DISPLAYED is also the code
// that REDEEMS a session, so "the code is the whole credential" (see the
// header of auth/quick-login-store.ts). Anyone who reads it off the screen, or
// photographs the QR, can take the account — no approval step stands in the
// way. The device-login flow below splits that into a public userCode and a
// secret deviceCode and requires an explicit approval, which is why it
// replaces this.
//
// KEPT WORKING ON PURPOSE: shipped iOS and Android builds call these three
// routes and would hard-break on removal. Do not delete them in the same pass
// that adds device-login.
//
// DELETE THIS ENTIRE BLOCK when every client in the wild has shipped
// device-login. Specifically remove, all together:
//   1. the three routes below (/quick-login/create, /cancel, /redeem)
//   2. `quickLoginCreateByUser` + `quickLoginRedeemByIp` (limiters, above)
//   3. the `quickLoginStore` import here, and the whole file
//      apps/api/src/auth/quick-login-store.ts
//   4. in packages/client/src/rest.ts: generateQuickLoginCode,
//      cancelQuickLoginCode, redeemQuickLoginCode, and the
//      '/auth/quick-login/redeem' entry in the 401-auto-refresh exemption list
//   5. the `QuickLoginCode` interface in packages/client/src/types.ts
//   6. the client call sites: iOS Session.swift / APIClient.swift /
//      AuthViews.swift / Models.swift, Android AppStore.kt /
//      SecurityScreens.kt / data/ApiClient.kt / data/model/Models.kt
// Nothing else references them.
// ───────────────────────────────────────────────────────────────────────────
// A LOGGED-IN device mints a short-lived, single-use 16-digit code (shown as
// digits + a QR that encodes a /login/device URL carrying the code). A
// LOGGED-OUT device redeems it to receive a brand-new session. Minting a code
// NEVER touches the generator's own session/cookie — it only writes to the
// ephemeral store. Codes die after 90s, on redemption (single-use), or when the
// generator leaves the section (cancel). This is an equivalent-to-password
// entry point (like passkey login) and deliberately bypasses TOTP: the
// generating device already proved possession + authentication.

// POST /auth/quick-login/create — [authed] mint (or re-randomize) a code.
// @deprecated use POST /auth/device-login/start + /approve.
authRouter.post('/quick-login/create', requireAuth, requireHumanSession, async (c) => {
  const userId = requireUserId(c);
  const sessionId = requireSessionId(c);
  const rl = await quickLoginCreateByUser.consume(userId.toString());
  if (!rl.ok) throw errors.rateLimited(Math.ceil(rl.retryAfterMs / 1000));
  // A code logs a new device in, so a session revoked a moment ago (a reset,
  // log out everywhere) must not mint one: the Bearer path doesn't read the
  // session row and the blacklist fails open.
  await assertSessionLive(userId, sessionId);
  const { code, expiresIn } = await quickLoginStore.create({
    userId: userId.toString(),
    sessionId: sessionId.toString(),
  });
  // Never log the code — it's a bearer login credential.
  return c.json({ code, expiresIn });
});

// POST /auth/quick-login/cancel — [authed] invalidate the caller's active code
// (what "leaving the quick-login section" maps to server-side).
// @deprecated use POST /auth/device-login/deny.
authRouter.post('/quick-login/cancel', requireAuth, requireHumanSession, async (c) => {
  const userId = requireUserId(c);
  await quickLoginStore.cancel(userId.toString());
  return c.json({ ok: true });
});

// POST /auth/quick-login/redeem — [PUBLIC] a logged-out device exchanges a code
// for a new session. Single-use (atomic delete), rate-limited per IP.
// @deprecated use POST /auth/device-login/poll.
authRouter.post(
  '/quick-login/redeem',
  validate('json', z.object({ code: z.string().trim().min(1).max(64) })),
  async (c) => {
    const ip = getClientIp(c);
    if (ip) {
      const rl = await quickLoginRedeemByIp.consume(ip);
      if (!rl.ok) throw errors.rateLimited(Math.ceil(rl.retryAfterMs / 1000));
    }
    // Manual entry may include spaces; the QR delivers bare digits. Strip
    // whitespace only (don't strip other chars — that could corrupt the code).
    const code = c.req.valid('json').code.replace(/\s+/g, '');
    const minter = code ? await quickLoginStore.consume(code) : null;
    if (!minter) throw errors.badRequest('That code is invalid or has expired.');

    const [user] = await db
      .select()
      .from(schema.users)
      .where(and(eq(schema.users.id, BigInt(minter.userId)), isNull(schema.users.deletedAt)))
      .limit(1);
    if (!user) throw errors.badRequest('That code is invalid or has expired.');
    // Re-check ban AFTER loading the user so a just-banned account can't be
    // handed a fresh session (mirrors /login).
    if (isCurrentlyBanned(user)) {
      throw errors.forbidden('This account has been disabled');
    }
    // As in /device-login/poll: the session that minted the code must still be
    // live. Whoever ended it doesn't want what it lets in.
    const by = minter.sessionId === null ? null : BigInt(minter.sessionId);
    if (by !== null && !(await isSessionLive(user.id, by))) {
      throw errors.badRequest('That code is invalid or has expired.');
    }

    const accessToken = await signIn(c, user, by);
    log.info('quick-login redeemed', { userId: user.id.toString() });
    return c.json({
      user: toSelfUser(user),
      accessToken,
      expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
    });
  },
);

// ───────────────────────────────────────────────────────────────────────────
// Device-approval login — the LOGGED-OUT device asks, the logged-in phone says yes
// ───────────────────────────────────────────────────────────────────────────
// The inverse of quick-login above, and the flow that replaces it. Shape:
//
//   1. new device  → POST /device-login/start   [PUBLIC]
//                    gets { userCode, deviceCode, expiresIn, interval }.
//                    It DISPLAYS userCode (and a QR encoding it) and KEEPS
//                    deviceCode in memory, never on screen.
//   2. new device  → POST /device-login/poll    [PUBLIC]  every `interval`s,
//                    presenting deviceCode.
//   3. phone       → POST /device-login/lookup  [AUTHED]  with the scanned or
//                    typed userCode → the requesting device's metadata, which
//                    it renders on the approval screen.
//   4. phone       → POST /device-login/approve [AUTHED] or /deny [AUTHED]
//   5. new device's next poll returns the session.
//
// WHY TWO CODES, and WHY THE APPROVAL SCREEN IS A SECURITY CONTROL (the
// phishing attack): see the header of auth/device-login-store.ts. Read it
// before changing anything here.
//
// Like quick-login and passkey login, an approval is an equivalent-to-password
// entry point and deliberately bypasses TOTP: the approving device already
// proved possession + authentication, and the approval is an explicit human
// act on that device.

// POST /auth/device-login/start — [PUBLIC] a logged-out device opens a request.
// Body is REQUIRED (send `{}` if you have no device name) — the JSON validator
// rejects an absent body. Returns the two codes; the deviceCode appears here
// and nowhere else, ever.
authRouter.post(
  '/device-login/start',
  validate(
    'json',
    z.object({
      /** Optional self-declared label, e.g. "Pixel 9". UNTRUSTED — it is
          sanitized and returned to the approver clearly marked as claimed by
          the device, never as a verified fact. */
      deviceName: z.string().max(64).optional(),
    }),
  ),
  async (c) => {
    const ip = getClientIp(c);
    if (ip) {
      const rl = await deviceLoginStartByIp.consume(ip);
      if (!rl.ok) throw errors.rateLimited(Math.ceil(rl.retryAfterMs / 1000));
    }
    const userAgent = getUserAgent(c);
    const started = await deviceLoginStore.start({
      declaredName: sanitizeDeviceName(c.req.valid('json').deviceName),
      userAgent,
      platform: guessPlatform(userAgent),
      ipAddress: ip,
      locale: parseLocale(c.req.header('accept-language')),
    });
    // Never log either code.
    return c.json({
      userCode: formatUserCode(started.userCode),
      deviceCode: started.deviceCode,
      expiresIn: started.expiresIn,
      interval: started.interval,
    });
  },
);

// POST /auth/device-login/poll — [PUBLIC] the new device asks for its outcome.
// Always 200 on a well-formed call: pending / slow_down / approved / denied /
// expired are normal states of a polling loop, not errors. An unknown,
// malformed or already-consumed deviceCode all answer `expired` — one uniform
// response, so this is never an oracle.
authRouter.post(
  '/device-login/poll',
  validate('json', z.object({ deviceCode: z.string().trim().min(16).max(256) })),
  async (c) => {
    const ip = getClientIp(c);
    if (ip) {
      const rl = await deviceLoginPollByIp.consume(ip);
      if (!rl.ok) throw errors.rateLimited(Math.ceil(rl.retryAfterMs / 1000));
    }
    const result = await deviceLoginStore.poll(c.req.valid('json').deviceCode);
    if (result.status !== 'approved') {
      return c.json(result);
    }

    const [user] = await db
      .select()
      .from(schema.users)
      .where(and(eq(schema.users.id, BigInt(result.userId)), isNull(schema.users.deletedAt)))
      .limit(1);
    // The grant was already consumed (single-use) — if the user vanished
    // between approval and collection there is nothing to re-try, so this is
    // terminal, not `pending`.
    if (!user) throw errors.badRequest('That request is no longer valid.');
    // Re-check the ban HERE, not at approve time: this is the moment a session
    // is actually minted, so it must see the freshest state (mirrors /login and
    // quick-login/redeem).
    if (isCurrentlyBanned(user)) {
      throw errors.forbidden('This account has been disabled');
    }
    // The session that approved must still be live: a password reset or log
    // out everywhere since the approval voids the grant along with it, so a
    // device approved before either can't sign in after it.
    const by = result.approverSessionId === null ? null : BigInt(result.approverSessionId);
    if (by !== null && !(await isSessionLive(user.id, by))) {
      throw errors.badRequest('That request is no longer valid.');
    }

    const accessToken = await signIn(c, user, by);
    log.info('device-login approved session issued', { userId: user.id.toString() });
    return c.json({
      status: 'approved' as const,
      user: toSelfUser(user),
      accessToken,
      expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
    });
  },
);

/** Shared body for the three authed routes. Normalization (uppercase, strip
    the display dash, fold O→0 and I/L→1) happens in the store helper. */
const deviceLoginUserCodeSchema = z.object({
  userCode: z.string().trim().min(1).max(32),
});

// POST /auth/device-login/lookup — [AUTHED] what am I about to approve?
//
// requireAuth runs first, so an UNAUTHENTICATED caller gets 401 before this
// handler executes and therefore learns nothing about whether a code exists.
// requireHumanSession additionally rejects bot tokens (a bot must never be
// able to enumerate or approve device logins for its user — that is exactly
// the bot-token-laundering hole documented in auth/middleware.ts).
//
// THE RESPONSE IS THE ANTI-PHISHING UI CONTRACT. `ipAddress` and `sameNetwork`
// are server-observed and unforgeable by a remote attacker; `declaredName`,
// `userAgent`, `platform` and `locale` are all claims made by the requesting
// device. The approval screen MUST show them and MUST distinguish the two
// groups. See the store header before trimming this down.
authRouter.post(
  '/device-login/lookup',
  requireAuth,
  requireHumanSession,
  validate('json', deviceLoginUserCodeSchema),
  async (c) => {
    const userId = requireUserId(c);
    const rl = await deviceLoginLookupByUser.consume(userId.toString());
    if (!rl.ok) throw errors.rateLimited(Math.ceil(rl.retryAfterMs / 1000));
    const userCode = normalizeUserCode(c.req.valid('json').userCode);
    const request = userCode ? await deviceLoginStore.findByUserCode(userCode) : null;
    if (!request) throw errors.notFound('Login request');
    return c.json({
      userCode: formatUserCode(request.userCode),
      expiresIn: Math.max(0, Math.ceil((request.expiresAt - Date.now()) / 1000)),
      device: {
        // ── claimed by the requesting device (UNTRUSTED) ──
        declaredName: request.declaredName,
        userAgent: request.userAgent,
        platform: request.platform,
        locale: request.locale,
        // ── observed by this server (TRUSTWORTHY) ──
        ipAddress: request.ipAddress,
        sameNetwork: sameNetwork(request.ipAddress, getClientIp(c)),
        requestedAt: new Date(request.createdAt).toISOString(),
        // Always null: a city/region needs a GeoIP dataset or a third-party
        // lookup, and this pass adds neither. The field exists so clients
        // don't need a shape change if one is shipped later. Do NOT fill it
        // with a guess.
        approxLocation: null,
      },
    });
  },
);

// POST /auth/device-login/approve — [AUTHED] bind the request to the caller and
// mark it approved. Terminal, atomic, first-caller-wins.
authRouter.post(
  '/device-login/approve',
  requireAuth,
  requireHumanSession,
  validate('json', deviceLoginUserCodeSchema),
  async (c) => {
    const userId = requireUserId(c);
    const sessionId = requireSessionId(c);
    const rl = await deviceLoginDecideByUser.consume(userId.toString());
    if (!rl.ok) throw errors.rateLimited(Math.ceil(rl.retryAfterMs / 1000));
    // Approving logs a new device in: like quick-login/create, a session
    // revoked a moment ago must not (the Bearer path doesn't read the row).
    await assertSessionLive(userId, sessionId);
    const userCode = normalizeUserCode(c.req.valid('json').userCode);
    const decision = userCode
      ? await deviceLoginStore.decide(userCode, {
          userId: userId.toString(),
          sessionId: sessionId.toString(),
        })
      : ({ result: 'gone' } as const);
    if (decision.result === 'gone') {
      throw errors.notFound('Login request');
    }
    if (decision.result === 'already') {
      throw errors.conflict('That request has already been answered.');
    }
    log.info('device-login approved', {
      userId: userId.toString(),
      platform: decision.request.platform,
    });
    return c.json({ ok: true });
  },
);

// POST /auth/device-login/deny — [AUTHED] terminal rejection. Uses the same
// atomic claim as approve, so a deny that races an approve is decided once and
// the polling device sees exactly one outcome.
authRouter.post(
  '/device-login/deny',
  requireAuth,
  requireHumanSession,
  validate('json', deviceLoginUserCodeSchema),
  async (c) => {
    const userId = requireUserId(c);
    const rl = await deviceLoginDecideByUser.consume(userId.toString());
    if (!rl.ok) throw errors.rateLimited(Math.ceil(rl.retryAfterMs / 1000));
    const userCode = normalizeUserCode(c.req.valid('json').userCode);
    const decision = userCode
      ? await deviceLoginStore.decide(userCode, null)
      : ({ result: 'gone' } as const);
    if (decision.result === 'gone') {
      throw errors.notFound('Login request');
    }
    if (decision.result === 'already') {
      throw errors.conflict('That request has already been answered.');
    }
    return c.json({ ok: true });
  },
);

// Lazily-computed dummy hash so unknown-email logins still pay the scrypt
// cost — this is what makes login timing roughly equal whether the email
// exists or not. Computed once at module load so the first miss doesn't
// pay double.
let _dummyHashCache: string | null = null;
async function getDummyHash(): Promise<string> {
  if (_dummyHashCache) return _dummyHashCache;
  _dummyHashCache = await hashPassword(
    'this is not a real password and will never match',
  );
  return _dummyHashCache;
}
void getDummyHash();

// ───────────────────────────────────────────────────────────────────────────
// POST /refresh
// ───────────────────────────────────────────────────────────────────────────

/**
 * True when this session's owner may no longer be handed tokens: banned, a
 * timed ban still running, deleted, or the row is simply gone.
 *
 * Shared by all three points in /refresh that must ask this — before the
 * rotate, after the rotate, and on the replay-recovery path — so they can't
 * drift apart. The admin ban handler does two sequential UPDATEs (users.bannedAt,
 * then sessions.revokedAt); a refresh landing between them would otherwise find
 * the session still active and mint a fresh ~15-min access token for a
 * now-banned user. Same shape as the gateway IDENTIFY check; refresh is
 * low-frequency (~once per 14 min per active session) so the lookup is
 * negligible.
 */
async function refreshSubjectBlocked(userId: bigint): Promise<boolean> {
  const rows = await db
    .select({
      bannedAt: schema.users.bannedAt,
      bannedUntil: schema.users.bannedUntil,
      deletedAt: schema.users.deletedAt,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  const u = rows[0];
  return !u || isCurrentlyBanned(u) || u.deletedAt !== null;
}

/**
 * On rate-limiting this endpoint (deliberately NOT done):
 *
 * /refresh is unauthenticated in the middleware sense — anyone can POST a
 * cookie at it — and a miss runs the reuse scan, which is a sequential scan
 * (`previous_refresh_token_hash` is not indexed). That is worth protecting, but
 * a per-IP limiter is the wrong tool and would be actively dangerous here:
 * legitimate refresh volume behind one IP scales with the number of users
 * behind it (offices, schools, campus wi-fi, CGNAT mobile carriers), and every
 * client also retries on a short ladder, so any budget low enough to blunt an
 * attacker is low enough to strand a whole NAT behind a permanent 429 — i.e.
 * exactly the mass-logout this pass exists to stop. Limiting per refresh-cookie
 * value protects nothing, since an attacker just varies the cookie.
 *
 * The cheap, no-lockout mitigations instead: REFRESH_TOKEN_SHAPE keeps
 * garbage cookies from ever reaching the scan (they cost one indexed lookup),
 * and the client ladder is jittered so tabs don't align. The real fix is an
 * index on `sessions.previous_refresh_token_hash` — a migration, so it is
 * flagged for the next schema pass rather than done here — plus an edge/WAF
 * limit sized well above the ladder if abuse is ever observed.
 */

/** Answers with the token that another request already got for this one's. */
async function handOver(c: Context, { session, refreshToken }: { session: schema.Session; refreshToken: string }) {
  // Same ban/deletion gate as the normal path — a recovery must not be a side
  // door around it.
  if (await refreshSubjectBlocked(session.userId)) {
    clearRefreshCookie(c);
    throw errors.unauthenticated('Refresh token is no longer valid');
  }
  const accessToken = await signAccessToken({ userId: session.userId, sessionId: session.id });
  setRefreshCookie(c, refreshToken);
  return c.json({ accessToken, expiresIn: env.ACCESS_TOKEN_TTL_SECONDS });
}

authRouter.post('/refresh', async (c) => {
  const token = readRefreshCookie(c);
  if (!token) throw errors.unauthenticated('No refresh token');

  const session = await findActiveSessionByRefreshToken(token);
  if (!session) {
    // The token didn't match any active session's CURRENT hash. Before we
    // treat it as a benign expired/unknown token, check whether it's a
    // SUPERSEDED token being replayed (reuse detection).
    const reuse = await detectRefreshTokenReuse(token);
    if (reuse?.kind === 'concurrent') {
      // Benign: a second tab lost the rotation race, or this is a retry of a
      // refresh whose response never arrived. The session is healthy, so bail
      // out BEFORE the clearRefreshCookie below — that was the bug. The cookie
      // sitting in this browser is very likely the WINNER's freshly-issued
      // token, and expiring it here deleted a perfectly valid credential; two
      // tabs refreshing at the same instant logged the user out of both.
      //
      // LOST-RESPONSE RECOVERY. Bailing out is not enough for the client that
      // never received the rotated token at all — its cookie jar still holds
      // the superseded one, so "retry with whatever token you now hold" is the
      // same dead token forever, and once the grace window closes the very same
      // replay is reclassified as theft and the session is revoked. So before
      // rejecting, try to hand back the token the lost response was carrying:
      // `rotateSession` retained it, sealed under a key derivable only from the
      // token being presented right now and bound to this client's User-Agent
      // (see auth/refresh-replay.ts), and `recoverRotatedRefreshToken` re-checks
      // that it is still the session's live token. If that succeeds the client
      // ends up exactly where the lost response would have put it — same token,
      // fresh access token, no re-login and no revocation. We do NOT rotate
      // again: re-keying here would kill the token a multi-tab winner already
      // holds.
      const recovered = await recoverRotatedRefreshToken(token, getUserAgent(c), reuse.sessionId);
      if (recovered) {
        const answer = await handOver(c, recovered);
        // Another tab, a moment ago. The address has to be the same, too:
        // somebody with a copy of the cookie can come that close, because the
        // list of sessions says when this one was renewed.
        if (reuse.supersededMsAgo < 1_000 && recovered.address === getClientIp(c)) return answer;
        // Worth ops signal: a recovery means a rotation response was lost, and
        // a sudden rise in these is either an api/proxy problem or someone
        // replaying tokens. No token material is logged.
        log.warn('refresh replay recovered', {
          sessionId: recovered.session.id.toString(),
          userId: recovered.session.userId.toString(),
        });
        // …and the pattern the single log line cannot show. One recovery is a
        // lost response; the SAME session recovering rotation after rotation is
        // the fingerprint of the one attacker the per-rotation redemption cap
        // provably cannot stop — a cloned cookie with a matching User-Agent
        // riding the chain, one redemption per window, forever (see
        // MAX_REPLAY_RECOVERIES in auth/refresh-replay.ts). noteRecoveredRotation
        // counts distinct recovered ROTATIONS per session over hours and returns
        // non-null exactly once per window, at the threshold, so this can be at
        // most one row per session per window no matter how a client flaps.
        //
        // FAIL SOFT, deliberately, at THIS call site: not awaited and with a
        // terminal catch, so neither a counter-store outage nor a failing
        // `logEvent` insert (nor their latency) can touch the refresh — the
        // response below is already fully decided. noteRecoveredRotation itself
        // also never throws; the catch here covers logEvent and the .then.
        void noteRecoveredRotation({
          sessionId: recovered.session.id,
          supersededToken: token,
          userAgent: getUserAgent(c),
        })
          .then((esc) => {
            if (!esc) return;
            const hours = Math.round(esc.windowSeconds / 3600);
            return logEvent({
              kind: 'refresh_replay_repeated',
              // The session's OWNER — the party at risk, not an offender.
              userId: recovered.session.userId,
              guildId: null,
              channelId: null,
              // Everything an operator needs to act, and nothing that would
              // make this log a credential store: no token, no sealed blob, no
              // derived key, and a truncated UA digest rather than the header.
              detail:
                `Refresh-token replay recovery repeated for one session: ` +
                `${esc.count} separate rotations recovered within ${hours}h ` +
                `(session ${recovered.session.id.toString()}, UA hash ${esc.userAgentHash}). ` +
                `A lost rotation response is a one-off; repeating it across rotations is ` +
                `how a cloned refresh cookie with a matching User-Agent stays on the chain, ` +
                `and the per-rotation cap cannot see it. Either this client's network is ` +
                `badly broken or the session is being ridden — review it, and sign the ` +
                `session out to settle it.`,
            });
          })
          .catch(() => {});
        return answer;
      }
      // No recovery available — nothing retained, the grace expired, a
      // different client, the entry's redemption budget is spent
      // (MAX_REPLAY_RECOVERIES), or the store is down. Every one of those falls
      // back to the old answer and NEVER to a revocation: an exhausted budget
      // must not be able to end a session by itself, it just stops being a
      // shortcut past the normal reuse handling.
      // 409, not 401, so the client can
      // tell "you raced, ask again" from "your session is over" and retry with
      // whatever token it now holds instead of wiping its credentials and
      // dropping to the login screen.
      throw errors.conflict('A refresh for this session is already in flight; retry');
    }
    if (reuse) {
      // Reuse outside the concurrency grace: the token leaked and someone is
      // racing the legitimate holder — revoke that session family so the stolen
      // token (and whatever the thief already rotated it into) stops working.
      await revokeSession(reuse.sessionId).catch(() => undefined);
      // And so does whatever the thief prepared to get back in with.
      const stolen = await getSession(reuse.sessionId).catch(() => null);
      if (stolen) await cancelWhatSessionsLeft(stolen.userId).catch(() => undefined);
    }
    // Possible scenarios: token unknown, session revoked, session expired, or
    // detected reuse (now revoked). All map to the same response — clear the
    // bad cookie and 401.
    clearRefreshCookie(c);
    throw errors.unauthenticated('Refresh token is no longer valid');
  }

  // Banned/deleted check before we rotate — see refreshSubjectBlocked.
  if (await refreshSubjectBlocked(session.userId)) {
    clearRefreshCookie(c);
    throw errors.unauthenticated('Refresh token is no longer valid');
  }

  // Rotate: issue a new opaque token, overwrite the stored hash.
  // Atomic on TWO axes: (a) `rotateSession` filters on revokedAt
  // IS NULL + expiresAt > now in its UPDATE WHERE, so a
  // concurrent logout or expiry between the find and the rotate
  // makes the update touch zero rows; (b) it also filters on the
  // expected current refresh-token hash, so two parallel /refresh
  // calls with the same source cookie value can't both succeed —
  // the second one's UPDATE matches 0 rows because the first
  // already swapped the hash.
  //
  // The third argument is what makes a LOST RESPONSE recoverable: it lets the
  // rotation retain the token it is about to issue, sealed to the presenter of
  // this cookie and to this User-Agent, so if the reply below never reaches the
  // client its retry can be answered with the same token instead of a dead end
  // (see the `concurrent` branch above and auth/refresh-replay.ts).
  const rotated = await rotateSession(
    session.id,
    session.refreshTokenHash,
    { supersededToken: token, userAgent: getUserAgent(c), address: getClientIp(c) },
    getApp(c),
  );
  if (!rotated) {
    // (b): two tabs of one browser renewed at the same instant, and the other
    // was faster. All tabs share the one cookie, so its new token is ours too.
    // A 401 here, with the cookie cleared, signed every one of them out. The
    // first one keeps the token for us right after it has swapped the hash: if
    // it isn't there yet, it is in a moment.
    for (const wait of [0, 50]) {
      if (wait) await new Promise((go) => setTimeout(go, wait));
      const theirs = await recoverRotatedRefreshToken(token, getUserAgent(c), session.id);
      if (theirs) return handOver(c, theirs);
    }
    const now = await getSession(session.id);
    if (now && !now.revokedAt && now.expiresAt > new Date()) {
      throw errors.conflict('A refresh for this session is already in flight; retry');
    }
    // (a): it has just ended.
    clearRefreshCookie(c);
    throw errors.unauthenticated('Refresh token is no longer valid');
  }

  // Re-check ban/deletion AFTER the rotate (a committed write): a ban landing in
  // the check→rotate window would otherwise mint a fresh ~15-min access token
  // for a just-banned user. Re-reading after the rotate sees the committed ban;
  // if banned/deleted, revoke this session and fail.
  if (await refreshSubjectBlocked(session.userId)) {
    await revokeSession(session.id).catch(() => undefined);
    clearRefreshCookie(c);
    throw errors.unauthenticated('Refresh token is no longer valid');
  }

  const accessToken = await signAccessToken({
    userId: session.userId,
    sessionId: session.id,
  });

  setRefreshCookie(c, rotated.refreshToken);

  return c.json({
    accessToken,
    expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
  });
});

// ───────────────────────────────────────────────────────────────────────────
// POST /intent-token
// ───────────────────────────────────────────────────────────────────────────
// Mints the long-lived, narrowly scoped token the native app hands its Siri
// extensions, widgets, watch and share extension (see signIntentToken and
// requireAuth's Intent path). Those can't refresh, so a copy of the 15-minute
// access token left them failing once the app had been idle that long. The
// token is bound to the caller's session and dies with it.
//
// Needs a human Bearer session: requireAuth refuses an intent token here (this
// path isn't one it allows), and requireHumanSession refuses a bot. Clients
// call it after sign-in and on foreground when their token is missing or close
// to expiry, so 30 an hour is plenty. An older server answers 404, and the
// client keeps sending the access-token copy.
//
// The response's `scopes` (INTENT_TOKEN_SCOPES) says what this token can do;
// 'dm-upload' is what lets the share extension send files with it. A server
// from before uploads answers without `scopes`, and its tokens can't upload —
// so a client that finds no `scopes` must treat the token as JSON-only, and
// one holding a token minted before this change re-mints to get the claim.
const intentTokenByUser = new RateLimiter(30, 60 * 60_000, 'intent-token-user');

authRouter.post('/intent-token', requireAuth, requireHumanSession, async (c) => {
  if (c.get('authScope') === 'intents') {
    throw errors.forbidden('An intent token cannot mint another');
  }
  const userId = requireUserId(c);
  const sessionId = requireSessionId(c);
  const rl = await intentTokenByUser.consume(userId.toString());
  if (!rl.ok) throw errors.rateLimited(Math.ceil(rl.retryAfterMs / 1000));
  // The Bearer path doesn't read the session row, and the blacklist fails
  // open: don't hand a 30-day token to a session revoked a moment ago.
  await assertSessionLive(userId, sessionId);
  const { token, expiresAt, scopes } = await signIntentToken({ userId, sessionId });
  // Never log the token: it is a bearer credential.
  return c.json({ token, expiresAt: expiresAt.toISOString(), scopes });
});

// ───────────────────────────────────────────────────────────────────────────
// POST /logout
// ───────────────────────────────────────────────────────────────────────────

authRouter.post('/logout', async (c) => {
  // Clear the cookie even if it was already invalid. The client's
  // expectation post-logout is "I have no session", not "the server says
  // my session was already gone".
  if (await endSessionOfCookie(c)) clearRefreshCookie(c);
  return c.json({ ok: true });
});

// ───────────────────────────────────────────────────────────────────────────
// POST /disconnect-beacon
// ───────────────────────────────────────────────────────────────────────────
// Called via navigator.sendBeacon() when the user closes the tab/app.
// Closes that browser's sockets immediately rather than waiting out the
// 40-second WebSocket heartbeat watchdog. Best-effort: missing
// cookie or wrong session simply returns 204 with no side-effect.
//
// We can't use the regular Bearer auth here because sendBeacon doesn't
// support custom headers in iOS Safari. Instead we authenticate via the
// httpOnly refresh-token cookie that's already present, look up the
// session → user, and close that session's sockets (presence then
// follows through the normal disconnect path). This is the only auth-via-cookie endpoint
// other than /refresh.
//
// The beacon is "best-effort" — if it fails (network drop, timing)
// the heartbeat watchdog catches the disconnect within 40s anyway.
// We never reject or throw; sendBeacon silently discards 4xx/5xx
// so error responses would be invisible to the client regardless.

authRouter.post('/disconnect-beacon', async (c) => {
  try {
    const token = readRefreshCookie(c);
    if (!token) return c.body(null, 204);
    const session = await findActiveSessionByRefreshToken(token);
    if (!session) return c.body(null, 204);

    // Force-close the gateway connections opened with THIS sign-in session
    // (the closing browser) — not the user's other devices: closing a tab on
    // the Mac must not knock the phone offline. The socket close handlers
    // then recompute presence (gateway/presence.ts): 'offline' once nothing
    // is connected (after the usual grace), or whatever the user's remaining
    // devices say.
    const { sessionDisconnect } = await import('../gateway/dispatch');
    const closed = sessionDisconnect(session.userId, session.id);

    // Defensive: if there were no open connections (e.g. the WS was
    // already torn down by iOS before the beacon fired), recompute anyway
    // so a row left asserting "present" is corrected and broadcast to
    // guilds, DM peers and friends. The recompute is the single writer of
    // users.status: it keeps an invisible user invisible and counts the
    // user's connections on every replica.
    // (With an external gateway that is its job: it got the signal.)
    if (closed === 0 && env.GATEWAY === 'node') {
      const { presence } = await import('../gateway/presence');
      await presence().recompute(session.userId);
    }
  } catch {
    // sendBeacon ignores response codes; we have to swallow errors
    // here so a transient DB hiccup doesn't surface as an unhandled
    // promise rejection in the API logs.
  }
  return c.body(null, 204);
});

// ───────────────────────────────────────────────────────────────────────────
// POST /forgot-password
// ───────────────────────────────────────────────────────────────────────────
//
// Initiates a password-reset flow. The response intentionally never
// indicates whether the email matched an account — both "we sent you
// a link" and "no account exists" return the same 200 with a generic
// "if an account exists with this email, you'll get a reset link"
// body. Leaking existence is a real account-enumeration vector for
// any product with a public signup form.
//
// Rate-limited two ways:
//   - per-IP: 3 requests / hour. Defangs spam-the-inbox attacks where
//     an attacker generates traffic to a victim's inbox via this
//     endpoint.
//   - per-email: 3 requests / hour. Same protection but scoped to a
//     single target — also prevents a buggy client retry loop from
//     hammering the SMTP relay.
//
// Token mechanics:
//   - Generate 32 cryptographically random bytes
//   - URL-safe base64 → that's the plaintext token mailed to the user
//   - SHA-256 hash → that's what we store in password_resets.token_hash
//   - Expires in 60 minutes
//   - Single-use (used_at marked on successful reset)

const forgotByIp = new RateLimiter(3, 60 * 60_000, 'forgot-ip');
const forgotByEmail = new RateLimiter(3, 60 * 60_000, 'forgot-email');
// (Token lifetime: services/passwordReset PASSWORD_RESET_EXPIRY_MS.)

const forgotPasswordSchema = z.object({ email: emailSchema });

authRouter.post(
  '/forgot-password',
  validate('json', forgotPasswordSchema),
  async (c) => {
    const { email } = c.req.valid('json');
    const ip = getClientIp(c) ?? 'unknown';

    // Generic "ok" response we return for every code path. Avoids
    // timing-side-channel hints by reaching this same expression
    // whether we sent the email or not.
    const genericOk = () =>
      c.json({
        ok: true,
        message:
          'If an account exists with this email, a password reset link has been sent.',
      });

    // Both rate limits: silently no-op on hit. The response stays
    // generic so an attacker can't probe for "is this email
    // already over the limit?" which would re-leak existence.
    if (!(await forgotByIp.consume(ip)).ok) return genericOk();
    if (!(await forgotByEmail.consume(email)).ok) return genericOk();

    const { isEmailConfigured } = await import('../services/email');
    if (!isEmailConfigured()) {
      // Operator hasn't configured SMTP. Surface this AS A 503
      // rather than the generic "ok" — leaking config absence is
      // far less sensitive than leaking which email addresses
      // are registered, and the user otherwise has no way to
      // figure out why they're not receiving emails.
      throw errors.serviceUnavailable(
        'Password reset is not available — this server has no email configured. Contact your server operator.',
      );
    }

    // Run the user-lookup and email-send asynchronously so the
    // response timing doesn't reveal whether the email matched.
    //
    // Without this, "user exists" returns in ~100ms-1s+ (DB insert
    // + SMTP roundtrip) while "doesn't exist" returns in ~1ms, and
    // an attacker timing responses can enumerate accounts. The
    // login flow solves the analogous problem by always computing
    // scrypt regardless of user existence; here we can't easily do
    // constant-time work, so we defer the side-effects entirely
    // and return generic ok immediately.
    //
    // The unawaited promise is the point — do NOT await this.
    // Errors are caught + logged inside the IIFE so a rejection
    // doesn't surface as an unhandled promise warning.
    void (async () => {
      try {
        const [user] = await db
          .select({
            id: schema.users.id,
            email: schema.users.email,
            bannedAt: schema.users.bannedAt,
            bannedUntil: schema.users.bannedUntil,
          })
          .from(schema.users)
          .where(and(eq(schema.users.email, email), isNull(schema.users.deletedAt)))
          .limit(1);

        if (!user || isCurrentlyBanned(user) || isReservedEmailDomain(user.email)) {
          // No account, banned (an EXPIRED timed ban doesn't count —
          // same predicate as /login), or a bot's placeholder address,
          // which receives no mail. Nothing to do — but we still
          // reached this point asynchronously, so the response
          // already went out at constant time.
          return;
        }

        // Token + email — the same helper the staff "Send password
        // reset" action uses, so both paths stay identical.
        const { issuePasswordReset } = await import('../services/passwordReset');
        await issuePasswordReset(user);
      } catch (err) {
        // SMTP / DB failures: log internally. The user already got
        // the generic ok, so we can't surface anything. If email
        // delivery is broken the operator sees it in the logs;
        // affected users just don't receive the link and can
        // retry after the rate-limit window expires. The error's kind
        // only: an SMTP error message can quote the address.
        const { mailErrorForLog } = await import('../services/email');
        log.error('password reset background task failed', mailErrorForLog(err));
      }
    })();

    return genericOk();
  },
);

// ───────────────────────────────────────────────────────────────────────────
// POST /reset-password
// ───────────────────────────────────────────────────────────────────────────
//
// Completes a password-reset flow. Body: { token, newPassword }.
//
// On success: the password hash is rotated, the token is marked used
// (single-use enforcement), and ALL existing sessions for the user
// are revoked. The session revocation is a safety measure — if an
// attacker initiated the reset flow (e.g. through stolen email
// access), they lose any concurrent sessions the legit user is
// trying to reset away from. The same transaction drops the account's
// push registrations and pending email changes, and on an account whose
// address was never proven (users.email_proven_at) reclaims it for the
// inbox's owner (passkeys, 2FA, pending supervision requests and bot
// credentials go; the address becomes verified and proven; that address is
// then told what went) — see clearOnPasswordReset
// in services/passwordReset. /verify-email doesn't (see there for why).
//
// Failure modes (all 400):
//   - Token not found
//   - Token already used
//   - Token expired

// Reset-password rate limit. Brute-force isn't a realistic concern
// (256 bits of entropy in the token), but flooding the endpoint
// would still pay one scrypt per request (~100ms each) and could
// be used as a DoS. 50/hr per IP — generous for legit users who
// will only ever hit this once successfully, restrictive enough
// to defang flood attacks.
const resetByIp = new RateLimiter(50, 60 * 60_000, 'reset-ip');

const resetPasswordSchema = z.object({
  token: z.string().min(1).max(200),
  newPassword: passwordSchema,
});

authRouter.post(
  '/reset-password',
  validate('json', resetPasswordSchema),
  async (c) => {
    const ip = getClientIp(c) ?? 'unknown';
    {
      const r = await resetByIp.consume(ip);
      if (!r.ok) throw errors.rateLimited(Math.ceil(r.retryAfterMs / 1000));
    }

    const { token, newPassword } = c.req.valid('json');

    // Hash the submitted token. Comparing hashes (rather than
    // plaintext) means a DB read can't recover any working reset
    // codes; an attacker with read access to password_resets has
    // rows of useless hashes.
    const { createHash } = await import('node:crypto');
    const tokenHash = createHash('sha256').update(token).digest('hex');

    // Single generic error for all token-failure cases. We don't
    // distinguish between "not found", "already used", and
    // "expired" to keep the failure surface uniform — telling the
    // user "this token was already used" implies the existence
    // of a real token that someone successfully used, which is
    // information we don't want leaked.
    const tokenError = () =>
      errors.badRequest('Reset link is invalid or has expired. Please request a new one.');

    // A cheap read first, so an unknown, used or expired link costs no
    // scrypt. Not the claim: that happens under the account lock below.
    const [pending] = await db
      .select({ userId: schema.passwordResets.userId })
      .from(schema.passwordResets)
      .where(
        and(
          eq(schema.passwordResets.tokenHash, tokenHash),
          isNull(schema.passwordResets.usedAt),
          gt(schema.passwordResets.expiresAt, new Date()),
        ),
      )
      .limit(1);
    if (!pending) throw tokenError();

    // We rehash via the same path the /register and /users/@me/password
    // endpoints use so the resulting hash is indistinguishable from a
    // normal account.
    const newHash = await hashPassword(newPassword);

    // Claim the token, set the password and clear what a reset takes away,
    // in one transaction. The claim is an UPDATE ... WHERE used_at IS NULL,
    // so of two callers holding the same token (an attacker plus a user from
    // a phished email link) exactly one wins and the other matches 0 rows
    // and fails with tokenError — a SELECT-then-UPDATE let both write the
    // password, the last one silently winning. The account row is locked
    // before the claim: whatever changes the address deletes the reset links
    // mailed to the old one under that same lock (services/accountChanges.ts
    // voidMailedLinks), so a link only ever resets (and, unverified, verifies)
    // the address it was mailed to.
    const { clearOnPasswordReset, notifyResetRemovals } =
      await import('../services/passwordReset');
    const row = await db.transaction(async (tx) => {
      const [account] = await tx
        .select({ email: schema.users.email, emailProvenAt: schema.users.emailProvenAt })
        .from(schema.users)
        .where(eq(schema.users.id, pending.userId))
        .for('update');
      if (!account) return null;
      const now = new Date();
      const claimed = await tx
        .update(schema.passwordResets)
        .set({ usedAt: now })
        .where(
          and(
            eq(schema.passwordResets.tokenHash, tokenHash),
            eq(schema.passwordResets.userId, pending.userId),
            isNull(schema.passwordResets.usedAt),
            gt(schema.passwordResets.expiresAt, now),
          ),
        )
        .returning({ id: schema.passwordResets.id });
      // Used by a concurrent request in the meantime, or deleted by an
      // address change.
      if (claimed.length === 0) return null;
      await tx
        .update(schema.users)
        .set({ passwordHash: newHash, updatedAt: now })
        .where(eq(schema.users.id, pending.userId));
      // Never proven: never verified, or verified only because the server
      // had no mail at signup. Either way whoever registered the address may
      // not own it, and this reset is the first proof of who does.
      const reclaimed = !account.emailProvenAt;
      const { removed } = await clearOnPasswordReset(tx, pending.userId, {
        reclaim: reclaimed,
      });
      return { userId: pending.userId, email: account.email, reclaimed, removed };
    });
    if (!row) throw tokenError();

    // Revoke ALL existing sessions (no exception — a reset proves email
    // control, not session control, and is often done precisely because an
    // attacker has access, so we log out everywhere). revokeAllUserSessions
    // also adds each revoked session to the blacklist, so their still-valid
    // access tokens are rejected on REST immediately — not just up to the
    // ~15min token TTL. (The previous raw UPDATE here revoked the DB rows but
    // skipped the blacklist, leaving a stolen token usable on REST.)
    await revokeAllUserSessions(row.userId);

    // A quick-login code minted by one of those sessions would still log a
    // new device in for its 90 seconds. None can be minted from here on
    // (/quick-login/create checks its session in the database).
    try {
      await quickLoginStore.cancel(row.userId.toString());
    } catch (err) {
      log.error('password reset: failed to cancel the quick-login code', { err });
    }

    // The transaction above deleted the push registrations, but one written
    // by a session still live then could land after that delete. Now that no
    // session is live (the registration routes re-check theirs after
    // writing), one more pass catches it.
    try {
      const { deleteAllPushRegistrations } = await import('../services/push');
      await db.transaction((tx) => deleteAllPushRegistrations(tx, row.userId));
    } catch (err) {
      log.error('password reset: push registration sweep failed', { err });
    }

    // Close any live gateway WebSockets for this user. Session
    // revocation alone leaves them readable up to the access-token
    // TTL (~15min) — long enough for an attacker who initiated the
    // reset (e.g. via a phished email link) to keep using the
    // account from their open tab even after the legit user
    // believes they've "logged out everywhere". Forcibly closing
    // the sockets ensures the revocation takes effect immediately.
    //
    // Dynamic-imported so the auth router doesn't pull gateway/
    // dispatch into its top-level import graph.
    //
    // Use dispatch.forceDisconnectUser (not the node-local
    // registry.byUserId loop) so the close fans out across every
    // replica via the internal force-disconnect bus — a socket held
    // on a DIFFERENT node is otherwise never closed and keeps
    // reading until its access token expires.
    try {
      const dispatch = await import('../gateway/dispatch');
      dispatch.forceDisconnectUser(row.userId);
    } catch (err) {
      // Connection close is best-effort; the access-token TTL is
      // still a finite-time cap on attacker reach even if this
      // path fails. Log and continue rather than failing the
      // reset itself.
      log.error('password reset: failed to close gateway connections', { err });
    }

    if (row.reclaimed) {
      // Say what the reclaim removed, to the address this reset just proved
      // (the one the link was mailed to). Supervision links that were active
      // stay, so no device needs new restrictions.
      if (row.removed) notifyResetRemovals(row.email, row.removed);
      // The address is verified now, as /verify-email would have left it.
      const { promoteIfBootstrapAdmin } = await import('../bootstrap-admin');
      await promoteIfBootstrapAdmin(row.userId);
    }

    log.info('password reset completed', {
      userId: row.userId.toString(),
      reclaimedUnproven: row.reclaimed,
    });

    return c.json({ ok: true });
  },
);

// ───────────────────────────────────────────────────────────────────────────
// helpers
// ───────────────────────────────────────────────────────────────────────────

// ── Confirm email change ────────────────────────────────────────────────
//
// Public endpoint (no auth header). The user clicks the link in the
// verification email, the web client POSTs the token here. Service
// handles hash + expiry + race re-check + atomic apply. We then
// dispatch USER_UPDATE so live sessions pick up the new email
// without a refresh.
//
// Why public: the user might confirm from a device they aren't
// currently logged into on (different phone, work computer, etc).
// The token itself is the credential — knowledge of an unexpired,
// unused token is sufficient proof that the user controls the new
// email address. Confirming also marks the address verified (see
// confirmEmailChange).
//
// Known gap, unlike /verify-email: someone can ask to move their own account
// onto an address they don't hold, and if its owner clicks the link mailed
// there, the account becomes verified at that address. The owner's later
// password reset is then no reclaim, so the requester's passkey survives it.
// It needs the owner to confirm a change they never asked for (the mail says
// to ignore one); requiring the account's session here as well would close it.

const confirmEmailChangeSchema = z.object({
  token: z.string().min(8).max(200),
});

authRouter.post(
  '/confirm-email-change',
  validate('json', confirmEmailChangeSchema),
  async (c) => {
    const ip = getClientIp(c) ?? 'unknown';
    const rl = await confirmEmailChangeByIp.consume(ip);
    if (!rl.ok) throw errors.rateLimited(Math.ceil(rl.retryAfterMs / 1000));
    const { token } = c.req.valid('json');
    const accountSvc = await import('../services/accountChanges');
    const result = await accountSvc.confirmEmailChange(token);

    // Fan out USER_UPDATE for sessions that have this user open.
    // The email isn't typically displayed inline (privacy), but
    // settings views read it and we don't want them to lag.
    const [updated] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, result.userId))
      .limit(1);
    if (updated) {
      const { announceProfile } = await import('../services/profileUpdates');
      await announceProfile(updated);
    }

    return c.json({ ok: true, newEmail: result.newEmail });
  },
);

// ───────────────────────────────────────────────────────────────────────────
// Email verification gate
// ───────────────────────────────────────────────────────────────────────────

// Whether the deployment enforces email verification. The web client
// reads this at bootstrap: when false (no SMTP configured) it never
// shows the verify-email gate, so a misconfigured server can't lock
// everyone out.
authRouter.get('/email-verification-required', async (c) => {
  const { isEmailConfigured } = await import('../services/email');
  return c.json({ required: isEmailConfigured() });
});

// Consume a verification token and mark the account verified. Only from the
// account's own session: the link proves the inbox, the session proves the
// password, and an address counts as verified only for someone holding both.
// Anyone can register an address they don't own and have a verification link
// mailed to it (resend-verification) whenever they like; if its owner's click
// alone verified it, the squatter's account would stop counting as never
// verified, and the owner's password reset would no longer reclaim it
// (clearOnPasswordReset) from the squatter's passkey. Signed out, the answer
// is 401 SIGN_IN_TO_VERIFY (the web page sends the user to sign in, then back
// here); signed in as someone else, 403 WRONG_ACCOUNT. Neither uses up the
// link. A password reset still verifies: it proves the inbox and sets the
// password.
//
// Unlike a reset, verifying doesn't reclaim the account (clearOnPasswordReset):
// it doesn't change the password, so whoever registered the address could
// just set everything up again. And the iOS and Android apps don't wait for
// verification, so real accounts often have passkeys, 2FA, a guardian link (an
// unlinked minor is locked down until they add one) and push before the link
// is clicked; a wipe here would take those from every such user.
const verifyEmailByIp = new RateLimiter(50, 60 * 60_000, 'verify-email-ip');

/** requireAuth for a request that carries credentials at all, checked exactly
 *  as everywhere else (an expired token is a 401 the client refreshes on);
 *  one with none passes through signed out, with no userId. */
const authIfPresent: MiddlewareHandler = (c, next) =>
  c.req.header('authorization') ? requireAuth(c, next) : next();

authRouter.post(
  '/verify-email',
  authIfPresent,
  validate('json', z.object({ token: z.string().min(1).max(512) })),
  async (c) => {
    const ip = getClientIp(c) ?? 'unknown';
    {
      const r = await verifyEmailByIp.consume(ip);
      if (!r.ok) throw errors.rateLimited(Math.ceil(r.retryAfterMs / 1000));
    }

    const callerId = c.get('userId');
    if (callerId === undefined) {
      return codedError(c, 401, 'SIGN_IN_TO_VERIFY', 'Sign in to confirm your email.');
    }

    const { token } = c.req.valid('json');
    const { createHash } = await import('node:crypto');
    const tokenHash = createHash('sha256').update(token).digest('hex');

    // Atomically claim the token: a single UPDATE that requires it be unused
    // AND unexpired. This makes the single-use guarantee deterministic under
    // concurrency (two requests can't both pass a separate SELECT check) and,
    // by putting the expiry in the WHERE, an expired token isn't burned.
    // The account row is locked FIRST (same order as /change-unverified-email:
    // account, then its tokens), so an address change can't land between the
    // claim and the verify; one that already did has deleted the token, and
    // the claim finds nothing. See services/emailVerification.ts.
    const now = new Date();
    const outcome = await db.transaction(async (tx) => {
      const [tok] = await tx
        .select({ userId: schema.emailVerifications.userId })
        .from(schema.emailVerifications)
        .where(
          and(
            eq(schema.emailVerifications.tokenHash, tokenHash),
            isNull(schema.emailVerifications.usedAt),
            gt(schema.emailVerifications.expiresAt, now),
          ),
        )
        .limit(1);
      if (!tok) return 'invalid' as const;
      // Another account's link: left unused, for its own account to open.
      if (tok.userId !== callerId) return 'wrong-account' as const;
      await tx
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(eq(schema.users.id, callerId))
        .for('update');
      const claimed = await tx
        .update(schema.emailVerifications)
        .set({ usedAt: now })
        .where(
          and(
            eq(schema.emailVerifications.tokenHash, tokenHash),
            eq(schema.emailVerifications.userId, callerId),
            isNull(schema.emailVerifications.usedAt),
            gt(schema.emailVerifications.expiresAt, now),
          ),
        )
        .returning({ userId: schema.emailVerifications.userId });
      if (claimed.length === 0) return 'invalid' as const;
      await tx
        .update(schema.users)
        .set({ emailVerified: true, emailProvenAt: now })
        .where(eq(schema.users.id, callerId));
      return 'verified' as const;
    });
    if (outcome === 'invalid') {
      throw errors.badRequest('This verification link is invalid or has expired');
    }
    if (outcome === 'wrong-account') {
      return codedError(
        c,
        403,
        'WRONG_ACCOUNT',
        'This link is for a different account. Sign out, then sign in as that account.',
      );
    }

    // A verified BOOTSTRAP_ADMIN_EMAIL on a server with no admin yet.
    const { promoteIfBootstrapAdmin } = await import('../bootstrap-admin');
    await promoteIfBootstrapAdmin(callerId);

    return c.json({ ok: true });
  },
);

// Resend the verification email to the logged-in user's address.
const resendByUser = new RateLimiter(3, 10 * 60_000, 'resend-verification');
authRouter.post('/resend-verification', requireAuth, requireHumanSession, async (c) => {
  const userId = requireUserId(c);
  const r = await resendByUser.consume(userId.toString());
  if (!r.ok) throw errors.rateLimited(Math.ceil(r.retryAfterMs / 1000));

  // 200 means a link went out, unless the address changed or got confirmed
  // in the meantime (see below). When none can go out, the answer is a 400
  // the apps show as written, so a tap on "Resend" never reads "Sent" for
  // nothing.
  const { isEmailConfigured, mailErrorForLog } = await import('../services/email');
  if (!isEmailConfigured()) {
    throw errors.badRequest("This server can't send email, so there's no link to send.");
  }

  const [user] = await db
    .select({ email: schema.users.email, emailProvenAt: schema.users.emailProvenAt })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  if (!user) throw errors.unauthenticated();
  // An account auto-verified while the server had no mail still gets a link:
  // accepting a child's request by email needs the address proven, and the
  // apps offer this link when that is refused.
  if (user.emailProvenAt) throw errors.badRequest('Your email address is already confirmed.');
  // The server's own placeholder domains (bots, deleted accounts) receive no mail.
  if (isReservedEmailDomain(user.email)) {
    throw errors.badRequest(
      "This account's email address can't receive email. Change it to one that can first.",
    );
  }
  try {
    // Sends nothing if the address changed or got confirmed since the read
    // above: the change mails its own link, and a confirmed one needs none.
    await issueEmailVerification(userId, user.email);
  } catch (err) {
    // The error's kind only: an SMTP error message can quote the address.
    log.warn('resend verification failed', mailErrorForLog(err));
    throw errors.internal('Could not send the verification email');
  }
  return c.json({ ok: true });
});

// ───────────────────────────────────────────────────────────────────────────
// POST /change-unverified-email
// ───────────────────────────────────────────────────────────────────────────
// Escape hatch for the verify-email gate: a user who registered with a typo'd
// email is otherwise stuck forever (resend goes to the wrong inbox, recheck
// never passes, Settings is behind the gate). This lets a NOT-YET-VERIFIED
// account correct its email and re-send the link, without the full verified-
// account email-change flow.
//
// Safety: gated to unverified accounts only — a stolen access token for a
// VERIFIED account cannot repoint its email here (that's what the verified
// email-change flow, which re-checks the password, is for). The email column
// is UNIQUE, so you can never collide with / take over an existing account's
// email (409 instead). The account stays unverified until the NEW address is
// confirmed.
//
// Step-up, like every other change to how the account is recovered: the
// current password, plus a TOTP or recovery code when 2FA is on. A reset
// mailed to the new address reclaims a never-verified account, and the reclaim
// removes its 2FA and passkeys (clearOnPasswordReset), so without step-up a
// stolen access token alone (XSS, a borrowed phone) would end in a takeover no
// second factor stops: move the address here, then reset from it. The old
// address is told, as after a verified change.
const changeUnverifiedEmailByUser = new RateLimiter(5, 60 * 60_000, 'change-unverified-email');
const changeUnverifiedEmailSchema = z.object({
  email: newEmailSchema,
  currentPassword: z.string().min(1).max(1024),
  // A TOTP code or a recovery code, when the account has 2FA on. A dashed
  // recovery code is 11 characters, so the bound is login's, not 10.
  code: z.string().trim().min(1).max(32).optional(),
});
authRouter.post(
  '/change-unverified-email',
  requireAuth,
  validate('json', changeUnverifiedEmailSchema),
  async (c) => {
    const userId = requireUserId(c);
    const { email, currentPassword, code } = c.req.valid('json');
    const r = await changeUnverifiedEmailByUser.consume(userId.toString());
    if (!r.ok) throw errors.rateLimited(Math.ceil(r.retryAfterMs / 1000));

    const [user] = await db
      .select({ email: schema.users.email, emailVerified: schema.users.emailVerified })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);
    if (!user) throw errors.unauthenticated();
    // Verified accounts must use the password-gated email-change flow.
    if (user.emailVerified) {
      throw errors.badRequest('This account is already verified; change your email in settings.');
    }

    await assertStepUp(userId, currentPassword, code);

    // No-op when unchanged — still re-send so a user who just mistyped can
    // retry the same address without an error.
    if (user.email !== email) {
      // One transaction, account row locked before the tokens are touched
      // (the order /verify-email uses too): no link mailed to the OLD address
      // can verify the new one, even mid-flight.
      const replaced = await db
        .transaction(async (tx) => {
          const [locked] = await tx
            .select({ email: schema.users.email, emailVerified: schema.users.emailVerified })
            .from(schema.users)
            .where(and(eq(schema.users.id, userId), isNull(schema.users.deletedAt)))
            .for('update');
          // Verified in the meantime (its own link was just clicked), or gone.
          if (!locked || locked.emailVerified) return null;
          await tx
            .update(schema.users)
            .set({ email, emailProvenAt: null, updatedAt: new Date() })
            .where(eq(schema.users.id, userId));
          // Links mailed to the OLD address must not verify the new one: its
          // verification links, and its reset links, as on a never-verified
          // account a reset also verifies the address.
          const { voidMailedLinks } = await import('../services/accountChanges');
          await voidMailedLinks(tx, userId);
          // Guardian invites children sent to the old address (see there).
          const { dropGuardianInvitesTo } = await import('../services/supervision');
          await dropGuardianInvitesTo(tx, userId);
          return locked.email;
        })
        .catch((err) => {
          if (isUniqueViolation(err)) {
            throw errors.conflict('That email is already registered to another account.');
          }
          throw err;
        });
      if (replaced === null) {
        throw errors.badRequest('This account is already verified; change your email in settings.');
      }
      if (replaced !== email) {
        const { notifyReplacedAddress } = await import('../services/accountChanges');
        notifyReplacedAddress(replaced, email);
      }
    }

    const { isEmailConfigured, mailErrorForLog } = await import('../services/email');
    if (isEmailConfigured()) {
      try {
        await issueEmailVerification(userId, email);
      } catch (err) {
        // The error's kind only: an SMTP error message can quote the address.
        log.warn('change-unverified-email send failed', mailErrorForLog(err));
        throw errors.internal('Could not send the verification email');
      }
    }
    return c.json({ ok: true, email });
  },
);

// ═══════════════════════════════════════════════════════════════════════════
// WebAuthn passkeys
// ═══════════════════════════════════════════════════════════════════════════
//
// Two ceremonies, each two requests:
//   register (authed): add a passkey to your account.
//   login    (anon):   sign in with a passkey, then mint the SAME session a
//                      password login would (createSession + access token +
//                      refresh cookie). A passkey session is indistinguishable
//                      from a password one downstream.
// Plus list/delete for the Settings → Security management block. The per-
// ceremony challenge is held single-use in the challenge store between the
// options and verify calls. Binary fields are stored base64url (Buffer).

const passkeyLoginByIp = new RateLimiter(50, 15 * 60_000, 'passkey-login-ip');
// Separate per-IP budget for the anonymous options endpoint so an
// options-flood can't drain the verify budget (or vice versa). Each
// options call writes to the challenge store; without this it's the only
// anonymous auth entrypoint with no throttle.
const passkeyOptionsByIp = new RateLimiter(50, 15 * 60_000, 'passkey-options-ip');

const passkeyRegVerifySchema = z.object({
  challengeId: z.string().min(1).max(64),
  response: z.record(z.string(), z.unknown()), // RegistrationResponseJSON
  deviceName: z.string().trim().max(60).optional(),
  // Step-up: enrolling a passkey plants a permanent login factor that survives
  // password reset + "log out everywhere", so require the account password on
  // this already-authed request. Gated here at verify (the credential-insert
  // point) rather than only at /options, because the anonymous /passkey/login/
  // options endpoint writes to the same challenge store — a challenge minted
  // there could otherwise be redeemed at an ungated verify to bypass /options.
  currentPassword: z.string().min(1).max(1024),
  // With 2FA on, a code as well: a passkey signs in without one from then on.
  code: z.string().trim().min(1).max(32).optional(),
});
const passkeyLoginVerifySchema = z.object({
  challengeId: z.string().min(1).max(64),
  response: z.record(z.string(), z.unknown()), // AuthenticationResponseJSON
});

// 1) Register options (authed) — exclude already-registered credentials.
authRouter.post('/passkey/register/options', requireAuth, requireHumanSession, async (c) => {
  const userId = requireUserId(c);
  const [user] = await db
    .select({ id: schema.users.id, username: schema.users.username, displayName: schema.users.displayName })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  if (!user) throw errors.notFound('User');
  const existing = await db
    .select({ credentialId: schema.webauthnCredentials.credentialId, transports: schema.webauthnCredentials.transports })
    .from(schema.webauthnCredentials)
    .where(eq(schema.webauthnCredentials.userId, userId))
    .orderBy(schema.webauthnCredentials.id);
  const options = registrationOptions(user, existing);
  const challengeId = newChallengeId();
  await challengeStore.put(challengeId, options.challenge);
  return c.json({ challengeId, options });
});

// 2) Register verify (authed) — store the new credential.
authRouter.post('/passkey/register/verify', requireAuth, requireHumanSession, validate('json', passkeyRegVerifySchema), async (c) => {
  const userId = requireUserId(c);
  const body = c.req.valid('json');
  // Before consuming the single-use challenge, so a wrong password or code
  // doesn't burn the ceremony.
  const checked = await assertStepUp(userId, body.currentPassword, body.code);
  const challenge = await challengeStore.take(body.challengeId);
  if (!challenge) throw errors.badRequest('Passkey challenge expired — please try again.');
  let passkey;
  try {
    passkey = verifyRegistration(body.response, challenge);
  } catch (err) {
    // The reason holds nothing of what was sent (see lib/webauthn).
    log.info('new passkey refused', { reason: (err as Error).message });
    throw errors.badRequest('Could not verify the passkey.');
  }
  try {
    await db.transaction(async (tx) => {
      // A reset by mail may have taken all passkeys away in the meantime. This
      // one would slip in behind it.
      const [account] = await tx
        .select({ passwordHash: schema.users.passwordHash })
        .from(schema.users)
        .where(eq(schema.users.id, userId))
        .for('update');
      if (account?.passwordHash !== checked) throw errors.invalidCredentials();
      await tx.insert(schema.webauthnCredentials).values({
        id: nextSnowflake(),
        userId,
        credentialId: passkey.credentialId,
        publicKey: passkey.publicKey,
        counter: passkey.counter,
        transports: passkey.transports ? JSON.stringify(passkey.transports) : null,
        deviceName: body.deviceName || null,
        backedUp: passkey.backedUp,
      });
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw errors.conflict('That passkey is already registered.');
    throw e;
  }
  // May unlock locked_in (first passkey) and double_locked (with 2FA on).
  void import('../services/achievements')
    .then((m) => m.syncAndNotifyAchievements(userId))
    .catch(() => {});
  return c.json({ ok: true });
});

// 3) Login options (anonymous) — discoverable credentials (no allowCredentials).
authRouter.post('/passkey/login/options', async (c) => {
  // Throttle per-IP (mirrors the verify guard) so this anonymous endpoint
  // can't be flooded. Guard on `ip` so a missing client IP doesn't hard-
  // fail legitimate ceremonies.
  const ip = getClientIp(c);
  if (ip) {
    const r = await passkeyOptionsByIp.consume(ip);
    if (!r.ok) throw errors.rateLimited(Math.ceil(r.retryAfterMs / 1000));
  }
  const options = authenticationOptions();
  const challengeId = newChallengeId();
  await challengeStore.put(challengeId, options.challenge);
  return c.json({ challengeId, options });
});

// 4) Login verify (anonymous) — verify the assertion, then mint a session.
authRouter.post('/passkey/login/verify', validate('json', passkeyLoginVerifySchema), async (c) => {
  const ip = getClientIp(c);
  if (ip) {
    const r = await passkeyLoginByIp.consume(ip);
    if (!r.ok) throw errors.rateLimited(Math.ceil(r.retryAfterMs / 1000));
  }
  const body = c.req.valid('json');
  const credentialId = body.response.id;
  if (!isCredentialId(credentialId)) throw errors.badRequest('Malformed passkey response.');

  // Both at once: whoever takes a passkey away by a reset sets another password
  // with that, and signIn compares with the one from before.
  const [found] = await db
    .select({ cred: schema.webauthnCredentials, user: schema.users })
    .from(schema.webauthnCredentials)
    .innerJoin(schema.users, eq(schema.users.id, schema.webauthnCredentials.userId))
    .where(eq(schema.webauthnCredentials.credentialId, credentialId))
    .limit(1);
  if (!found) throw errors.invalidCredentials();
  const { cred, user } = found;

  const challenge = await challengeStore.take(body.challengeId);
  if (!challenge) throw errors.badRequest('Passkey challenge expired — please try again.');

  let counter;
  try {
    counter = verifyAuthentication(body.response, challenge, cred);
  } catch (err) {
    log.info('passkey login refused', { reason: (err as Error).message });
    throw errors.badRequest('Could not verify the passkey.');
  }
  if (counter === null) {
    log.info('passkey login refused', { reason: 'wrong signature' });
    throw errors.invalidCredentials();
  }

  // Bump the replay counter + last-used stamp, if nobody has done that since it
  // was read, or taken the passkey away.
  const [used] = await db
    .update(schema.webauthnCredentials)
    .set({ counter, lastUsedAt: new Date() })
    .where(
      and(
        eq(schema.webauthnCredentials.id, cred.id),
        counter > 0 ? lt(schema.webauthnCredentials.counter, counter) : eq(schema.webauthnCredentials.counter, 0),
      ),
    )
    .returning({ id: schema.webauthnCredentials.id });
  if (!used) {
    log.info('passkey login refused', { reason: 'used or taken away at the same moment' });
    throw errors.invalidCredentials();
  }

  // Use isCurrentlyBanned (not raw bannedAt) so an EXPIRED timed ban doesn't
  // wrongly block passkey login — matches /login + /quick-login/redeem.
  if (user.deletedAt || isCurrentlyBanned(user)) throw errors.invalidCredentials();

  const accessToken = await signIn(c, user);
  return c.json({ user: toSelfUser(user), accessToken, expiresIn: env.ACCESS_TOKEN_TTL_SECONDS });
});

// List the current user's passkeys (Settings → Security).
authRouter.get('/passkey', requireAuth, requireHumanSession, async (c) => {
  const userId = requireUserId(c);
  const rows = await db
    .select({
      id: schema.webauthnCredentials.id,
      deviceName: schema.webauthnCredentials.deviceName,
      backedUp: schema.webauthnCredentials.backedUp,
      createdAt: schema.webauthnCredentials.createdAt,
      lastUsedAt: schema.webauthnCredentials.lastUsedAt,
    })
    .from(schema.webauthnCredentials)
    .where(eq(schema.webauthnCredentials.userId, userId))
    .orderBy(desc(schema.webauthnCredentials.createdAt), desc(schema.webauthnCredentials.id));
  const [user] = await db
    .select({ totpEnabled: schema.users.totpEnabled })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  return c.json({
    /** Whether adding one takes a two-factor code besides the password. */
    requires2FA: user?.totpEnabled === true,
    passkeys: rows.map((r) => ({
      id: r.id.toString(),
      deviceName: r.deviceName,
      backedUp: r.backedUp,
      createdAt: r.createdAt,
      lastUsedAt: r.lastUsedAt,
    })),
  });
});

// Remove one of the current user's passkeys. Step-up gated: stripping a login
// factor is as sensitive as adding one (an attacker with a transient token
// could otherwise remove the owner's passkeys), so require the account password.
authRouter.delete(
  '/passkey/:id',
  requireAuth,
  requireHumanSession,
  validate('param', z.object({ id: snowflakeSchema })),
  validate('json', z.object({ currentPassword: z.string().min(1).max(1024) })),
  async (c) => {
    const userId = requireUserId(c);
    const { id } = c.req.valid('param');
    const { currentPassword } = c.req.valid('json');
    await assertStepUpPassword(userId, currentPassword);
    await db
      .delete(schema.webauthnCredentials)
      .where(and(eq(schema.webauthnCredentials.id, BigInt(id)), eq(schema.webauthnCredentials.userId, userId)));
    return c.json({ ok: true });
  },
);
