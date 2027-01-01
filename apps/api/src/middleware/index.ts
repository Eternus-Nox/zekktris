/**
 * HTTP middleware
 * ---------------
 * - requestId: assigns or honors X-Request-Id; sets it on context and response.
 * - accessLog: one log line per request with status, latency, method, path.
 * - underWay: remembers the requests being answered, for allAnswered().
 * - errorHandler: turns thrown AppErrors into JSON responses; everything else
 *   becomes a 500 with the message hidden in production.
 *
 * These are wired into the Hono app in server.ts.
 */

import type { Context, MiddlewareHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { ZodError } from 'zod';
import { AppError, errors as e } from '../errors';
import { refusalFor } from '../db';
import { randomId } from '../lib/ids';
import { log } from '../log';
import { isProd } from '../env';

// ── Hono context variables ─────────────────────────────────────────────────
// Anything set on `c.set(...)` should be declared here so it's typed everywhere.
declare module 'hono' {
  interface ContextVariableMap {
    requestId: string;
    /** Set by the auth middleware when the caller is authenticated. */
    userId?: bigint;
    sessionId?: bigint;
    /** Set by the auth middleware when the caller presented an intent token
     *  (`Authorization: Intent …`): the request may only do what Siri, the
     *  widgets and the watch do. See requireAuth. */
    authScope?: 'intents';
    /** Set by the auth middleware when the caller is a bot (`Authorization:
     *  Bot …`). Bots are treated like any user for permissions and limits;
     *  this only marks behaviour kept as it was for them (a message send's
     *  nonce is an echo token for a bot, never an idempotency key). */
    authKind?: 'bot';
    /** Set by requireNodeUser (node mode) when a backbone token is verified. */
    nodeUser?: { userId: bigint; guildId: bigint; roleIds: bigint[] };
    /** Set by requireStaff: true = full admin, false = moderator. */
    staffIsAdmin?: boolean;
  }
}

// ── requestId ──────────────────────────────────────────────────────────────

export const requestId: MiddlewareHandler = async (c, next) => {
  const incoming = c.req.header('x-request-id');
  const id = incoming && /^[a-zA-Z0-9_-]{1,64}$/.test(incoming) ? incoming : randomId(16);
  c.set('requestId', id);
  c.header('x-request-id', id);
  await next();
};

// ── accessLog ──────────────────────────────────────────────────────────────

/**
 * Strip credentials that live in the URL path before it is logged. The public
 * webhook execute route (/api/webhooks/:webhookId/:token, Discord-compatible
 * shape) carries its secret as a path segment, so logging the raw path would
 * write a usable credential on every webhook call. The id is kept so a log
 * line still identifies the webhook. An upload's random key (/cdn/<id>/<key>/
 * <name>) is all that guards a private photo, so it goes too, as do the
 * address of a phone and the code of an invite, which lets anyone in. What
 * somebody typed doesn't belong into a log either: the name of a file, a word
 * that nobody may write. Where no id stands in front, all of it goes. With a
 * slash too many it leads nowhere and is still what somebody has, and so is a
 * webhook's secret in an address that a library made in its own way.
 */
export function redactPathForLog(path: string): string {
  return path
    .replace(/^(\/+(?:api\/+webhooks|cdn)\/+)(\d+\/+)?[^]+/i, '$1$2[redacted]')
    .replace(/(\/webhooks\/+[^/]+\/+)[^/]{20,}/i, '$1[redacted]')
    .replace(/^(\/+api\/+v1\/+(?:users\/+@me\/+device-tokens|invites|admin\/+security\/+words)\/+)[^/]+/i, '$1[redacted]');
}

export const accessLog: MiddlewareHandler = async (c, next) => {
  const start = performance.now();
  await next();
  const ms = Math.round(performance.now() - start);
  const status = c.res.status;
  const fields = {
    requestId: c.get('requestId'),
    method: c.req.method,
    path: redactPathForLog(c.req.path),
    status,
    durationMs: ms,
    userId: c.get('userId')?.toString(),
  };
  // Pick level from status: 5xx → error, 4xx → warn, else → info.
  if (status >= 500) log.error('http', fields);
  else if (status >= 400) log.warn('http', fields);
  else log.info('http', fields);
};

// ── underWay ───────────────────────────────────────────────────────────────

const answering = new Set<Promise<void>>();

export const underWay: MiddlewareHandler = async (_c, next) => {
  const work = next().finally(() => answering.delete(work));
  answering.add(work);
  await work;
};

/** Waits for the requests under way. One goes on when its connection ends, and
 *  may still have to tell what it changed: closing the server waits for the
 *  connections only. */
export async function allAnswered(): Promise<void> {
  await Promise.allSettled(answering);
}

// ── errorHandler ───────────────────────────────────────────────────────────
//
// Hono's app.onError takes a (err, c) handler. We export the function and the
// server wires it via `app.onError(errorHandler)`.

export function errorHandler(err: Error, c: Context): Response {
  // Validation errors (lib/validate.ts) — surface field details. The apps show
  // the message as it is, so it says what is wrong with the first of them.
  if (err instanceof ZodError) {
    const issues = err.issues.map((i) => ({ path: i.path, message: i.message, code: i.code }));
    const appErr = e.validation(issues[0]?.message ?? 'Request validation failed', { issues });
    return c.json(appErr.toResponseBody(), appErr.status as 400);
  }

  // What Hono refuses by itself: a body that isn't the JSON it says it is.
  if (err instanceof HTTPException && err.status < 500) {
    return c.json(e.badRequest(err.message).toResponseBody(), err.status);
  }

  if (err instanceof AppError) {
    if (err.status >= 500) {
      log.error('app error', { requestId: c.get('requestId'), code: err.code, err });
    } else {
      log.debug('app error', { requestId: c.get('requestId'), code: err.code, msg: err.message });
    }
    // The wait goes out as the standard header too: whatever posts through a
    // webhook reads that, not our error body.
    const wait = err.code === 'RATE_LIMITED' ? err.details?.retryAfterSeconds : undefined;
    if (typeof wait === 'number') c.header('Retry-After', String(Math.max(1, Math.ceil(wait))));
    return c.json(err.toResponseBody(), err.status as 400);
  }

  const refusal = refusalFor(err);
  if (refusal) return c.json(refusal.toResponseBody(), refusal.status as 400);

  // Anything else is a bug. Log full detail; expose generic message in prod.
  log.error('unhandled error', { requestId: c.get('requestId'), err });
  const safe = isProd
    ? new AppError('INTERNAL', 'Internal server error')
    : new AppError('INTERNAL', err.message);
  return c.json(safe.toResponseBody(), safe.status as 500);
}
