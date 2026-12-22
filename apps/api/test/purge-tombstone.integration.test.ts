/**
 * The address a deleted account's row keeps must be unguessable.
 *
 * It used to be `deleted-<id>@deleted.invalid`. The id is public, the address
 * passed the email schema and users.email is unique, so anyone could register
 * that address in advance; the tombstone UPDATE then failed with a unique
 * violation after the victim's sessions and server messages were already
 * gone, and every retry failed the same way.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { purgeAccount } from '../src/services/purge';
import { createUser, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping tombstone tests — no database reachable');
}

async function row(userId: bigint) {
  const [r] = await db
    .select({ email: schema.users.email, deletedAt: schema.users.deletedAt })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  return r!;
}

describe.runIf(dbReady)('account deletion tombstone address', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('is not blocked by an account holding the old placeholder address', async () => {
    const victim = await createUser();
    const squatter = await createUser();
    const oldPlaceholder = `deleted-${victim}@deleted.invalid`;
    await db.update(schema.users).set({ email: oldPlaceholder }).where(eq(schema.users.id, squatter));

    await purgeAccount(victim);

    const gone = await row(victim);
    expect(gone.deletedAt).not.toBeNull();
    expect(gone.email).toMatch(new RegExp(`^deleted-${victim}-[0-9a-f]{24}@deleted\\.invalid$`));
    expect((await row(squatter)).email).toBe(oldPlaceholder);
  });

  it('differs for every deleted account', async () => {
    const a = await createUser();
    const b = await createUser();
    await purgeAccount(a);
    await purgeAccount(b);
    const [ea, eb] = [(await row(a)).email, (await row(b)).email];
    expect(ea).not.toBe(eb);
    expect(ea).not.toBe(`deleted-${a}@deleted.invalid`);
    expect(eb).not.toBe(`deleted-${b}@deleted.invalid`);
  });
});
