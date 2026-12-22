/**
 * PATCH /users/@me — names can't render blank or hide a listed word.
 *
 * Display names go through the single-line name clean-up (invisible and bidi
 * characters out, blank or multi-line names refused), and the identity word
 * filter matches the folded text too, so a joiner the name legitimately keeps,
 * or fullwidth letters, can't carry a listed word through. Invisible
 * characters are written as escapes.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { usersRouter } from '../src/routes/users';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { createUser, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping name hygiene tests — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/users', usersRouter);

async function tokenFor(userId: bigint): Promise<string> {
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  return signAccessToken({ userId, sessionId: session.id });
}

function patchMe(token: string, body: unknown) {
  return app.request('/users/@me', {
    method: 'PATCH',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function profile(userId: bigint) {
  const [row] = await db
    .select({ displayName: schema.users.displayName, tagLabel: schema.users.tagLabel })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  return row!;
}

describe.runIf(dbReady)('PATCH /users/@me — invisible characters in names', () => {
  // The filter is DB-backed; seed the preset list like clantag-profanity does.
  beforeAll(async () => {
    const { seedPresetWordsIfEmpty } = await import('../src/services/security');
    await seedPresetWordsIfEmpty();
  });

  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('refuses a display name that would render blank, and keeps the old one', async () => {
    const uid = await createUser();
    const token = await tokenFor(uid);
    for (const displayName of ['\u{3164}', '\u{3164}\u{3164}', '\u{2800}', '\u{115F}\u{1160}', '\u{200E}', '\u{200D}']) {
      expect((await patchMe(token, { displayName })).status).toBe(400);
    }
    expect((await profile(uid)).displayName).toBe('Seed User');
  });

  it('refuses a display name with a line break', async () => {
    const uid = await createUser();
    expect((await patchMe(await tokenFor(uid), { displayName: 'Bob\nSmith' })).status).toBe(400);
  });

  it('stores a display name without its bidi and invisible characters', async () => {
    const uid = await createUser();
    const res = await patchMe(await tokenFor(uid), { displayName: '\u{202E}Ali\u{AD}ce\u{2062}' });
    expect(res.status).toBe(200);
    expect((await profile(uid)).displayName).toBe('Alice');
  });

  it('keeps the joiner a Persian name needs', async () => {
    const uid = await createUser();
    const name = '\u{639}\u{644}\u{6CC}\u{200C}\u{631}\u{636}\u{627}';
    expect((await patchMe(await tokenFor(uid), { displayName: name })).status).toBe(200);
    expect((await profile(uid)).displayName).toBe(name);
  });

  it('catches a listed word split by a joiner the name keeps', async () => {
    const uid = await createUser();
    const res = await patchMe(await tokenFor(uid), { displayName: 'fu\u{200D}ck' });
    expect(res.status).toBe(400);
    expect((await profile(uid)).displayName).toBe('Seed User');
  });

  it('catches a listed word in fullwidth letters in a name tag', async () => {
    const uid = await createUser();
    const res = await patchMe(await tokenFor(uid), { tagLabel: '\u{FF53}\u{FF48}\u{FF49}\u{FF54}' });
    expect(res.status).toBe(400);
    expect((await profile(uid)).tagLabel ?? null).toBeNull();
  });
});
