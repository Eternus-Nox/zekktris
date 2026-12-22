/**
 * The server's own placeholder domains (deleted accounts under
 * deleted.invalid, bots under bots.zekktris.local), and .invalid and
 * .localhost, can't be claimed as a new address. .local, .test and .example
 * stay open: office-network self-hosts and test setups use them. Lookups keep
 * the plain emailSchema so an account that already holds one can still sign
 * in.
 */
import { describe, it, expect } from 'vitest';
import { emailSchema, isReservedEmailDomain, newEmailSchema } from '../src/lib/validation';

describe('isReservedEmailDomain', () => {
  it('flags the server placeholders and the never-deliverable TLDs', () => {
    for (const email of [
      'deleted-123@deleted.invalid',
      'deleted-123-0a1b2c@deleted.invalid',
      'me@anything.invalid',
      'bot-123@bots.zekktris.local',
      'BOT-123@BOTS.ZEKKTRIS.LOCAL',
      'bot-123@bots.zekktris.local.',
      'x@eu.bots.zekktris.local',
      'me@localhost',
      'me@app.localhost',
      'me@deleted.invalid.',
    ]) {
      expect(isReservedEmailDomain(email)).toBe(true);
    }
  });

  it('leaves office-network and test domains open', () => {
    for (const email of ['me@host.local', 'ME@HOST.LOCAL', 'me@example.test', 'me@docs.example', 'me@zekktris.local', 'me@notbots.zekktris.local']) {
      expect(isReservedEmailDomain(email)).toBe(false);
    }
  });

  it('runs in linear time on a long run of dots', () => {
    // /\.+$/ backtracked quadratically here, and a refine still runs on input
    // that failed the email checks.
    const started = performance.now();
    expect(isReservedEmailDomain(`x@${'.'.repeat(200_000)}a`)).toBe(false);
    expect(isReservedEmailDomain(`x@a.invalid${'.'.repeat(200_000)}`)).toBe(true);
    expect(newEmailSchema.safeParse(`x@${'.'.repeat(1_000_000)}a`).success).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('leaves real domains alone, even ones that contain a reserved word', () => {
    for (const email of [
      'me@example.com',
      'me@gmail.com',
      'me@test.com',
      'me@local.dev',
      'me@invalid.org',
      'me@mail.testing',
      'test@example.org',
    ]) {
      expect(isReservedEmailDomain(email)).toBe(false);
    }
  });
});

describe('newEmailSchema', () => {
  it('refuses a reserved domain', () => {
    expect(newEmailSchema.safeParse('deleted-1@deleted.invalid').success).toBe(false);
    expect(newEmailSchema.safeParse('bot-1@bots.zekktris.local').success).toBe(false);
    expect(newEmailSchema.safeParse('Someone@Deleted.INVALID').success).toBe(false);
    expect(newEmailSchema.safeParse('someone@example.test').success).toBe(true);
  });

  it('normalizes and accepts a real address like emailSchema does', () => {
    expect(newEmailSchema.parse('  Alice@Example.COM ')).toBe('alice@example.com');
  });

  it('still rejects what emailSchema rejects', () => {
    expect(newEmailSchema.safeParse('not-an-email').success).toBe(false);
  });
});

describe('emailSchema (lookups)', () => {
  it('keeps accepting reserved domains so existing accounts can still sign in', () => {
    expect(emailSchema.parse('owner@lan.local')).toBe('owner@lan.local');
    expect(emailSchema.parse('someone@example.test')).toBe('someone@example.test');
  });
});
