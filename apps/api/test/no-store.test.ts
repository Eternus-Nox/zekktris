/**
 * API responses default to Cache-Control: no-store.
 *
 * They carry private data: message history, /users/@me with the account
 * email, session lists with IPs, webhook lists with their execute tokens.
 * Without a Cache-Control header, browsers, the Electron app and iOS's
 * URLCache may write GET responses to their disk caches, where they outlive
 * sign-out. A route that sets its own header (media-proxy's cacheable images)
 * keeps it.
 */
import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { createApp } from '../src/server';
import { errorHandler } from '../src/middleware';
import { noStoreByDefault } from '../src/middleware/noStore';
import { errors } from '../src/errors';

describe('noStoreByDefault', () => {
  const app = new Hono();
  app.use('*', noStoreByDefault);
  app.get('/me', (c) => c.json({ email: 'someone@example.com' }));
  app.get('/image', (c) => c.body('png', 200, { 'cache-control': 'public, max-age=604800' }));
  app.get('/denied', () => {
    throw errors.forbidden();
  });
  app.onError(errorHandler);

  it('marks a response no-store when the route set no Cache-Control', async () => {
    const res = await app.request('/me');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('keeps a Cache-Control the route set', async () => {
    const res = await app.request('/image');
    expect(res.headers.get('cache-control')).toBe('public, max-age=604800');
  });

  it('covers error responses too', async () => {
    const res = await app.request('/denied');
    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});

describe('createApp() Cache-Control', () => {
  it('API responses default to no-store; other paths are left alone', async () => {
    const app = createApp();
    const missing = await app.request('/api/v1/no-such-route');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control')).toBe('no-store');

    const health = await app.request('/health');
    expect(health.status).toBe(200);
    expect(health.headers.get('cache-control')).toBeNull();
  });
});
