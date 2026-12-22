/**
 * Cache-Control: no-store by default
 * ----------------------------------
 * API responses carry private data: message history, /users/@me with the
 * account email, session lists with IPs, webhook lists with their execute
 * tokens. Without a Cache-Control header, browsers, the Electron app and
 * iOS's URLCache are free to write GET responses to their disk caches, where
 * they outlive sign-out. no-store keeps them off disk.
 *
 * Set after the route runs and only when the route set no Cache-Control of
 * its own, so responses that are meant to be cached (media-proxy images) keep
 * theirs.
 */

import type { MiddlewareHandler } from 'hono';

export const noStoreByDefault: MiddlewareHandler = async (c, next) => {
  await next();
  if (!c.res.headers.has('cache-control')) c.res.headers.set('cache-control', 'no-store');
};
