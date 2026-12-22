import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { usersRouter } from '../src/routes/users';
import { errorHandler } from '../src/middleware';

// The native-token device list and delete need a signed-in caller. Requests
// without a token stop at requireAuth, before any database access, so this
// runs without one (the DB behavior is in push-registrations-revoke).
describe('native device-token routes (DB-free)', () => {
  const app = new Hono();
  app.route('/users', usersRouter);
  app.onError(errorHandler);

  it('GET /users/@me/device-tokens exists and needs auth', async () => {
    const res = await app.request('/users/@me/device-tokens');
    expect(res.status).toBe(401);
  });

  it('DELETE /users/@me/device-tokens/:id needs auth', async () => {
    const res = await app.request('/users/@me/device-tokens/123456789012345678', {
      method: 'DELETE',
    });
    expect(res.status).toBe(401);
  });

  it('rejects a bad access token on the list', async () => {
    const res = await app.request('/users/@me/device-tokens', {
      headers: { authorization: 'Bearer not-a-jwt' },
    });
    expect(res.status).toBe(401);
  });
});
