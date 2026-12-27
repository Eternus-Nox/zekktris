/**
 * Whom POST /auth/register refuses, and what that costs them.
 *
 * An invite code must survive every refusal. And the answer goes by the index
 * that refused the account, not by the database's wording of it, which quotes
 * the name that was typed.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Hono } from 'hono';
import { eq, like } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { env } from '../src/env';
import { errorHandler } from '../src/middleware';
import { authRouter } from '../src/routes/auth';
import { addBannedWord, removeBannedWord } from '../src/services/security';
import { createUser, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
const app = new Hono();
app.onError(errorHandler);
app.route('/auth', authRouter);

const RUN = Date.now().toString(36);
const CODE = `code-${RUN}`;
const WORD = `zq${RUN}`;
const policy = env.ALLOW_REGISTRATION;

async function register(name: string, more: Record<string, string> = {}) {
  const res = await app.request('/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: `${name}.${RUN}@signing-up.test`,
      username: `${name}_${RUN}`,
      displayName: name,
      password: 'correct horse battery',
      dateOfBirth: '1990-01-01',
      code: CODE,
      ...more,
    }),
  });
  const { error } = (await res.json()) as { error?: { message: string } };
  return error?.message ?? res.status;
}

describe.runIf(dbReady)('signing up', () => {
  beforeAll(async () => {
    env.ALLOW_REGISTRATION = 'invite-only';
    await db.insert(schema.signupCodes).values({ code: CODE, maxUses: 2 });
    await addBannedWord(WORD, 'blocked', await createUser());
  });

  afterAll(async () => {
    env.ALLOW_REGISTRATION = policy;
    await db.delete(schema.users).where(like(schema.users.email, `%.${RUN}@signing-up.test`));
    await db.delete(schema.signupCodes).where(eq(schema.signupCodes.code, CODE));
    await removeBannedWord(WORD);
    await cleanupAll();
    await closeDb();
  });

  it('says what is taken, and leaves the code as good as it was', async () => {
    expect(await register('email_lover')).toBe(201);
    expect(await register('one', { username: `email_lover_${RUN}` })).toBe('Username is already taken');
    expect(await register('two', { email: `email_lover.${RUN}@signing-up.test` })).toBe('Email is already registered');
    expect(await register('three', { username: WORD })).toMatch(/^That username contains a word/);
    expect(await register('four', { displayName: WORD })).toMatch(/^That display name contains a word/);
    expect(await register('five')).toBe(201);
    expect(await register('six')).toBe('Signup code is invalid, expired, or already used');
  });
});
