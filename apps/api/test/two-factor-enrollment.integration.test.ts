/**
 * Switching on two-factor while something else happens to it: a second click,
 * another tab that begins anew, a password reset. Whatever comes first, the
 * factor that is on must be the one that somebody has just shown a code of,
 * and the recovery codes the ones they were given.
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { db, schema } from '../src/db';
import {
  beginEnrollment,
  confirmEnrollment,
  consumeRecoveryCode,
  remainingRecoveryCodes,
  totpCode,
} from '../src/services/twoFactor';
import { cleanupAll, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();
const ENABLED = 'Two-factor authentication is already enabled';

const begin = (userId: bigint) => beginEnrollment({ userId, accountName: 'nick', issuer: 'Zekktris' });
const codeOf = (secret: string) => totpCode(secret, Math.floor(Date.now() / 1000));

async function stored(userId: bigint) {
  const [user] = await db
    .select({ secret: schema.users.totpSecret, enabled: schema.users.totpEnabled })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  return user!;
}

/** Runs `work` while somebody else has the account, who then changes it. */
async function meanwhile<T>(userId: bigint, change: Partial<typeof schema.users.$inferInsert>, work: () => Promise<T>): Promise<PromiseSettledResult<T>> {
  let running: Promise<PromiseSettledResult<T>[]>;
  await db.transaction(async (tx) => {
    await tx.select().from(schema.users).where(eq(schema.users.id, userId)).for('update');
    running = Promise.allSettled([work()]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await tx.update(schema.users).set(change).where(eq(schema.users.id, userId));
  });
  return (await running!)[0]!;
}

describe.runIf(dbReady)('switching on two-factor', () => {
  afterEach(() => cleanupAll());
  afterAll(() => closeDb());

  it('of two that confirm at once, one gets recovery codes, and they are good', async () => {
    const me = await createUser();
    const { secret } = await begin(me);
    const code = codeOf(secret);
    const given: string[][] = [];
    const refused: string[] = [];
    const confirm = () =>
      confirmEnrollment({ userId: me, code }).then(
        ({ recoveryCodes }) => given.push(recoveryCodes),
        (why: Error) => refused.push(why.message),
      );
    await meanwhile(me, { bio: 'busy' }, () => Promise.all([confirm(), confirm()]));
    expect([given.length, refused]).toEqual([1, [ENABLED]]);
    expect(await remainingRecoveryCodes(me)).toBe(10);
    expect(await consumeRecoveryCode(me, given[0]![0]!)).toBe(true);
  });

  it('beginning anew leaves a factor alone that is switched on in this moment', async () => {
    const me = await createUser();
    await begin(me);
    const { secret } = await stored(me);
    const begun = await meanwhile(me, { totpEnabled: true }, () => begin(me));
    expect(begun).toMatchObject({ status: 'rejected', reason: { message: ENABLED } });
    expect(await stored(me)).toEqual({ secret, enabled: true });
  });

  it.each([
    ['replaced', 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', 'Invalid code'],
    ['taken away', null, 'No enrollment in progress; call begin first'],
  ])('a secret that is %s in this moment is not switched on', async (_, totpSecret, message) => {
    const me = await createUser();
    const { secret } = await begin(me);
    const confirmed = await meanwhile(me, { totpSecret }, () => confirmEnrollment({ userId: me, code: codeOf(secret) }));
    expect(confirmed).toMatchObject({ status: 'rejected', reason: { message } });
    expect((await stored(me)).enabled).toBe(false);
    expect(await remainingRecoveryCodes(me)).toBe(0);
  });
});
