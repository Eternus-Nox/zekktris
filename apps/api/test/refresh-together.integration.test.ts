/**
 * Tabs of one browser share one refresh cookie, which works once. Whatever
 * they do at the same instant (the server restarts, a laptop wakes up), nobody
 * is signed out: the slower ones get what the first one got, or are asked to
 * try again.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { createApp } from '../src/server';
import { REFRESH_COOKIE_NAME } from '../src/auth/cookies';
import * as replay from '../src/auth/refresh-replay';
import * as requests from '../src/lib/request';
import * as sessions from '../src/auth/sessions';
import { cleanupAll, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();
const app = createApp();

/** One tab's request, and what becomes of the browser's cookie. */
async function refresh(token: string, userAgent = 'a browser', address = '192.0.2.1') {
  const res = await app.request('/api/v1/auth/refresh', {
    method: 'POST',
    headers: { cookie: `${REFRESH_COOKIE_NAME}=${token}`, 'user-agent': userAgent, 'x-address': address },
  });
  const set = new RegExp(`${REFRESH_COOKIE_NAME}=([^;]*)`).exec(res.headers.get('set-cookie') ?? '')?.[1];
  return { status: res.status, cookie: set, json: (await res.json()) as { accessToken?: string } };
}

describe.runIf(dbReady)('tabs that renew at the same instant', () => {
  beforeEach(() => void vi.spyOn(requests, 'getClientIp').mockImplementation((c) => c.req.header('x-address') ?? null));
  afterEach(() => void vi.restoreAllMocks());
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  const signIn = async () => {
    const userId = await createUser();
    return sessions.createSession({ userId, userAgent: 'a browser', ipAddress: null });
  };
  const alive = async (id: bigint) => (await sessions.getSession(id))!.revokedAt === null;

  it.each([2, 3, 4])('%i of them: all stay signed in, with one and the same cookie', async (tabs) => {
    const alarm = vi.spyOn(replay, 'noteRecoveredRotation');
    for (let round = 0; round < 10; round++) {
      const { session, refreshToken } = await signIn();
      const answers = await Promise.all(Array.from({ length: tabs }, () => refresh(refreshToken)));
      expect(answers.map((a) => a.status)).toEqual(answers.map(() => 200));
      const cookies = new Set(answers.map((a) => a.cookie));
      expect(cookies.size).toBe(1);
      const [next] = cookies;
      expect(next).toHaveLength(43);
      expect(answers.every((a) => a.json.accessToken)).toBe(true);
      // And that cookie works.
      expect((await refresh(next!)).status).toBe(200);
      expect(await alive(session.id)).toBe(true);
    }
    // Nor does it look like somebody who rides along on a stolen cookie.
    expect(alarm).not.toHaveBeenCalled();
  });

  it('a crowd of them: the rest are told to ask again, and keep the cookie', async () => {
    const { session, refreshToken } = await signIn();
    const answers = await Promise.all(Array.from({ length: 12 }, () => refresh(refreshToken)));
    const by = (status: number) => answers.filter((a) => a.status === status);
    expect(by(200).length).toBe(1 + replay.MAX_REPLAY_RECOVERIES);
    expect(by(409).length).toBe(12 - by(200).length);
    expect(by(409).map((a) => a.cookie)).toEqual(by(409).map(() => undefined));
    expect(await alive(session.id)).toBe(true);
    expect((await refresh(by(200)[0]!.cookie!)).status).toBe(200);
  });

  it('another browser at the same instant gets no token, and ends nothing', async () => {
    const { session, refreshToken } = await signIn();
    const rotate = sessions.rotateSession;
    // The right one is always faster here.
    vi.spyOn(sessions, 'rotateSession').mockImplementation(async (id, hash, info) => {
      if (info?.userAgent === 'another') await new Promise((go) => setTimeout(go, 100));
      return rotate(id, hash, info);
    });
    const [mine, other] = await Promise.all([refresh(refreshToken), refresh(refreshToken, 'another')]);
    expect(mine.status).toBe(200);
    expect(other.status).toBe(409);
    expect(other.cookie).toBeUndefined();
    expect(await alive(session.id)).toBe(true);
  });

  it('who comes seconds later is noted: a copy of the cookie would look like that', async () => {
    const alarm = vi.spyOn(replay, 'noteRecoveredRotation');
    const { session, refreshToken } = await signIn();
    const { cookie } = await refresh(refreshToken);
    await db.update(schema.sessions).set({ lastUsedAt: new Date(Date.now() - 3_000) }).where(eq(schema.sessions.id, session.id));
    expect(await refresh(refreshToken)).toMatchObject({ status: 200, cookie });
    expect(alarm).toHaveBeenCalledTimes(1);
  });

  it('so is who comes at once, but from elsewhere', async () => {
    const alarm = vi.spyOn(replay, 'noteRecoveredRotation');
    const { refreshToken } = await signIn();
    const { cookie } = await refresh(refreshToken);
    expect(await refresh(refreshToken, 'a browser', '198.51.100.7')).toMatchObject({ status: 200, cookie });
    expect(alarm).toHaveBeenCalledTimes(1);
    expect((await refresh(refreshToken)).status).toBe(200);
    expect(alarm).toHaveBeenCalledTimes(1);
  });

  it('a session that ends at that instant is over', async () => {
    const { session, refreshToken } = await signIn();
    const rotate = sessions.rotateSession;
    vi.spyOn(sessions, 'rotateSession').mockImplementationOnce(async (...args) => {
      await sessions.revokeSession(session.id);
      return rotate(...args);
    });
    const answer = await refresh(refreshToken);
    expect(answer.status).toBe(401);
    expect(answer.cookie).toBe('');
  });

  it('an account that is banned at that instant gets nothing from the faster one', async () => {
    const { session, refreshToken } = await signIn();
    const rotate = sessions.rotateSession;
    vi.spyOn(sessions, 'rotateSession').mockImplementationOnce(async (id, hash, info) => {
      await rotate(id, hash, info); // the other tab
      await db.update(schema.users).set({ bannedAt: new Date() }).where(eq(schema.users.id, session.userId));
      return rotate(id, hash, info);
    });
    const answer = await refresh(refreshToken);
    expect(answer.status).toBe(401);
    expect(answer.json.accessToken).toBeUndefined();
  });
});
