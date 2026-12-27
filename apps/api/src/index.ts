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
import { sweepInactiveAccounts } from './services/inactivitySweep';
import { purgeExpiredSessions } from './auth/sessions';
import { sweepExpiredDmMessages } from './services/dms';
import { sweepStreakWarnings } from './services/streaks';
import { sweepPets } from './services/pets';
import { pruneDeadInvites } from './services/invites';
import { endLinksOfBots, sweepParentLinksByAge } from './services/supervisionAgeSweep';
import { refreshDiscoverableMemberCounts } from './services/discovery';
import { startCdnRekey } from './services/cdnRekey';
import { startGatewayJobs } from './services/gatewayJobs';
import { initClusterIdentity, startLeaderElection, releaseCluster } from './cluster';
import { leaderInterval, leaderTimeout } from './lib/leaderTimers';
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

  // ── Expired-session purge ──────────────────────────────────────────────
  // Expired session rows (logged-out devices, password-changed sessions,
  // etc.) accumulate forever otherwise. Runs on the inactivity sweep's
  // cadence but independently of it: an operator who disables account
  // deletion (INACTIVITY_TTL_DAYS=0) must not also lose session cleanup.
  // Same error-isolation pattern: a purge failure logs and continues.
  const sweepIntervalMs = env.INACTIVITY_SWEEP_INTERVAL_HOURS * 60 * 60 * 1000;
  const runSessionPurge = () => {
    void purgeExpiredSessions()
      .then((n) => {
        if (n > 0) log.info('expired sessions purged', { count: n });
      })
      .catch((err) => log.error('session purge failed', { err }));
    // Web Push endpoints a sign-out dropped, once too old to take back.
    void import('./services/push')
      .then(({ purgeDroppedPushEndpoints }) => purgeDroppedPushEndpoints())
      .then((n) => {
        if (n > 0) log.info('dropped push endpoints purged', { count: n });
      })
      .catch((err) => log.error('dropped push endpoint purge failed', { err }));
  };
  leaderTimeout(runSessionPurge, 5 * 60 * 1000);
  const sessionPurgeTimer = leaderInterval(runSessionPurge, sweepIntervalMs);

  // ── Inactivity sweep timer ─────────────────────────────────────────────
  // Periodically delete accounts that haven't been used in
  // INACTIVITY_TTL_DAYS days. We schedule the first run 5 minutes
  // after boot (so the server is fully warm) and then on the
  // configured interval. Errors are logged but never crash the
  // process — a sweep failure is not a service outage.
  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  if (env.INACTIVITY_TTL_DAYS > 0) {
    const runOnce = () => {
      void sweepInactiveAccounts().catch((err) =>
        log.error('inactivity sweep failed', { err }),
      );
    };
    leaderTimeout(runOnce, 5 * 60 * 1000);
    sweepTimer = leaderInterval(runOnce, sweepIntervalMs);
    log.info('inactivity sweep scheduled', {
      ttlDays: env.INACTIVITY_TTL_DAYS,
      intervalHours: env.INACTIVITY_SWEEP_INTERVAL_HOURS,
    });
  } else {
    log.info('inactivity sweep disabled (INACTIVITY_TTL_DAYS=0)');
  }

  // ── DM disappearing-messages sweep timer ────────────────────────────────
  // Soft-deletes messages whose expires_at has passed and sends their
  // MESSAGE_DELETE. Every 10 s: timers go down to 1 s, and installed apps
  // that don't hide messages locally show one until its delete arrives (read
  // paths already hide it at the deadline). Cheap when idle — one probe of
  // the partial messages_expires_at_idx. Bounded internally (500-row batches,
  // at most 10 per tick) so a burst doesn't hold locks on messages for long.
  // Same error-isolation pattern as the inactivity sweep: log + continue,
  // never crash.
  const dmSweepTimer = leaderInterval(() => {
    void sweepExpiredDmMessages().catch((err) =>
      log.error('DM disappearing-messages sweep failed', { err }),
    );
  }, 10_000);
  log.info('DM disappearing-messages sweep scheduled', { intervalSeconds: 10 });

  // ── DM streak-expiry warning sweep ──────────────────────────────────────
  // Post a one-time "your streak ends soon" notice into each at-risk DM in the
  // ~6h before its UTC-midnight reset. Runs every 30 min but only ACTS at/after
  // (24 - STREAK_WARN_HOURS_BEFORE):00 UTC; the per-row watermark in
  // sweepStreakWarnings makes it warn once/day/channel and is multi-replica
  // safe. Error-isolated like the other sweeps — a failure never crashes.
  let streakWarnTimer: ReturnType<typeof setInterval> | null = null;
  if (env.STREAK_WARN_ENABLED) {
    const startHourUTC = 24 - env.STREAK_WARN_HOURS_BEFORE;
    const runStreakWarnings = () => {
      if (new Date().getUTCHours() < startHourUTC) return;
      void sweepStreakWarnings()
        .then((n) => {
          if (n > 0) log.info('streak warnings sent', { count: n });
        })
        .catch((err) => log.error('streak warning sweep failed', { err }));
    };
    // Leading run shortly after boot (like the other sweeps) — runStreakWarnings
    // self-guards on the UTC hour and the per-row watermark makes it idempotent,
    // so a process that boots/restarts INSIDE the 18:00–24:00 UTC window still
    // warns that day instead of waiting up to a full 30-min interval (which,
    // under deploy churn, could skip the whole day). Leader-gated like the
    // interval, so only the replica that runs the sweeps does the leading run.
    leaderTimeout(runStreakWarnings, 30_000);
    streakWarnTimer = leaderInterval(runStreakWarnings, 30 * 60_000);
    log.info('streak-warning sweep scheduled', {
      hoursBefore: env.STREAK_WARN_HOURS_BEFORE,
    });
  } else {
    log.info('streak-warning sweep disabled (STREAK_WARN_ENABLED=false)');
  }

  // ── Zekk Pet sweep ──────────────────────────────────────────────────────
  // Every 10 min: lapsed adoption invites go, pets that missed a whole UTC day
  // fall asleep, pets still asleep two days later run away, and after
  // midnight / 18:00 UTC each pet whose mood or tasks changed with the clock
  // gets a fresh DM_PET_UPDATE. Each row is re-checked under its per-DM lock,
  // so overlapping ticks can't double-post. Cheap when idle: three probes of
  // the small dm_pets_sweep_idx. Error-isolated like the other sweeps.
  const petSweepTimer = leaderInterval(() => {
    void sweepPets()
      .then((r) => {
        if (r.expired + r.asleep + r.ranAway > 0) log.info('pet sweep', r);
      })
      .catch((err) => log.error('pet sweep failed', { err }));
  }, 10 * 60_000);
  log.info('pet sweep scheduled', { intervalMinutes: 10 });

  // ── Image compression sweep timer ──────────────────────────────────────
  // Re-encodes image attachments older than COMPRESS_AFTER_DAYS at a
  // lower quality target to reduce disk footprint. Does nothing without
  // zk-media (lib/media.ts), which then has said so once. First run is
  // delayed 10 minutes after boot so the api is fully warmed before
  // we start CPU-bound image work. Internally capped to BATCH_LIMIT
  // rows per tick so a backlog can't stall the loop.
  let compressTimer: ReturnType<typeof setInterval> | null = null;
  if (env.IMAGE_COMPRESS_ENABLED) {
    const intervalMs = env.IMAGE_COMPRESS_SWEEP_INTERVAL_HOURS * 60 * 60 * 1000;
    const runCompress = () =>
      void (async () => {
        try {
          const { runCompressionSweep } = await import(
            './services/imageCompression'
          );
          const r = await runCompressionSweep();
          if (r.processed > 0) {
            log.info('image compression sweep', {
              processed: r.processed,
              compressed: r.compressed,
              bytesSaved: r.bytesSaved,
            });
          }
        } catch (err) {
          log.error('image compression sweep failed', { err });
        }
      })();
    leaderTimeout(runCompress, 10 * 60 * 1000);
    compressTimer = leaderInterval(runCompress, intervalMs);
    log.info('image compression sweep scheduled', {
      quality: env.IMAGE_COMPRESS_QUALITY,
      intervalHours: env.IMAGE_COMPRESS_SWEEP_INTERVAL_HOURS,
    });
  } else {
    log.info('image compression sweep disabled (IMAGE_COMPRESS_ENABLED=false)');
  }

  // ── Expired-invite prune sweep ─────────────────────────────────────────
  // Hard-delete invites that have been dead (expired / spent) longer than the
  // grace window so the table doesn't grow without bound — nearly every invite
  // carries a 24h TTL. Runs every 6h; the DELETE is idempotent + multi-replica
  // safe (concurrent runs delete the same rows once). Leading run 60 s after
  // boot. Error-isolated like the other sweeps — a failure never crashes.
  let invitePruneTimer: ReturnType<typeof setInterval> | null = null;
  if (env.INVITE_PRUNE_ENABLED) {
    const graceMs = env.INVITE_PRUNE_GRACE_DAYS * 24 * 60 * 60 * 1000;
    const runInvitePrune = () =>
      void pruneDeadInvites(graceMs)
        .then((n) => {
          if (n > 0) log.info('expired invites pruned', { count: n });
        })
        .catch((err) => log.error('invite prune sweep failed', { err }));
    leaderTimeout(runInvitePrune, 60_000);
    invitePruneTimer = leaderInterval(runInvitePrune, 6 * 60 * 60 * 1000); // 6h
    log.info('invite prune sweep scheduled', {
      graceDays: env.INVITE_PRUNE_GRACE_DAYS,
    });
  } else {
    log.info('invite prune sweep disabled (INVITE_PRUNE_ENABLED=false)');
  }

  // ── Supervision auto-release sweep ─────────────────────────────────────
  // Revoke parent/child links once the child turns 18. Hygiene only — the 18+
  // release is computed on the fly in getActiveParentIds/buildE2eePolicy, so
  // this just tidies stale 'active' rows. Idempotent + multi-replica safe.
  // Leading run 5 min after boot. Error-isolated like the other sweeps.
  let parentLinkAgeTimer: ReturnType<typeof setInterval> | null = null;
  if (env.PARENT_LINK_AGE_CHECK_ENABLED) {
    const intervalMs = env.PARENT_LINK_AGE_CHECK_INTERVAL_HOURS * 60 * 60 * 1000;
    const runParentLinkAge = () =>
      void sweepParentLinksByAge()
        .then((r) => {
          if (r.revoked > 0) log.info('supervision links auto-released (child turned 18)', { revoked: r.revoked });
        })
        .catch((err) => log.error('supervision age sweep failed', { err }));
    leaderTimeout(runParentLinkAge, 5 * 60_000);
    parentLinkAgeTimer = leaderInterval(runParentLinkAge, intervalMs);
    log.info('supervision age sweep scheduled', {
      intervalHours: env.PARENT_LINK_AGE_CHECK_INTERVAL_HOURS,
    });
  } else {
    log.info('supervision age sweep disabled (PARENT_LINK_AGE_CHECK_ENABLED=false)');
  }

  // Links from before a bot could be nobody's guardian. Once is enough.
  leaderTimeout(() => {
    void endLinksOfBots()
      .then((ended) => {
        if (ended > 0) log.info('supervision links of bots ended', { ended });
      })
      .catch((err) => log.error('ending supervision links of bots failed', { err }));
  }, 5 * 60_000);

  // Expire lapsed perk tiers (timed gifts): delete the row. Hygiene only; the
  // entitlement reads already treat an expired row as no tier, so cadence
  // isn't correctness-critical. Hourly, leading run 6 min after boot.
  const runSubscriptionSweep = () => {
    void import('./services/subscriptions')
      .then((s) => s.sweepExpiredSubscriptions())
      .then((expired) => {
        if (expired > 0) log.info('perk tiers expired', { expired });
      })
      .catch((err) => log.error('subscription expiry sweep failed', { err }));
    // Piggy-back the auto-unban sweep on the same hourly tick: lift timed
    // instance bans (1/3/6-month) once their banned_until passes. The auth
    // checks already treat an expired ban as not-banned, so this is hygiene
    // (clears the columns) — cadence isn't correctness-critical.
    void import('./services/instanceBans')
      .then((b) => b.sweepExpiredInstanceBans())
      .then((lifted) => {
        if (lifted > 0) log.info('timed instance bans auto-lifted', { lifted });
      })
      .catch((err) => log.error('auto-unban sweep failed', { err }));
  };
  leaderTimeout(runSubscriptionSweep, 6 * 60_000);
  const subscriptionSweepTimer = leaderInterval(runSubscriptionSweep, 60 * 60 * 1000);

  // ── Discovery member-count refresh ────────────────────────────────────
  //
  // Recomputes the denormalized guilds.member_count for discoverable guilds so
  // the directory sorts/shows counts without a per-request aggregate. Only
  // touches the (small) discoverable subset and only rows that changed, so
  // it's cheap. Eventually-consistent to this interval — fine for a browser.
  // Idempotent + multi-replica safe. Leading run 30 s after boot.
  const runDiscoveryCountRefresh = () =>
    void refreshDiscoverableMemberCounts()
      .then((n) => {
        if (n > 0) log.info('discovery member counts refreshed', { updated: n });
      })
      .catch((err) => log.error('discovery member-count refresh failed', { err }));
  leaderTimeout(runDiscoveryCountRefresh, 30_000);
  const discoveryCountTimer = leaderInterval(runDiscoveryCountRefresh, 10 * 60_000); // 10m

  // ── Event status sweep ────────────────────────────────────────────────
  //
  // Flips scheduled → active and active → completed events whose
  // start/end times have passed. Bounded by the partial
  // scheduled_events_active_idx so terminal-state events are
  // excluded from the scan. Once per minute matches the UI's
  // minute-level start-time precision. Cheap when no events are
  // live (index has no matching rows).
  const eventSweepTimer = leaderInterval(() => {
    void (async () => {
      try {
        const { runEventStatusSweep } = await import('./services/events');
        const r = await runEventStatusSweep();
        if (r.activated > 0 || r.completed > 0) {
          log.info('event status sweep', {
            activated: r.activated,
            completed: r.completed,
          });
        }
      } catch (err) {
        log.error('event status sweep failed', { err });
      }
    })();
  }, 60 * 1000);

  // ── Poll expiry sweep ─────────────────────────────────────────────────
  //
  // Auto-closes polls whose expires_at has passed. Bounded by the
  // partial polls_active_expiring_idx, so the scan is empty when no
  // polls are pending expiry — typical for most ticks.
  //
  // For each closed poll, dispatch a focused messagePollUpdate
  // broadcast carrying just the pollId + closedAt + channel/message
  // refs. The client reducer locates the message and patches the
  // poll subtree in place — much cheaper than rebuilding the full
  // message DTO when only one field actually changed.
  //
  // Vote-attempt rejection on expired polls is already handled by
  // vote(); this sweep keeps data hygiene and gives clients a live
  // "Final results" indicator without manual refresh.
  const pollSweepTimer = leaderInterval(() => {
    void (async () => {
      try {
        const { runPollExpirySweep } = await import('./services/polls');
        const closed = await runPollExpirySweep();
        if (closed.length === 0) return;
        log.info('poll expiry sweep', { closed: closed.length });

        // Resolve channel→guild for all affected polls in one query.
        // The sweep is rare and small (typically <5 polls per tick),
        // so this stays cheap.
        const { db, schema } = await import('./db');
        const { inArray } = await import('drizzle-orm');
        const dispatch = await import('./gateway/dispatch');
        const channelIds = Array.from(new Set(closed.map((c) => c.channelId)));
        const channelRows = await db
          .select({ id: schema.channels.id, guildId: schema.channels.guildId })
          .from(schema.channels)
          .where(inArray(schema.channels.id, channelIds));
        const guildByChannel = new Map(channelRows.map((c) => [c.id, c.guildId]));

        // Use a single now() for the closedAt timestamp on every
        // dispatched event so all clients agree on the timestamp,
        // even though the bulk UPDATE inside the service may have
        // used a different now() per row in theory.
        const closedAt = new Date();
        for (const c of closed) {
          try {
            dispatch.messagePollUpdate({
              pollId: c.pollId,
              messageId: c.messageId,
              channelId: c.channelId,
              guildId: guildByChannel.get(c.channelId) ?? null,
              closedAt,
            });
          } catch (perPollErr) {
            log.warn('poll expiry broadcast failed for one poll', {
              pollId: c.pollId.toString(),
              err: perPollErr,
            });
          }
        }
      } catch (err) {
        log.error('poll expiry sweep failed', { err });
      }
    })();
  }, 60 * 1000);

  // ── AFK auto-move sweep ───────────────────────────────────────────────
  //
  // Relocates members who've been self-muted longer than their guild's
  // afkTimeoutSeconds (default 5 min) into that guild's AFK voice channel,
  // where their mic is hardware-disabled at the SFU. Runs every 30s — fine
  // granularity isn't needed (the threshold is minutes) and the candidate
  // scan is cheap (filtered to muted rows in AFK-configured guilds). Each
  // move is broadcast as a VOICE_STATE_UPDATE so every client, including
  // the moved member's own (which re-joins the AFK room), stays in sync.
  // Same log-and-continue isolation as the other sweeps.
  const afkSweepTimer = leaderInterval(() => {
    void (async () => {
      try {
        const { sweepAfkMutedMembers } = await import('./services/voice');
        const dispatch = await import('./gateway/dispatch');
        const moves = await sweepAfkMutedMembers();
        if (moves.length === 0) return;
        log.info('AFK auto-move sweep', { moved: moves.length });
        for (const m of moves) {
          try {
            dispatch.voiceStateMoved(m.fromChannelId, m.voiceState);
          } catch (perMoveErr) {
            log.warn('AFK auto-move broadcast failed for one member', {
              userId: m.userId.toString(),
              err: perMoveErr,
            });
          }
        }
      } catch (err) {
        log.error('AFK auto-move sweep failed', { err });
      }
    })();
  }, 30 * 1000);

  // ── Scheduled message sweep ───────────────────────────────────────────
  //
  // Reifies queued future-send messages as real messages once their
  // scheduled_for has passed. The worker fetches up to 50 due rows
  // per tick (configurable in the service constant POLL_BATCH).
  // Each row is processed independently: success deletes the row;
  // failure bumps the attempt counter so the next tick retries.
  // After 3 failures the partial index excludes the row from future
  // polls and it stays visible in the user's "scheduled messages"
  // list with the lastError text so they can decide what to do.
  //
  // Per-row try/catch isolates failures: one user's broken row
  // (e.g. lost permission to a channel) shouldn't stop the worker
  // from processing other users' messages in the same batch.
  const scheduledMsgTimer = leaderInterval(() => {
    void (async () => {
      try {
        const scheduledSvc = await import('./services/scheduledMessages');
        // Atomically CLAIM due rows (FOR UPDATE SKIP LOCKED + claimed_at) so an
        // overlapping tick or a second replica can't re-send the same rows.
        const due = await scheduledSvc.claimDue();
        if (due.length === 0) return;
        let sent = 0;
        let failed = 0;
        let postponed = 0;

        // Load each due row's channel once per tick so we can pass
        // guildId to createMessage. We don't batch the lookup
        // because POLL_BATCH (50) is small enough that the per-row
        // SELECT cost is dwarfed by the message-create + dispatch
        // cost, and per-row loops keep the failure-isolation logic
        // simple.
        const { db, schema } = await import('./db');
        const { inArray } = await import('drizzle-orm');

        // Batch-load channels + authors for the whole due-batch up front
        // (was a per-row SELECT each — up to 2×BATCH extra round-trips/tick).
        const channelIds = Array.from(new Set(due.map((r) => r.channelId)));
        const authorIds = Array.from(new Set(due.map((r) => r.authorId)));
        const channelById = new Map(
          (channelIds.length
            ? await db.select().from(schema.channels).where(inArray(schema.channels.id, channelIds))
            : []
          ).map((c) => [c.id.toString(), c]),
        );
        const authorById = new Map(
          (authorIds.length
            ? await db.select().from(schema.users).where(inArray(schema.users.id, authorIds))
            : []
          ).map((u) => [u.id.toString(), u]),
        );

        for (const row of due) {
          try {
            const channel = channelById.get(row.channelId.toString());
            if (!channel) {
              throw new Error('Channel no longer exists');
            }
            // Re-runs every live-send gate at fire time (the author may
            // have been banned, kicked, muted, timed out or blocked since
            // scheduling), then creates + broadcasts the message. A
            // failure lands in the catch below: attempts bump + lastError
            // surfaces to the user's scheduled-messages list (unless the
            // server was just too busy to check it: then it waits a poll).
            await scheduledSvc.fireScheduled({
              row,
              channel,
              author: authorById.get(row.authorId.toString()) ?? null,
            });

            await scheduledSvc.completeScheduled(row.id);
            sent++;
          } catch (err) {
            const outcome = await scheduledSvc
              .recordFireFailure(row.id, err)
              .catch(() => 'failed' as const);
            if (outcome === 'postponed') postponed++;
            else failed++;
          }
        }
        log.info('scheduled message sweep', {
          due: due.length,
          sent,
          failed,
          postponed,
        });
      } catch (err) {
        log.error('scheduled message sweep failed', { err });
      }
    })();
  }, 60 * 1000);

  // ── Thread auto-archive sweep ──────────────────────────────────────────
  //
  // Flips idle threads to archived when last_activity_at +
  // auto_archive_minutes has passed. Bounded by the partial
  // channels_active_threads_idx so the scan stays cheap even on guilds
  // with thousands of historical archived posts.
  //
  // Each archived thread gets a CHANNEL_UPDATE broadcast so connected
  // clients see the transition live — ForumView grays the post out in
  // its list; MessageView switches the stream to read-only.
  const threadArchiveSweepTimer = leaderInterval(() => {
    void (async () => {
      try {
        const { runThreadAutoArchiveSweep } = await import('./services/threads');
        const { toChannel } = await import('./lib/dto');
        const dispatch = await import('./gateway/dispatch');
        const archived = await runThreadAutoArchiveSweep();
        if (archived.length === 0) return;
        log.info('thread auto-archive sweep', { archived: archived.length });

        for (const thread of archived) {
          if (!thread.guildId) continue; // defense; shouldn't happen
          try {
            dispatch.channelUpdate({
              channelDTO: toChannel(thread),
              channelId: thread.id,
              guildId: thread.guildId,
            });
          } catch (perThreadErr) {
            log.warn('thread archive broadcast failed for one thread', {
              threadId: thread.id.toString(),
              err: perThreadErr,
            });
          }
        }
      } catch (err) {
        log.error('thread auto-archive sweep failed', { err });
      }
    })();
  }, 60 * 1000);

  // ── Attachment GC sweep ────────────────────────────────────────────────
  //
  // Hourly cadence — orphan files accumulate slowly (mostly from
  // abandoned pre-create event uploads), and the scan walks the
  // upload directory + runs ~10 SELECTs to build the referenced set.
  // Not free, but not so heavy that hourly is wasteful.
  //
  // First run is delayed 5 minutes after boot so the API is fully
  // warmed before we start a potentially long disk scan that competes
  // with request handling.
  let attachmentGcTimer: ReturnType<typeof setInterval> | null = null;
  const runAttachmentGc = () =>
    void (async () => {
      try {
        const { runAttachmentGcSweep } = await import('./services/uploads');
        const r = await runAttachmentGcSweep();
        if (r.deleted > 0) {
          log.info('attachment GC sweep', {
            scanned: r.scanned,
            deleted: r.deleted,
          });
        }
      } catch (err) {
        log.error('attachment GC sweep failed', { err });
      }
    })();
  // Defer the first run so boot stays fast.
  leaderTimeout(runAttachmentGc, 5 * 60 * 1000);
  attachmentGcTimer = leaderInterval(runAttachmentGc, 60 * 60 * 1000);

  // So that Admin > Storage has its numbers before anyone asks. In every
  // process: each keeps its own.
  setTimeout(() => {
    if (shuttingDown) return;
    void import('./services/storageWeights').then(({ startMeasuring }) => startMeasuring());
  }, 90_000).unref();

  // Deleted servers that weren't empty yet when their process ended.
  const runGuildRemovals = () =>
    void import('./services/purge')
      .then(({ finishRemovals }) => finishRemovals())
      .catch((err) => log.error('emptying deleted servers failed', { err }));
  leaderTimeout(runGuildRemovals, 5 * 60 * 1000);
  const guildRemovalTimer = leaderInterval(runGuildRemovals, 60 * 60 * 1000);

  // Pictures from before they were fitted to their spots, once.
  leaderTimeout(() => {
    void import('./services/oldPictures')
      .then(({ fitOldPictures }) => fitOldPictures({ stopping: () => shuttingDown }))
      .catch((err: unknown) => {
        if (!shuttingDown) log.warn('fitting old pictures failed', { err: (err as Error).message });
      });
  }, 3 * 60_000);

  // ── Media-retention sweep (opt-in) ─────────────────────────────────────
  //
  // Ages out the FULL-SIZE bytes of attachments older than
  // ATTACHMENT_RETENTION_DAYS to cap monotonic media growth. Messages, message
  // text, attachment rows and thumbnails all survive — only the original
  // object goes. ENABLED by default (days=90) and it really deletes
  // (ATTACHMENT_RETENTION_DRY_RUN defaults false); set DRY_RUN=true for one
  // cycle to preview instead. Excludes pinned messages, thumbnail
  // rows, and (unless ATTACHMENT_RETENTION_REAP_UNTHUMBED=true) anything with
  // no thumbnail to fall back on. First run 6min after boot, then daily.
  let retentionTimer: ReturnType<typeof setInterval> | null = null;
  if (env.ATTACHMENT_RETENTION_DAYS > 0) {
    const dryRun = env.ATTACHMENT_RETENTION_DRY_RUN;
    const reapUnthumbed = env.ATTACHMENT_RETENTION_REAP_UNTHUMBED;
    const runRetention = () =>
      void (async () => {
        try {
          const { runAttachmentRetentionSweep } = await import('./services/uploads');
          const r = await runAttachmentRetentionSweep({
            days: env.ATTACHMENT_RETENTION_DAYS,
            dryRun,
            reapUnthumbed,
          });
          if (r.candidates > 0) {
            log.info(
              dryRun
                ? 'attachment retention (DRY RUN — would reclaim)'
                : 'attachment retention sweep',
              {
                candidates: r.candidates,
                expired: r.expired,
                mb: Math.round(r.bytes / 1048576),
                // What retention did NOT reach, and why: no thumbnail means
                // the original is the only copy (see REAP_UNTHUMBED).
                skippedNoThumbnail: r.skippedNoThumbnail,
                skippedMb: Math.round(r.skippedNoThumbnailBytes / 1048576),
              },
            );
          }
        } catch (err) {
          log.error('attachment retention sweep failed', { err });
        }
      })();
    leaderTimeout(runRetention, 6 * 60 * 1000);
    retentionTimer = leaderInterval(runRetention, 24 * 60 * 60 * 1000);
    log.info('attachment retention sweep scheduled', {
      days: env.ATTACHMENT_RETENTION_DAYS,
      dryRun,
      reapUnthumbed,
    });
  } else {
    log.info('attachment retention sweep disabled (ATTACHMENT_RETENTION_DAYS=0)');
  }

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

    // Stop the inactivity sweep timer so we don't kick off a long
    // delete query mid-shutdown.
    if (sweepTimer) clearInterval(sweepTimer);
    clearInterval(sessionPurgeTimer);
    clearInterval(dmSweepTimer);
    if (streakWarnTimer) clearInterval(streakWarnTimer);
    clearInterval(petSweepTimer);
    if (compressTimer) clearInterval(compressTimer);
    if (invitePruneTimer) clearInterval(invitePruneTimer);
    if (parentLinkAgeTimer) clearInterval(parentLinkAgeTimer);
    clearInterval(subscriptionSweepTimer);
    clearInterval(discoveryCountTimer);
    clearInterval(eventSweepTimer);
    clearInterval(pollSweepTimer);
    clearInterval(afkSweepTimer);
    clearInterval(scheduledMsgTimer);
    clearInterval(threadArchiveSweepTimer);
    if (attachmentGcTimer) clearInterval(attachmentGcTimer);
    clearInterval(guildRemovalTimer);
    if (retentionTimer) clearInterval(retentionTimer);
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
