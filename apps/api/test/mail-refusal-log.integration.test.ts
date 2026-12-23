/**
 * A mail server that refuses a recipient quotes the address in its answer, and
 * that answer is the error's message. Every route that sends mail logs what
 * kind of failure it was, and never whom it was for.
 */
import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';

import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { env } from '../src/env';
import { authRouter } from '../src/routes/auth';
import { usersRouter } from '../src/routes/users';
import { adminRouter } from '../src/routes/admin';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { hashPassword } from '../src/auth/passwords';
import { __setRateLimitRedis } from '../src/lib/rateLimit';
import { createUser, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';
import { startMailServer, type TestMailServer } from './helpers/mailServer';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping mail-refusal-log tests — no database reachable');
}

const app = new Hono();
app.onError(errorHandler);
app.route('/auth', authRouter);
app.route('/users', usersRouter);
app.route('/api/v1/admin', adminRouter);

const PASSWORD = 'correct-horse-battery-staple';

describe.runIf(dbReady)('mail the recipient’s server refuses', () => {
  const { SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_FROM } = env;
  const lines: string[] = [];
  let server: TestMailServer;

  beforeAll(async () => {
    server = await startMailServer({
      answer: (line) => {
        const [, to] = /^RCPT TO:<(.*)>$/.exec(line) ?? [];
        return to && `550 5.1.1 <${to}>: Recipient address rejected: User unknown`;
      },
    });
    Object.assign(env, {
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: server.port,
      SMTP_SECURE: false,
      SMTP_FROM: 'no-reply@example.com',
    });
    __setRateLimitRedis(null);
    for (const level of ['log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map((a) => (typeof a === 'string' ? a : `${String(a)} ${JSON.stringify(a)}`)).join(' '));
      });
    }
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    Object.assign(env, { SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_FROM });
    await server.close();
    __setRateLimitRedis(undefined);
    await cleanupAll();
    await closeDb();
  });

  async function account(name: string) {
    const id = await createUser();
    const email = `${name}-${id}@example.com`;
    await db
      .update(schema.users)
      .set({ email, emailVerified: false, passwordHash: await hashPassword(PASSWORD) })
      .where(eq(schema.users.id, id));
    const { session } = await createSession({ userId: id, userAgent: 'test', ipAddress: null });
    return { id, email, token: await signAccessToken({ userId: id, sessionId: session.id }) };
  }
  const call = (method: string, path: string, token: string | null, body: unknown = {}) =>
    app.request(path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });

  it('leaves no address in the log, whichever route sent it', async () => {
    const me = await account('me');
    const staff = await account('staff');
    await db.update(schema.users).set({ isAdmin: true }).where(eq(schema.users.id, staff.id));
    const next = `next-${me.id}@example.com`;
    const sends: Record<string, () => Response | Promise<Response>> = {
      'verification again': () => call('POST', '/auth/resend-verification', me.token),
      'forgot password': () => call('POST', '/auth/forgot-password', null, { email: me.email }),
      'change of address': () =>
        call('POST', '/users/@me/email/change-request', me.token, { newEmail: next, currentPassword: PASSWORD }),
      'corrected address': () =>
        call('POST', '/auth/change-unverified-email', me.token, { email: me.email, currentPassword: PASSWORD }),
      'staff password reset': () => call('POST', `/api/v1/admin/users/${me.id}/password-reset`, staff.token),
    };
    for (const [route, send] of Object.entries(sends)) {
      lines.length = 0;
      const res = await send();
      // Some answer first and send afterwards.
      const refused = '"code":"EENVELOPE","responseCode":550';
      await vi.waitFor(() => expect(lines.join('\n'), `${route}: ${res.status}`).toContain(refused));
      for (const address of [me.email, next]) {
        expect(lines.filter((l) => l.includes(address)), route).toEqual([]);
        expect(await res.clone().text(), route).not.toContain(address);
      }
    }
  });
});
