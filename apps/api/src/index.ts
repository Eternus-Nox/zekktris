/**
 * Entry point
 * -----------
 * Wire env → app → http server. Handle SIGTERM / SIGINT so containers shut
 * down cleanly (drain in-flight requests, close db pool, then exit).
 *
 * Startup sequence:
 *   1. env validation (happens at import time)
 *   2. runStartupChecks() — every subsystem reports green or aborts
 *   3. createApp() + serve() — only after all checks pass
 */

import { serve, type ServerType } from '@hono/node-server';
import { behindZkServer, env } from './env';
import { log } from './log';
import { createApp } from './server';
import { allAnswered } from './middleware';
import { closeDb } from './db';
import { runStartupChecks } from './startup-checks';
import { runBootstrapAdmin } from './bootstrap-admin';
import { attachGateway, detachGateway } from './gateway/server';
import { setEventBus, closeEventBus } from './gateway/bus';
import { startCdnRekey } from './services/cdnRekey';
import { startJobs } from './jobs';
import { startGatewayJobs } from './services/gatewayJobs';
import { initClusterIdentity, startLeaderElection, releaseCluster } from './cluster';
import { OWN_PORT, startZkServer, stopZkServer } from './zkServer';

/** node:http requestTimeout: how long one request may take to arrive in
 *  full, body included. See the serve() call below. */
const UPLOAD_REQUEST_TIMEOUT_MS = 15 * 60_000;

async function main(): Promise<void> {
  // FIRST: settle this process's snowflake worker id. Must precede
  // runStartupChecks(), which generates a batch of ids to verify monotonicity
  // and would otherwise latch the generator at the default worker 0.
  await initClusterIdentity();
  // Campaign for the right to run the global sweeps started further down.
  startLeaderElection();

  await runStartupChecks();

  // First-install bootstrap. If BOOTSTRAP_ADMIN_EMAIL is set and no
  // admin exists yet, promote the matching (verified) user. Idempotent once
  // any admin exists. Failures here are logged and swallowed —
  // server should still come up so the operator can fix things via
  // SQL or another path if needed.
  await runBootstrapAdmin().catch((err: unknown) => {
    log.error('bootstrap admin task failed', { err });
  });

  await import('./services/twoFactor')
    .then((m) => m.encryptOldRecoveryCodes())
    .then((n) => {
      if (n > 0) log.info('encrypted the stored recovery codes', { codes: n });
    })
    .catch((err: unknown) => {
      log.error('encrypting the stored recovery codes failed', { err });
    });

  // First-install seed of the instance word filter. wordFilterEnabled
  // defaults on, but the list itself was only ever populated by an admin
  // pressing a button in the Security tab — so until then the identity
  // profanity bar (usernames, display names, nicknames, clan tags) and the
  // AutoMod word tier matched nothing at all. No-ops unless the table is
  // completely empty. Same error isolation as the admin bootstrap above: a
  // seeding failure is logged, never fatal.
  await import('./services/security')
    .then((m) => m.seedPresetWordsIfEmpty())
    .then((n) => {
      if (n > 0) log.info('seeded default banned-words list', { words: n });
    })
    .catch((err: unknown) => {
      log.error('banned-words seed failed', { err });
    });

  // Gateway event bus. Default is in-process (correct for a single instance).
  // When REDIS_URL is set, swap in the Redis-backed bus so gateway events fan
  // out across API replicas and to the external gateway. MUST run before
  // attachGateway() — the connection registry subscribes to whichever bus is
  // active at that moment — and before the first request: what a request
  // published to the in-process bus would reach nobody. The Redis module is
  // only imported when actually enabled.
  const external = env.GATEWAY === 'external';
  if (env.REDIS_URL) {
    const { createRedisEventBus } = await import('./gateway/redis-bus');
    const bus = createRedisEventBus(
      env.REDIS_URL,
      (err) =>
        log.error('gateway redis bus error', {
          err: (err as Error)?.message ?? String(err),
        }),
      { publishOnly: external },
    );
    setEventBus(bus);
    log.info('gateway event bus: redis (multi-instance fan-out enabled)');
    // Redis may be a moment behind after a reboot. Without it the api works,
    // and nobody hears of anything live.
    if (external && !(await bus.whenReady())) {
      log.warn('gateway event bus: redis is not reachable yet, starting without live events');
    }
  } else {
    log.info('gateway event bus: in-memory (single instance)');
  }
  if (external) {
    // attachGateway() creates this otherwise. Made by the first change of
    // status instead, it would find Redis not connected yet, and nobody there.
    const { presence } = await import('./gateway/presence');
    await presence().whenReady();
  }

  const app = createApp();

  const listen = (address: { hostname: string; port: number }, fetch = app.fetch): ServerType => serve({
    fetch,
    ...address,
    // node:http answers 408 and destroys the socket for any request whose
    // body is still arriving 300 s after it started (Node 18+'s default
    // requestTimeout). That capped one upload at about 5 minutes whatever
    // MAX_UPLOAD_SIZE_MB allows — a 100 MB video below ~2.8 Mbps up never
    // landed — and the client usually saw a broken pipe, not a timeout.
    // The apps give a multipart upload 15 minutes (Android
    // UPLOAD_REQUEST_TIMEOUT_MS, iOS timeoutIntervalForResource), so the
    // server allows the same. Dribbled headers are still cut at
    // headersTimeout (60 s).
    serverOptions: { requestTimeout: UPLOAD_REQUEST_TIMEOUT_MS },
  });
  const open = { hostname: env.HOST, port: env.PORT };
  // With zk-server in front only that gets here. It says whose request it is
  // (lib/request.ts).
  const servers = [
    behindZkServer
      ? listen({ hostname: '127.0.0.1', port: OWN_PORT }, (request, own) => app.fetch(request, { ...(own as object), fromZkServer: true }))
      : listen(open),
  ];

  // Attach the WebSocket gateway to the same HTTP listener. The gateway
  // handles its own /gateway path via `upgrade` events; Hono never sees
  // those requests. With an external gateway (rust/) nothing is attached: this
  // process holds no connections, and leaves the beat, the sweep and the boot
  // reset of everyone's status to it.
  if (external) log.info('gateway: external, this process holds no connections');
  else attachGateway(servers[0] as unknown as import('node:http').Server);
  const stopGatewayJobs = startGatewayJobs();
  // The migrations have run by now, and this process can answer.
  if (behindZkServer) startZkServer(() => servers.push(listen(open)));
  else if (env.RUST_AREAS) log.warn('RUST_AREAS is left out: it needs the Rust gateway, and a WORKER_ID below 512 (docs/GATEWAY.md)');

  log.info('server listening', {
    host: env.HOST,
    port: env.PORT,
    publicUrl: env.PUBLIC_URL,
    workerId: env.WORKER_ID,
    env: env.NODE_ENV,
  });

  // Greppable build marker — `docker compose logs api | grep "zekktris build"`
  // confirms which version a running container is on. Bump on changes so
  // operators can verify a redeploy actually took.
  log.info('zekktris build', { build: 'v2.145' });

  const stopJobs = startJobs();

  // So that Admin > Storage has its numbers before anyone asks. In every
  // process: each keeps its own.
  setTimeout(() => {
    if (shuttingDown) return;
    void import('./services/storageWeights').then(({ startMeasuring }) => startMeasuring());
  }, 90_000).unref();

  // ── Re-key of older message attachments ────────────────────────────────
  //
  // Moves message attachments saved before storage keys existed under a
  // random key, so none is left at a guessable /cdn/<id>/<name> URL (see
  // services/cdnRekey.ts). Starts 30s after boot in the background and never
  // holds up startup or health checks. One replica works at a time under a
  // Postgres lock of its own rather than the Redis leader lease, so a Redis
  // outage doesn't hold back a security fix.
  const cdnRekey = startCdnRekey();

  // ── Graceful shutdown ──────────────────────────────────────────────────

  let shuttingDown = false;
  async function shutdown(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`received ${signal}, shutting down`);

    // Hard drain deadline. server.close() waits for every in-flight
    // request and idle keep-alive socket; a single stuck request would
    // otherwise hang the close callback until Docker's stop_timeout
    // SIGKILLs us — skipping closeDb() and the clean-exit path entirely.
    const forceExit = setTimeout(() => {
      log.error('shutdown drain deadline exceeded — forcing exit');
      process.exit(1);
    }, 10_000);
    forceExit.unref();

    // No job begins any more.
    stopJobs();
    // Stops the re-key between two attachments; awaited before the database
    // closes, below, so the one in hand finishes.
    const cdnRekeyStopped = cdnRekey.stop();

    // What came in through zk-server is still answered below.
    await stopZkServer();

    // Close all gateway connections first; they're the long-lived ones.
    detachGateway();

    // Withdraw this replica's presence entries from Redis, so its users stop
    // counting now rather than after the staleness window (multi-replica) —
    // bar pre-update clients that are only reconnecting (presence.ts).
    try {
      const { shutdownPresence } = await import('./gateway/presence');
      await shutdownPresence();
    } catch (err) {
      log.error('presence shutdown failed', { err });
    }

    await stopGatewayJobs();

    // Hand back the sweep leadership and this process's worker-id slot now,
    // rather than leaving them to expire. On a rolling restart that lets the
    // replacement replica pick both up immediately instead of leaving the
    // sweeps unowned for up to a lease.
    try {
      await releaseCluster();
    } catch (err) {
      log.error('cluster release failed during shutdown', { err });
    }

    // Stop accepting new connections; finish in-flight ones. Idle
    // keep-alive sockets would hold close() open indefinitely — drop
    // them (in-flight requests on those sockets are unaffected).
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => {
      server.close(() => resolve());
      (server as unknown as { closeIdleConnections?: () => void }).closeIdleConnections?.();
    })));
    await allAnswered();

    // Release the event bus's resources (Redis connections, when enabled).
    // Only now: other processes hold connections too, and what the last
    // requests changed has to reach them.
    try {
      await closeEventBus();
    } catch (err) {
      log.error('event bus close failed during shutdown', { err });
    }

    await cdnRekeyStopped;

    try {
      await closeDb();
    } catch (err) {
      log.error('db close failed during shutdown', { err });
    }

    log.info('shutdown complete');
    process.exit(0);
  }

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

// Last-resort handlers. uncaughtException means process state is genuinely
// unknown — log loudly and exit. unhandledRejection is different: a single
// un-awaited promise in a background sweep or gateway fan-out is a BUG to
// fix, but killing the process for it drops every live WebSocket and
// in-flight request on the instance — collective punishment far worse than
// the missed rejection. Log loudly (with stack) and keep serving.
process.on('uncaughtException', (err) => {
  log.error('uncaughtException', { err });
  process.exit(1);
});
process.on('unhandledRejection', (reason) => {
  const stack = reason instanceof Error ? reason.stack : undefined;
  log.error('unhandledRejection (continuing — fix the missing await)', { reason, stack });
});

main().catch((err: unknown) => {
  // runStartupChecks exits the process directly on failure, but anything
  // unexpected during boot still lands here.
  log.error('boot failed', { err });
  process.exit(1);
});
