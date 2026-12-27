import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { __resetKeysForTests, __setKeysForTests, decodeFieldKey, isEncrypted } from '../src/lib/fieldCrypto';
import {
  consumeRecoveryCode,
  encryptOldRecoveryCodes,
  generateRecoveryCodes,
  persistRecoveryCodes,
  remainingRecoveryCodes,
} from '../src/services/twoFactor';
import { cleanupAll, createUser } from './seed';
import { closeDb, holdAlone, probeDb } from './db-available';

const dbReady = await probeDb();
const KEY = decodeFieldKey('dd'.repeat(32));
const LOST = decodeFieldKey('ee'.repeat(32));

const stored = async (userId: bigint) =>
  (
    await db
      .select({ codeHash: schema.userRecoveryCodes.codeHash })
      .from(schema.userRecoveryCodes)
      .where(eq(schema.userRecoveryCodes.userId, userId))
  ).map((row) => row.codeHash);

describe.runIf(dbReady)('recovery codes', () => {
  let release: () => Promise<void>;
  beforeAll(async () => {
    release = await holdAlone('field-keys');
  });
  afterEach(() => __resetKeysForTests());
  afterAll(async () => {
    await cleanupAll();
    await release();
    await closeDb();
  });

  it('have 80 bits, are stored encrypted, and work once, however they are typed', async () => {
    __setKeysForTests(KEY);
    const codes = generateRecoveryCodes();
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/);
    const me = await createUser();
    await persistRecoveryCodes(me, codes);
    expect((await stored(me)).every(isEncrypted)).toBe(true);

    expect(await consumeRecoveryCode(me, 'AAAA-AAAA-AAAA-AAAA')).toBe(false);
    expect(await consumeRecoveryCode(await createUser(), codes[0]!)).toBe(false);
    expect(await consumeRecoveryCode(me, ` ${codes[0]!.toLowerCase().replaceAll('-', ' ')} `)).toBe(true);
    expect(await consumeRecoveryCode(me, codes[0]!)).toBe(false);
    expect(await consumeRecoveryCode(me, codes[1]!.replaceAll('-', ''))).toBe(true);
    expect(await remainingRecoveryCodes(me)).toBe(8);
  });

  it('are used up by one of two people who come at the same moment', async () => {
    const me = await createUser();
    const [code] = generateRecoveryCodes();
    await persistRecoveryCodes(me, [code!]);
    const both = await Promise.all([consumeRecoveryCode(me, code!), consumeRecoveryCode(me, code!)]);
    expect(both.sort()).toEqual([false, true]);
  });

  it('from before they were encrypted still work, before and after they are', async () => {
    const me = await createUser();
    const old = ['H7FQ4-K9PXR', 'ABCDE-FGH23', 'ZZZZZ-22222'];
    await db.insert(schema.userRecoveryCodes).values(
      old.map((code) => ({
        userId: me,
        codeHash: createHash('sha256').update(code.replace('-', '')).digest('hex'),
      })),
    );
    __setKeysForTests(null);
    expect(await encryptOldRecoveryCodes()).toBe(0);
    __setKeysForTests(KEY);
    expect(await consumeRecoveryCode(me, old[0]!)).toBe(true);
    expect(await encryptOldRecoveryCodes()).toBeGreaterThanOrEqual(3);
    expect((await stored(me)).every(isEncrypted)).toBe(true);
    expect(await encryptOldRecoveryCodes()).toBe(0);
    expect(await consumeRecoveryCode(me, old[0]!)).toBe(false);
    expect(await consumeRecoveryCode(me, old[1]!)).toBe(true);
  });

  it('that nobody can read any more keep none of the others from working', async () => {
    const me = await createUser();
    const [lost, code] = generateRecoveryCodes();
    __setKeysForTests(LOST);
    await persistRecoveryCodes(me, [lost!]);
    const [unreadable] = await stored(me);
    __setKeysForTests(KEY);
    await persistRecoveryCodes(me, [code!]);
    await db.insert(schema.userRecoveryCodes).values({ userId: me, codeHash: unreadable! });
    expect(await consumeRecoveryCode(me, lost!)).toBe(false);
    expect(await consumeRecoveryCode(me, code!)).toBe(true);
  });
});
