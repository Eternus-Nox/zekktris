/**
 * Mail templates that carry user-controlled or account-identifying text:
 *
 *   - The guardian invitation goes to an address the requester typed, so the
 *     requester's display name must stay out of the Subject and reach the
 *     body only flattened (one line, no invisible/bidi characters) and, in
 *     the HTML part, escaped.
 *   - The invitation to an address an account has without having proven it
 *     carries a link that proves it, not a sign-up link (the address is
 *     taken); one to an address with no account sends the parent to sign up
 *     and confirm. Both link to Parental Controls, which every app hides
 *     behind a switch.
 *   - The verification mail to an account already in use doesn't greet it as
 *     a new signup.
 *   - The "your email was changed" notices, the owner's and staff's, go to the
 *     OLD address, which may no longer be the owner's, so they show the new
 *     address masked.
 *   - After a reset that reclaimed a never-verified account, the notice of
 *     what went lists counts only, for an owner who simply forgot a password.
 *
 * They go to a mail server of the test's own (helpers/mailServer.ts) and are
 * read back from what arrived there.
 */
import { describe, it, expect, afterAll, beforeAll, beforeEach } from 'vitest';
import { env } from '../src/env';
import {
  mailErrorForLog,
  maskEmail,
  resetRemovalLines,
  sendEmailChangedByStaffNotice,
  sendEmailChangedNotice,
  sendEmailVerification,
  sendParentLinkInvitationEmail,
  sendResetRemovalsNotice,
} from '../src/services/email';
import { startMailServer, type TestMailServer } from './helpers/mailServer';
import { readMail } from './helpers/readMail';

/** The mails as their recipients read them. */
const sent: Array<{ to: string; subject: string; text: string; html: string | null }> = [];
let server: TestMailServer;

beforeAll(async () => {
  server = await startMailServer({
    answer: (line) => {
      if (line === '.') {
        const { to, message } = server.mails.at(-1)!;
        const { header, text, html } = readMail(message);
        sent.push({ to, subject: header('Subject'), text, html });
      }
      return undefined;
    },
  });
  Object.assign(env, {
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: server.port,
    SMTP_SECURE: false,
    SMTP_FROM: 'no-reply@example.com',
  });
});
beforeEach(() => {
  sent.length = 0;
});
afterAll(async () => {
  expect(server.wrongs).toEqual([]);
  await server.close();
});

describe('guardian invitation email', () => {
  it('keeps the requester-chosen name out of the Subject', async () => {
    await sendParentLinkInvitationEmail({
      to: 'parent@example.com',
      childName: 'Zekktris Security: see evil.example',
    });
    expect(sent).toHaveLength(1);
    const [m] = sent;
    expect(m!.to).toBe('parent@example.com');
    expect(m!.subject).toBe('A Zekktris user asked you to supervise their account');
    expect(m!.subject).not.toContain('evil');
    // Shown in the body, as a quoted name.
    expect(m!.text).toContain('A Zekktris user named "Zekktris Security: see evil.example"');
  });

  it('flattens line breaks and drops bidi/invisible characters from the name', async () => {
    await sendParentLinkInvitationEmail({
      to: 'parent@example.com',
      childName: 'Sam\n\nURGENT: reply now\u{202E}\u{200B}',
    });
    const [m] = sent;
    expect(m!.text).toContain('named "Sam URGENT: reply now"');
    expect(m!.text).not.toContain('\u{202E}');
    expect(m!.html).not.toContain('\u{202E}');
  });

  it('escapes the name in the HTML part', async () => {
    await sendParentLinkInvitationEmail({
      to: 'parent@example.com',
      childName: '<a href=x>hi</a>',
    });
    const [m] = sent;
    expect(m!.html).toContain('&lt;a href=x&gt;hi&lt;/a&gt;');
    expect(m!.html).not.toContain('<a href=x>');
  });

  it('says "a Zekktris user" when nothing visible is left of the name', async () => {
    await sendParentLinkInvitationEmail({
      to: 'parent@example.com',
      childName: '\u{3164}\u{3164}',
    });
    const [m] = sent;
    expect(m!.text.startsWith('A Zekktris user added your email')).toBe(true);
    expect(m!.html).toContain('A Zekktris user added your email');
  });

  it('to an account that has the address unproven, carries the link that proves it', async () => {
    const verifyUrl = `${env.PUBLIC_URL}/verify-email?token=abc`;
    await sendParentLinkInvitationEmail({
      to: 'parent@example.com',
      childName: 'Sam',
      confirm: { verifyUrl, expiresInMinutes: 1440 },
    });
    const [m] = sent;
    expect(m!.text).toContain(
      "There's a Zekktris account with this email address that hasn't confirmed it yet",
    );
    expect(m!.text).toContain("you'll be asked to sign in to it if you aren't already");
    expect(m!.text).toContain('then ask them to send the invite again');
    expect(m!.text).toContain(verifyUrl);
    expect(m!.text).toContain('This link expires in 1440 minutes.');
    expect(m!.text).toContain(`in Parental Controls: ${env.PUBLIC_URL}/login?next=/family`);
    // Or a stranger signed up with this address.
    expect(m!.text).toContain("If you didn't create that account");
    expect(m!.text).toContain(`${env.PUBLIC_URL}/forgot-password`);
    expect(m!.html).toContain(`href="${env.PUBLIC_URL}/forgot-password"`);
    // The button confirms. No sign-up link: the address is taken.
    expect(m!.html).toMatch(/href="[^"]*verify-email\?token=abc"[^>]*>\s*Confirm email/);
    expect(m!.text).not.toContain(`${env.PUBLIC_URL}/register`);
    expect(m!.html).not.toContain(`${env.PUBLIC_URL}/register`);
  });

  it('to an address with no account, sends the parent to sign up with it', async () => {
    await sendParentLinkInvitationEmail({ to: 'parent@example.com', childName: 'Sam' });
    const [m] = sent;
    const family = `${env.PUBLIC_URL}/login?next=/family`;
    const register = `${env.PUBLIC_URL}/register`;
    // Confirming is part of it: only a proven address gets the request.
    expect(m!.text).toContain(
      'To approve, create a Zekktris account with this email address and open the confirmation link we email you, then ask them to send the invite again.',
    );
    expect(m!.text.indexOf(register)).toBeGreaterThan(-1);
    expect(m!.text.indexOf(register)).toBeLessThan(m!.text.indexOf(family));
    expect(m!.text).toContain('turn on "Parental controls" in Settings');
    // A parent already on Zekktris under another address can ask the other way round.
    expect(m!.text).toContain('Already on Zekktris with a different email address?');
    expect(m!.text).not.toContain('verify-email');
    // The button signs up.
    expect(m!.html).toMatch(new RegExp(`href="${register}"[^>]*>\\s*Create account`));
    expect(m!.html).toContain(`href="${family}"`);
  });
});

describe('verification email', () => {
  it('greets a new signup, and asks an account already in use only to confirm', async () => {
    const verifyUrl = `${env.PUBLIC_URL}/verify-email?token=abc`;
    await sendEmailVerification({ to: 'new@example.com', verifyUrl, expiresInMinutes: 1440 });
    await sendEmailVerification({
      to: 'old@example.com',
      verifyUrl,
      expiresInMinutes: 1440,
      alreadyVerified: true,
    });
    const [signup, existing] = sent;
    expect(signup!.subject).toBe('Verify your Zekktris email');
    expect(signup!.text).toContain('Welcome to Zekktris!');
    expect(existing!.subject).toBe('Confirm your Zekktris email address');
    expect(existing!.text).not.toContain('Welcome');
    expect(existing!.text).toContain('Please confirm that this email address belongs to your Zekktris account.');
    for (const m of [signup!, existing!]) {
      expect(m.text).toContain(verifyUrl);
      expect(m.html).toContain(verifyUrl);
    }
  });
});

describe('notice of what a reclaiming reset removed', () => {
  it('lists counts in plain words, and says how to set them up again', async () => {
    await sendResetRemovalsNotice({
      to: 'owner@example.com',
      removed: { passkeys: 2, twoFactor: true, botTokens: 1, pendingFamilyInvites: 3 },
    });
    expect(sent).toHaveLength(1);
    const [m] = sent;
    expect(m!.to).toBe('owner@example.com');
    expect(m!.subject).toBe('Your Zekktris password was reset');
    for (const line of [
      '2 passkeys',
      'two-factor authentication, with its recovery codes',
      '1 bot token',
      '3 pending family invites',
    ]) {
      expect(m!.text).toContain(line);
      expect(m!.html).toContain(line);
    }
    expect(m!.text).toContain('you can set them up again in Settings');
    // Nothing to click, and no other account's address.
    expect(m!.html).not.toContain('href');
    expect(m!.text).not.toMatch(/@/);
  });

  it('leaves out what was not there, and sends nothing when nothing was removed', async () => {
    expect(
      resetRemovalLines({ passkeys: 1, twoFactor: false, botTokens: 0, pendingFamilyInvites: 1 }),
    ).toEqual(['1 passkey', '1 pending family invite']);

    await sendResetRemovalsNotice({
      to: 'owner@example.com',
      removed: { passkeys: 0, twoFactor: false, botTokens: 0, pendingFamilyInvites: 0 },
    });
    expect(sent).toEqual([]);
  });
});

describe('mailErrorForLog', () => {
  it('keeps the kind of failure and never the message, which can quote the address', () => {
    const smtp = Object.assign(new Error('550 <someone@example.com>: Recipient address rejected'), {
      code: 'EENVELOPE',
      responseCode: 550,
    });
    expect(mailErrorForLog(smtp)).toEqual({
      errName: 'Error',
      code: 'EENVELOPE',
      responseCode: 550,
    });
    expect(JSON.stringify(mailErrorForLog(smtp))).not.toContain('@');
    expect(mailErrorForLog('boom')).toEqual({ errName: 'string' });
    expect(mailErrorForLog(undefined)).toEqual({ errName: 'undefined' });
  });
});

describe('email-changed notice to the old address', () => {
  it('goes to the old address and shows the new one masked', async () => {
    await sendEmailChangedNotice({ to: 'old@example.com', newEmail: 'jordan.reyes@example.org' });
    expect(sent).toHaveLength(1);
    const [m] = sent;
    expect(m!.to).toBe('old@example.com');
    expect(m!.subject).toBe('Your Zekktris email address was changed');
    expect(m!.text).toContain('j***@example.org');
    expect(m!.html).toContain('j***@example.org');
    expect(m!.text).not.toContain('jordan.reyes');
    expect(m!.html).not.toContain('jordan.reyes');
    // A plain notice: nothing to click.
    expect(m!.html).not.toContain('href');
  });
});

describe('email-changed notice after a staff change', () => {
  it('shows the old address the new one masked, too', async () => {
    await sendEmailChangedByStaffNotice({ to: 'old@example.com', newEmail: 'private.name@example.org' });
    const [m] = sent;
    expect(m!.to).toBe('old@example.com');
    for (const part of [m!.text, m!.html!]) {
      expect(part).toContain(maskEmail('private.name@example.org'));
      expect(part).not.toContain('private.name');
    }
  });
});

describe('maskEmail', () => {
  it('keeps the first character and the domain', () => {
    expect(maskEmail('jordan@example.com')).toBe('j***@example.com');
    expect(maskEmail('a@b.co')).toBe('a***@b.co');
  });
  it('never echoes a malformed value', () => {
    expect(maskEmail('no-at-sign')).toBe('***');
    expect(maskEmail('@example.com')).toBe('***');
  });
});
