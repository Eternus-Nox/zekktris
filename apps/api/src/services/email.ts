/**
 * Email service
 * -------------
 * Outbound email via SMTP (nodemailer). Used currently for password
 * reset; the same transport is the one all future email features
 * will route through.
 *
 * Configuration. SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS,
 * SMTP_FROM, SMTP_SECURE — all in apps/api/src/env.ts. Missing
 * SMTP_HOST or SMTP_FROM disables sending entirely; routes that
 * need email check `isEmailConfigured()` and return 503 with a
 * "this server hasn't enabled email" message in that case.
 *
 * Transport lifecycle. We lazy-init a single transporter on first
 * use and reuse it for every subsequent send. nodemailer's
 * transporter holds a connection pool internally, so this avoids
 * a per-send TCP+TLS handshake. We don't bother with an explicit
 * `verify()` call — the first real send will surface auth errors
 * the same way, and we don't want startup to crash if SMTP is
 * temporarily down.
 *
 * Error handling. sendEmail() rejects on failure. Callers should
 * catch and surface a generic "email failed to send" — never
 * include the underlying SMTP error message in the response,
 * since it can leak server config (relay hostname, auth method,
 * etc.) to whoever triggered the send.
 */

import nodemailer, { type Transporter } from 'nodemailer';
import { env } from '../env';
import { cleanNameText } from '../lib/validation';
import { log } from '../log';

let cachedTransport: Transporter | null = null;

/**
 * True iff the operator has set the minimum required SMTP config
 * (host + from-address). Routes that depend on email should check
 * this and return 503 when false rather than failing in send().
 */
export function isEmailConfigured(): boolean {
  return Boolean(env.SMTP_HOST && env.SMTP_FROM);
}

function getTransport(): Transporter {
  if (cachedTransport) return cachedTransport;
  if (!env.SMTP_HOST || !env.SMTP_FROM) {
    // Belt-and-suspenders — callers should have guarded with
    // isEmailConfigured() already, but throw a clear error if
    // they didn't.
    throw new Error('Email is not configured (missing SMTP_HOST or SMTP_FROM)');
  }
  cachedTransport = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE,
    // Auth is optional — some relays accept localhost-only or
    // IP-allowlisted connections without credentials. Omit the
    // auth object entirely in that case so nodemailer doesn't try
    // to PLAIN/LOGIN with empty values (relay would reject).
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
    // Pool — reuse connections across sends for the lifetime of
    // the process. nodemailer caps idle connections automatically.
    pool: true,
  });
  return cachedTransport;
}

interface SendEmailArgs {
  to: string;
  subject: string;
  text: string;
  /** Optional HTML body. If omitted, the email is plain-text only
      (which most modern clients render fine; we use HTML only when
      it adds real value over the text version). */
  html?: string;
}

/**
 * A failed send, for a log line: the error's kind and SMTP codes, never its
 * message, which can quote the recipient's address (a relay's "550 <…>:
 * Recipient address rejected").
 */
export function mailErrorForLog(err: unknown): Record<string, unknown> {
  const e = (err ?? {}) as { name?: unknown; code?: unknown; responseCode?: unknown };
  return {
    errName: typeof e.name === 'string' ? e.name : typeof err,
    ...(typeof e.code === 'string' ? { code: e.code } : {}),
    ...(typeof e.responseCode === 'number' ? { responseCode: e.responseCode } : {}),
  };
}

export async function sendEmail({ to, subject, text, html }: SendEmailArgs): Promise<void> {
  const transport = getTransport();
  await transport.sendMail({
    from: env.SMTP_FROM,
    to,
    subject,
    text,
    html,
  });
  // The subject says which mail it was; the recipient's address stays out of
  // the logs. Subjects never carry user-chosen text.
  log.info('email sent', { subject });
}

/**
 * Send a password-reset email. The link encodes the plaintext token;
 * the API stores only its SHA-256 hash. Body intentionally minimal
 * and plain — no marketing, no branding bloat. Includes both the
 * clickable link and the URL plaintext so mail clients that don't
 * render HTML still let the user copy-paste.
 */
export async function sendPasswordResetEmail(args: {
  to: string;
  resetUrl: string;
  /** Lifetime in minutes, surfaced in the email body. */
  expiresInMinutes: number;
}): Promise<void> {
  const { to, resetUrl, expiresInMinutes } = args;
  const subject = 'Reset your Zekktris password';
  const text = [
    'Someone (hopefully you) requested a password reset for your Zekktris account.',
    '',
    'To choose a new password, click the link below:',
    resetUrl,
    '',
    `This link expires in ${expiresInMinutes} minutes. If you didn't request the reset, you can ignore this email — your password won't change.`,
  ].join('\n');
  // Minimal HTML body. Just the link styled as a button, plus the
  // same plain-text URL underneath for clients that strip styling.
  // No images, no tracking pixels, no marketing footer — this is a
  // transactional security email.
  const html = `
    <div style="font-family: system-ui, -apple-system, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; color: #1a1a1a; line-height: 1.5;">
      <p>Someone (hopefully you) requested a password reset for your Zekktris account.</p>
      <p>To choose a new password, click the button below:</p>
      <p style="margin: 24px 0;">
        <a href="${escapeHtml(resetUrl)}" style="display: inline-block; padding: 10px 18px; background: #5865f2; color: white; text-decoration: none; border-radius: 6px; font-weight: 500;">
          Reset password
        </a>
      </p>
      <p style="font-size: 14px; color: #666;">Or copy this link:<br><span style="font-family: monospace; word-break: break-all;">${escapeHtml(resetUrl)}</span></p>
      <p style="font-size: 13px; color: #888; margin-top: 24px;">This link expires in ${expiresInMinutes} minutes. If you didn&rsquo;t request the reset, you can ignore this email &mdash; your password won&rsquo;t change.</p>
    </div>
  `;
  await sendEmail({ to, subject, text, html });
}

/** What a password reset took off an account whose address had never been
 *  confirmed (clearOnPasswordReset in services/passwordReset). */
export interface ResetRemovals {
  passkeys: number;
  /** Two-factor authentication was on (it goes with its recovery codes). */
  twoFactor: boolean;
  /** Bots whose API token and event callback were cleared. */
  botTokens: number;
  /** Supervision requests still waiting for an answer, either direction. */
  pendingFamilyInvites: number;
}

/** One line per kind of thing removed, in plain words; empty when nothing was. */
export function resetRemovalLines(removed: ResetRemovals): string[] {
  const count = (n: number, one: string, many: string) => (n === 1 ? `1 ${one}` : `${n} ${many}`);
  const lines: string[] = [];
  if (removed.passkeys > 0) lines.push(count(removed.passkeys, 'passkey', 'passkeys'));
  if (removed.twoFactor) lines.push('two-factor authentication, with its recovery codes');
  if (removed.botTokens > 0) lines.push(count(removed.botTokens, 'bot token', 'bot tokens'));
  if (removed.pendingFamilyInvites > 0) {
    lines.push(
      count(removed.pendingFamilyInvites, 'pending family invite', 'pending family invites'),
    );
  }
  return lines;
}

/**
 * Sent after a password reset that was also the first time the account's
 * address was confirmed: the reset removed what had been set up on the account
 * before then (see clearOnPasswordReset), and this says what. Almost always
 * the owner simply forgot their password and set those up themselves, so it
 * reads as a heads-up with the way back, not an alarm. Counts only: no names,
 * and no other account's address. Sends nothing when nothing was removed.
 */
export async function sendResetRemovalsNotice(args: {
  to: string;
  removed: ResetRemovals;
}): Promise<void> {
  const lines = resetRemovalLines(args.removed);
  if (lines.length === 0) return;
  const subject = 'Your Zekktris password was reset';
  const intro =
    'Your Zekktris password was just reset, which also confirmed your email address for the first time.';
  const why =
    'So that nobody else who signed up with your address keeps a way in, the reset also removed what was set up on the account before then:';
  const after =
    'If you set these up yourself, nothing is wrong: you can set them up again in Settings.';
  const text = [intro, '', why, ...lines.map((line) => `  - ${line}`), '', after].join('\n');
  const html = `
    <div style="font-family: system-ui, -apple-system, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; color: #1a1a1a; line-height: 1.5;">
      <p>${escapeHtml(intro)}</p>
      <p>${escapeHtml(why)}</p>
      <ul>${lines.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>
      <p style="font-size: 14px; color: #666;">${escapeHtml(after)}</p>
    </div>
  `;
  await sendEmail({ to: args.to, subject, text, html });
}

/**
 * Signup email verification. Sent at registration (and on resend) to
 * confirm the address before the account can be used. The link only works
 * signed in to that account (POST /auth/verify-email), which the mail says up
 * front, so being asked for the password isn't a surprise.
 *
 * `alreadyVerified`: the account is in use already (it was verified while the
 * server had no mail) and only needs the address proven, so the mail doesn't
 * greet it like a new signup.
 */
export async function sendEmailVerification(args: {
  to: string;
  verifyUrl: string;
  expiresInMinutes: number;
  alreadyVerified?: boolean;
}): Promise<void> {
  const { to, verifyUrl, expiresInMinutes } = args;
  const subject = args.alreadyVerified
    ? 'Confirm your Zekktris email address'
    : 'Verify your Zekktris email';
  const intro = args.alreadyVerified
    ? 'Please confirm that this email address belongs to your Zekktris account.'
    : 'Welcome to Zekktris! Please confirm your email address to start using your account.';
  const text = [
    intro,
    '',
    "Verify your email by clicking the link below. You'll be asked to sign in if you aren't already:",
    verifyUrl,
    '',
    `This link expires in ${expiresInMinutes} minutes.`,
  ].join('\n');
  const html = `
    <div style="font-family: system-ui, -apple-system, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; color: #1a1a1a; line-height: 1.5;">
      <p>${intro}</p>
      <p>Click the button below. You&rsquo;ll be asked to sign in if you aren&rsquo;t already.</p>
      <p style="margin: 24px 0;">
        <a href="${escapeHtml(verifyUrl)}" style="display: inline-block; padding: 10px 18px; background: #5865f2; color: white; text-decoration: none; border-radius: 6px; font-weight: 500;">
          Verify email
        </a>
      </p>
      <p style="font-size: 14px; color: #666;">Or copy this link:<br><span style="font-family: monospace; word-break: break-all;">${escapeHtml(verifyUrl)}</span></p>
      <p style="font-size: 13px; color: #888; margin-top: 24px;">This link expires in ${expiresInMinutes} minutes.</p>
    </div>
  `;
  await sendEmail({ to, subject, text, html });
}

/**
 * A display name to quote in an email body: invisible and bidi characters
 * dropped, line breaks flattened to spaces, capped. Empty when nothing
 * visible is left.
 */
function nameForEmailBody(name: string): string {
  return Array.from(cleanNameText(name.replace(/\s+/g, ' ')))
    .slice(0, 64)
    .join('');
}

/**
 * A minor asked this address to supervise their Zekktris account, but no
 * account has proven it owns the address yet. Nothing is stored for such an
 * address (the request would otherwise go to whoever typed it at signup), so
 * the mail says how to get there and have the request sent again.
 *
 * With `confirm`, an account has this address without having proven it (never
 * confirmed, or verified while the server had no mail; the apps don't ask the
 * latter), so the mail carries a link that proves it, opened signed in to that
 * account; the recipient may also be someone whose address a stranger signed
 * up with. Without, no account has the address and the way on is to create
 * one with it, and to confirm it: the web app insists on that at sign-up, the
 * phone apps don't. Parental Controls is behind a switch in every app, so the
 * mail links to its web page, which opens without it. `childName` is a display
 * name only — no account/contact details are leaked.
 *
 * The name is the requester's own text and this mail goes to an address they
 * typed, so it stays out of the Subject (an inbox list would show it as the
 * instance's words) and appears only in the body, as a quoted name.
 */
export async function sendParentLinkInvitationEmail(args: {
  to: string;
  childName: string;
  confirm?: { verifyUrl: string; expiresInMinutes: number } | null;
}): Promise<void> {
  const { to, confirm } = args;
  const childName = nameForEmailBody(args.childName);
  // Signs in first when needed, then opens Parental Controls.
  const familyUrl = `${env.PUBLIC_URL}/login?next=/family`;
  const forgotUrl = `${env.PUBLIC_URL}/forgot-password`;
  const registerUrl = `${env.PUBLIC_URL}/register`;
  const subject = 'A Zekktris user asked you to supervise their account';
  const who = childName ? `A Zekktris user named "${childName}"` : 'A Zekktris user';
  const whoHtml = childName
    ? `A Zekktris user named <strong>${escapeHtml(childName)}</strong>`
    : 'A Zekktris user';
  const button = (href: string, label: string) => `
      <p style="margin: 24px 0;">
        <a href="${escapeHtml(href)}" style="display: inline-block; padding: 10px 18px; background: #5865f2; color: white; text-decoration: none; border-radius: 6px; font-weight: 500;">
          ${label}
        </a>
      </p>
      <p style="font-size: 14px; color: #666;">Or copy this link:<br><span style="font-family: monospace; word-break: break-all;">${escapeHtml(href)}</span></p>`;
  const link = (href: string, label: string) => `<a href="${escapeHtml(href)}">${label}</a>`;
  const where =
    'In the iPhone and Android apps, turn on "Parental controls" in Settings to see it.';
  const ignore =
    "If you don't recognize this, you can ignore this email — nothing happens without your approval.";

  if (confirm) {
    const text = [
      `${who} added your email as their guardian on Zekktris (a chat app) and is asking you to supervise their account.`,
      '',
      "There's a Zekktris account with this email address that hasn't confirmed it yet, so the request can't reach it. If the account is yours, confirm the address with the link below (you'll be asked to sign in to it if you aren't already), then ask them to send the invite again.",
      confirm.verifyUrl,
      '',
      `This link expires in ${confirm.expiresInMinutes} minutes.`,
      '',
      `The new invite will wait for your approval in Parental Controls: ${familyUrl}`,
      where,
      '',
      `If you didn't create that account, someone else signed up with your address. Resetting its password makes the account yours: ${forgotUrl}`,
      '',
      ignore,
    ].join('\n');
    const html = `
    <div style="font-family: system-ui, -apple-system, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; color: #1a1a1a; line-height: 1.5;">
      <p>${whoHtml} added your email as their guardian on Zekktris and is asking you to supervise their account.</p>
      <p>There&rsquo;s a Zekktris account with this email address that hasn&rsquo;t confirmed it yet, so the request can&rsquo;t reach it. If the account is yours, confirm the address with the button below (you&rsquo;ll be asked to sign in to it if you aren&rsquo;t already), then ask them to send the invite again.</p>${button(confirm.verifyUrl, 'Confirm email')}
      <p style="font-size: 13px; color: #888;">This link expires in ${confirm.expiresInMinutes} minutes.</p>
      <p style="font-size: 14px; color: #666;">The new invite will wait for your approval in ${link(familyUrl, 'Parental Controls')}. ${escapeHtml(where)}</p>
      <p style="font-size: 14px; color: #666;">If you didn&rsquo;t create that account, someone else signed up with your address. ${link(forgotUrl, 'Resetting its password')} makes the account yours.</p>
      <p style="font-size: 13px; color: #888; margin-top: 24px;">${escapeHtml(ignore)}</p>
    </div>
  `;
    await sendEmail({ to, subject, text, html });
    return;
  }

  const text = [
    `${who} added your email as their guardian on Zekktris (a chat app) and is asking you to supervise their account.`,
    '',
    'To approve, create a Zekktris account with this email address and open the confirmation link we email you, then ask them to send the invite again.',
    registerUrl,
    '',
    `The new invite will wait for your approval in Parental Controls: ${familyUrl}`,
    where,
    '',
    `Already on Zekktris with a different email address? Send them a request from Parental Controls → Supervise a child account (ask them for their username): ${familyUrl}`,
    '',
    ignore,
  ].join('\n');
  const html = `
    <div style="font-family: system-ui, -apple-system, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; color: #1a1a1a; line-height: 1.5;">
      <p>${whoHtml} added your email as their guardian on Zekktris and is asking you to supervise their account.</p>
      <p>To approve, create a Zekktris account with this email address and open the confirmation link we email you, then ask them to send the invite again.</p>${button(registerUrl, 'Create account')}
      <p style="font-size: 14px; color: #666;">The new invite will wait for your approval in ${link(familyUrl, 'Parental Controls')}. ${escapeHtml(where)}</p>
      <p style="font-size: 14px; color: #666;">Already on Zekktris with a different email address? Send them a request from ${link(familyUrl, 'Parental Controls')} → <strong>Supervise a child account</strong> (ask them for their username).</p>
      <p style="font-size: 13px; color: #888; margin-top: 24px;">${escapeHtml(ignore)}</p>
    </div>
  `;
  await sendEmail({ to, subject, text, html });
}

/**
 * Verification email for an email-change request. Sent to the NEW
 * address (not the old one) because the user may be migrating
 * because they lost access to the old account.
 */
export async function sendEmailChangeVerification(args: {
  to: string;
  confirmUrl: string;
  /** Lifetime in minutes, surfaced in the email body. */
  expiresInMinutes: number;
}): Promise<void> {
  const { to, confirmUrl, expiresInMinutes } = args;
  const subject = 'Confirm your new Zekktris email';
  const text = [
    "Someone (hopefully you) asked to change their Zekktris account's email to this address.",
    '',
    'To confirm the change, click the link below:',
    confirmUrl,
    '',
    `This link expires in ${expiresInMinutes} minutes. If you didn't request this change, you can safely ignore the email — nothing will be changed.`,
  ].join('\n');
  const html = `
    <div style="font-family: system-ui, -apple-system, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; color: #1a1a1a; line-height: 1.5;">
      <p>Someone (hopefully you) asked to change their Zekktris account&rsquo;s email to this address.</p>
      <p>To confirm the change, click the button below:</p>
      <p style="margin: 24px 0;">
        <a href="${escapeHtml(confirmUrl)}" style="display: inline-block; padding: 10px 18px; background: #5865f2; color: white; text-decoration: none; border-radius: 6px; font-weight: 500;">
          Confirm new email
        </a>
      </p>
      <p style="font-size: 14px; color: #666;">Or copy this link:<br><span style="font-family: monospace; word-break: break-all;">${escapeHtml(confirmUrl)}</span></p>
      <p style="font-size: 13px; color: #888; margin-top: 24px;">This link expires in ${expiresInMinutes} minutes. If you didn&rsquo;t request this change, you can safely ignore the email &mdash; nothing will be changed.</p>
    </div>
  `;
  await sendEmail({ to, subject, text, html });
}

/**
 * Sent to the OLD address when instance staff change an account's email
 * (Admin → Account Info). Staff act on the account holder's request — usually
 * because they lost the old address — but a change the owner didn't ask for is
 * exactly what an account takeover looks like, so the address being replaced
 * always hears about it. The new address is masked, as in the owner's own
 * notice below: the old mailbox may no longer be the owner's. No link to
 * click: there is nothing to confirm, only something to report.
 */
export async function sendEmailChangedByStaffNotice(args: {
  to: string;
  newEmail: string;
}): Promise<void> {
  const { to } = args;
  const masked = maskEmail(args.newEmail);
  const subject = 'Your Zekktris email address was changed';
  const text = [
    'The email address on your Zekktris account was changed by the Zekktris team.',
    '',
    `New address: ${masked}`,
    '',
    "If you asked for this, there's nothing else to do. If you didn't, reply to this email or contact support straight away — this address will no longer receive password resets for the account.",
  ].join('\n');
  const html = `
    <div style="font-family: system-ui, -apple-system, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; color: #1a1a1a; line-height: 1.5;">
      <p>The email address on your Zekktris account was changed by the Zekktris team.</p>
      <p><strong>New address:</strong> ${escapeHtml(masked)}</p>
      <p style="font-size: 14px; color: #666;">If you asked for this, there&rsquo;s nothing else to do. If you didn&rsquo;t, reply to this email or contact support straight away &mdash; this address will no longer receive password resets for the account.</p>
    </div>
  `;
  await sendEmail({ to, subject, text, html });
}

/**
 * Sent to the OLD address when the account holder confirms a change of email
 * (Settings → email change). Whoever made it had the password and a live
 * session; if that wasn't the owner, this is the owner's only sign that their
 * recovery address is gone. The new address is masked: the old mailbox may no
 * longer be the owner's, which is often why the address was changed. No link
 * to click, like the staff notice.
 */
export async function sendEmailChangedNotice(args: {
  to: string;
  newEmail: string;
}): Promise<void> {
  const { to } = args;
  const masked = maskEmail(args.newEmail);
  const subject = 'Your Zekktris email address was changed';
  const text = [
    `The email address on your Zekktris account was changed to ${masked}.`,
    '',
    "If you made this change, there's nothing else to do. If you didn't, someone else may be signed in to your account: contact support straight away — this address will no longer receive password resets for the account.",
  ].join('\n');
  const html = `
    <div style="font-family: system-ui, -apple-system, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px; color: #1a1a1a; line-height: 1.5;">
      <p>The email address on your Zekktris account was changed to <strong>${escapeHtml(masked)}</strong>.</p>
      <p style="font-size: 14px; color: #666;">If you made this change, there&rsquo;s nothing else to do. If you didn&rsquo;t, someone else may be signed in to your account: contact support straight away &mdash; this address will no longer receive password resets for the account.</p>
    </div>
  `;
  await sendEmail({ to, subject, text, html });
}

/** "jordan@example.com" → "j***@example.com": enough for the owner to
 *  recognize their own address (or spot a stranger's), not enough to hand
 *  the whole address to whoever reads the old mailbox. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0) return '***';
  const first = Array.from(email.slice(0, at))[0] ?? '';
  return `${first}***@${email.slice(at + 1)}`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
