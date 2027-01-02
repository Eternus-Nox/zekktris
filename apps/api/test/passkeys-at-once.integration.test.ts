/**
 * Passkeys, and what happens at the same moment: two sign-ins with the same one,
 * or its owner takes it away while somebody signs in with it.
 */
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';

vi.hoisted(() => {
  process.env.PUBLIC_URL = 'https://chat.example';
  // The questions are kept in memory.
  process.env.REDIS_URL = '';
});

import { db, schema } from '../src/db';
import { createApp } from '../src/server';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { createBot } from '../src/services/bots';
import { nextSnowflake } from '../src/snowflake';
import { cleanupAll, createUser } from './seed';
import { closeDb, probeDb } from './db-available';
import { meanwhile, untilWaiting } from './helpers/meanwhile';
import { b64, Device } from './helpers/passkeyDevice';

const dbReady = await probeDb();
const app = createApp();
const passkeys = schema.webauthnCredentials;

const post = (path: string, body: object, token = '') =>
  app.request(`/api/v1/auth/passkey${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: token }, body: JSON.stringify(body) });

async function signIn(device: Device, counter: number) {
  const { challengeId, options } = (await (await post('/login/options', {})).json()) as { challengeId: string; options: { challenge: string } };
  return (await post('/login/verify', { challengeId, response: device.get({ challenge: options.challenge, counter }) })).status;
}

/** Somebody with a passkey that was used so many times. */
async function somebody(counter: number): Promise<Device> {
  const device = Object.assign(new Device(-8), { user: await createUser() });
  await db.insert(passkeys).values({ id: nextSnowflake(), userId: device.user, credentialId: b64(device.id), publicKey: b64(device.key), counter });
  return device;
}

describe.runIf(dbReady)('passkeys', () => {
  afterEach(() => cleanupAll());
  afterAll(() => closeDb());

  // Two that count the same are two copies of one passkey.
  it.each([
    ['that counts, one', 3, [4, 4], [200, 401], 4],
    ['that counts, the higher one or both', 3, [4, 9], undefined, 9],
    ['that counts nothing, both', 0, [0, 0], [200, 200], 0],
  ])('of two sign-ins with one %s get in', async (_, before, counters, answers, after) => {
    const device = await somebody(before);
    const mine = eq(passkeys.userId, device.user);
    const told = await meanwhile(
      (tx) => tx.select().from(passkeys).where(mine).for('update'),
      () => Promise.all(counters.map((counter) => signIn(device, counter))),
      // Until both have read it: who comes later is refused before, and in another way.
      (tx) => untilWaiting(tx, counters.length),
    );
    if (answers) expect(told.sort()).toEqual(answers);
    expect((await db.select().from(passkeys).where(mine))[0]!.counter).toBe(after);
  });

  it('whoever has taken one away in this moment lets nobody in with it', async () => {
    const device = await somebody(0);
    const mine = eq(passkeys.userId, device.user);
    expect(await meanwhile((tx) => tx.delete(passkeys).where(mine), () => signIn(device, 0))).toBe(401);
    expect(await db.select().from(schema.sessions).where(eq(schema.sessions.userId, device.user))).toEqual([]);
  });

  it('they come in the same order each time', async () => {
    const me = await createUser();
    const { session } = await createSession({ userId: me, userAgent: null, ipAddress: null });
    const token = `Bearer ${await signAccessToken({ userId: me, sessionId: session.id })}`;
    const [one, two, three] = [nextSnowflake(), nextSnowflake(), nextSnowflake()];
    for (const id of [two, one, three]) await db.insert(passkeys).values({ id, userId: me, credentialId: `of${id}`, publicKey: 'k', createdAt: new Date(0) });
    const list = (await (await app.request('/api/v1/auth/passkey', { headers: { authorization: token } })).json()) as { passkeys: Array<{ id: string }> };
    expect(list.passkeys.map(({ id }) => BigInt(id))).toEqual([three, two, one]);
    const { options } = (await (await post('/register/options', {}, token)).json()) as { options: { excludeCredentials: Array<{ id: string }> } };
    expect(options.excludeCredentials.map(({ id }) => id)).toEqual([one, two, three].map((id) => `of${id}`));
  });

  it('they are for people', async () => {
    const owner = await createUser();
    const { token } = await createBot({ ownerId: owner, username: `bot_${owner}`, displayName: 'Bot' });
    for (const [method, path] of [['GET', ''], ['POST', '/register/options'], ['POST', '/register/verify'], ['DELETE', '/1']] as const) {
      const { status } = await app.request(`/api/v1/auth/passkey${path}`, { method, headers: { authorization: `Bot ${token}` } });
      expect([path, status]).toEqual([path, 403]);
    }
  });
});
