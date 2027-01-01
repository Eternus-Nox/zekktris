/**
 * Admin routes
 * ------------
 * Instance-staff endpoints. Gated by `requireStaff` (users.is_admin OR
 * users.is_moderator); moderators are further path-restricted to an
 * explicit allowlist below. Designed for the self-hosted operator
 * use case: see who's on the instance, what's growing in size, and
 * have a way to act on bad actors.
 *
 * Endpoints:
 *   GET    /api/v1/admin/stats           system stats (counts + recent activity)
 *   GET    /api/v1/admin/users           list users (paginated, searchable)
 *   POST   /api/v1/admin/users/:id/ban   soft-ban a user (sets banned_at, revokes all sessions)
 *   POST   /api/v1/admin/users/:id/unban undo a soft-ban
 *   POST   /api/v1/admin/users/:id/role  set instance role (administrator/moderator/none)
 *   GET    /api/v1/admin/guilds          list all guilds with member counts
 *   GET    /api/v1/admin/storage         disk usage breakdown
 *   GET    /api/v1/admin/storage/weights servers or people with what their files weigh
 *
 * Permission model: NOT per-guild — these are server-operator
 * actions. The is_admin flag should be set by the operator directly
 * via SQL (`UPDATE users SET is_admin=true WHERE id=...`) for the
 * bootstrap admin; the role endpoint handles subsequent promotions.
 *
 * Every staff action lands in the security_events audit log (see
 * auditStaff below) so admins/moderators leave a reviewable trail.
 */

import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import { and, asc, desc, eq, gt, ilike, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db, isUniqueViolation, schema } from '../db';
import { env } from '../env';
import { nextSnowflake } from '../snowflake';
import { newEmailSchema, usernameSchema, queryBooleanSchema, snowflakeSchema } from '../lib/validation';
import { isSnowflake } from '@zekktris/shared/snowflake';
import { dateOfBirthSchema } from '../lib/age';
import { errors } from '../errors';
import { log } from '../log';
import { validate } from '../lib/validate';
import { requireAdmin, requireAuth, requireStaff, requireUserId, staffIsAdmin } from '../auth/middleware';
import { revokeAllUserSessions } from '../auth/sessions';
import * as voice from '../services/voice';
import * as dispatch from '../gateway/dispatch';
import { toAttachment } from '../lib/dto';
import { decodedAgain, likeLiteral } from '../lib/text';
import { MAINTENANCE_ACTIONS } from '../services/backupSnapshots';
import { banExpiryFor, isCurrentlyBanned } from '../services/instanceBans';
import { announceProfile } from '../services/profileUpdates';
import { deleteStorageItem, compressStorageItem, runAttachmentGcSweep } from '../services/uploads';
import { listStorageItems, startMeasuring, storageTotals, storageWeights } from '../services/storageWeights';
import { logEvent, type SecurityEventKind } from '../services/security';

export const adminRouter = new Hono();

// ── Staff gate + moderator allowlist ────────────────────────────────────────
//
// All routes require auth + staff (admin OR moderator). Moderators are then
// path-restricted to an explicit allowlist — anything not listed is
// admin-only, so a new endpoint added tomorrow is FAIL-SAFE (admin-only)
// until someone deliberately opens it to moderators.
//
// Moderator scope (per operator spec): security log (read), ban/unban,
// force sign-out, membership VIEW (in the user list), DOB reset, and observing
// servers (peek) — but NOT deleting them. Anything perk-related (giving or
// removing tiers, the perk config, legacy paid subscriptions) is admin-only.
const MODERATOR_ALLOWED: { method: string; pattern: RegExp }[] = [
  { method: 'GET', pattern: /^\/users$/ },
  { method: 'POST', pattern: /^\/users\/[0-9]+\/(ban|unban|logout|reset-dob-lock|mute|unmute)$/ },
  // Staff notes (Account Info). Moderators got mute + notes and nothing else
  // from that page (user decision 2026-09-27) — NOT the account info payload
  // (GET /users/:id) or contacts, which stay admin-only by being absent here.
  { method: 'GET', pattern: /^\/users\/[0-9]+\/notes$/ },
  { method: 'POST', pattern: /^\/users\/[0-9]+\/notes$/ },
  { method: 'DELETE', pattern: /^\/users\/[0-9]+\/notes\/[0-9]+$/ },
  { method: 'GET', pattern: /^\/guilds$/ },
  { method: 'GET', pattern: /^\/guilds\/[0-9]+\/peek$/ },
  { method: 'GET', pattern: /^\/channels\/[0-9]+\/peek\/messages$/ },
  { method: 'GET', pattern: /^\/security\/events$/ },
];
// Deliberately absent from the list above: /voice-live. It discloses that a
// specific DM channel has a live call AND both participants' identities, which
// is strictly more than a moderator's chartered scope (security log, ban, peek
// PUBLIC guild channels). Admin-only is the decision, not an oversight — don't
// "fix" it by adding it here.
//
// Also deliberately absent, and for a much sharper reason: /backups and
// /maintenance. Those queue work that runs on the HOST as root — a backup, a
// rebuild, and a RESTORE that replaces the entire database. That is instance
// ownership, not moderation, and no moderator charter includes it. The gate
// below denies anything unlisted, so this stays admin-only by construction —
// adding either pattern here would hand a moderator the ability to wipe the
// instance. The same goes for restarting the voice server (the
// 'livekit-restart' action), which drops every call in progress.

adminRouter.use('*', requireAuth, requireStaff, async (c, next) => {
  if (!staffIsAdmin(c)) {
    // Hono strips the router mount prefix, so c.req.path is the full URL
    // path — normalize to router-relative before matching the allowlist.
    const path = c.req.path.replace(/^\/api\/v1\/admin/, '') || '/';
    const ok = MODERATOR_ALLOWED.some(
      (r) => r.method === c.req.method && r.pattern.test(path),
    );
    if (!ok) throw errors.forbidden('Instance admin required');
  }
  await next();
});

/** For what took long to arrive: meanwhile somebody may have lost their rights. */
async function mustStillBeAdmin(c: import('hono').Context) {
  const { id, isAdmin, bannedAt, bannedUntil, deletedAt } = schema.users;
  const [me] = await db.select({ isAdmin, bannedAt, bannedUntil, deletedAt }).from(schema.users).where(eq(id, requireUserId(c)));
  if (!me?.isAdmin || me.deletedAt || isCurrentlyBanned(me)) throw errors.forbidden('Instance admin required');
}

// ── Staff audit log ─────────────────────────────────────────────────────────
// Every admin/moderator action lands in the security_events log the Security
// tab displays. Best-effort: a logging failure must never abort the action
// itself (the ban/gift/etc. already landed), so errors are logged, not
// thrown.
async function auditStaff(
  c: import('hono').Context,
  kind: SecurityEventKind,
  detail: string,
  target?: { userId?: bigint | null; guildId?: bigint | null },
) {
  try {
    await logEvent({
      kind,
      userId: target?.userId ?? null,
      actorId: requireUserId(c),
      guildId: target?.guildId ?? null,
      channelId: null,
      detail,
    });
  } catch (err) {
    log.error('staff audit log failed', { err });
  }
}

// ── Audit throttle for polled read-only views ───────────────────────────────
//
// The live voice monitor is polled (optionally every 10s) rather than clicked,
// so a naive auditStaff call would write ~360 rows an hour per open tab and
// bury every real staff action in the Security log. One row per admin per
// window preserves the "an admin looked at live call state, here's when"
// signal without the flood. Module-local and per-process: at worst a
// multi-worker deploy writes one row per worker, which is still bounded.
const VOICE_LIVE_AUDIT_WINDOW_MS = 10 * 60 * 1000;
const voiceLiveAuditAt = new Map<bigint, number>();

function shouldAuditVoiceLive(userId: bigint): boolean {
  const now = Date.now();
  // Prune on write so an admin who never comes back doesn't linger forever.
  for (const [id, at] of voiceLiveAuditAt) {
    if (now - at > VOICE_LIVE_AUDIT_WINDOW_MS) voiceLiveAuditAt.delete(id);
  }
  const last = voiceLiveAuditAt.get(userId);
  if (last !== undefined && now - last < VOICE_LIVE_AUDIT_WINDOW_MS) return false;
  voiceLiveAuditAt.set(userId, now);
  return true;
}

/**
 * Moderators may not ban/unban/sign-out other staff — that would let a
 * moderator lock out the admins who supervise them. Admin callers pass
 * unconditionally (admins CAN act on each other, by design).
 */
async function assertModCanTouch(c: import('hono').Context, targetId: bigint) {
  if (staffIsAdmin(c)) return;
  const rows = await db
    .select({ isAdmin: schema.users.isAdmin, isModerator: schema.users.isModerator })
    .from(schema.users)
    .where(eq(schema.users.id, targetId))
    .limit(1);
  const t = rows[0];
  if (t && (t.isAdmin || t.isModerator)) {
    throw errors.forbidden('Moderators cannot act on staff accounts');
  }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Do what takes somebody's rights, or their account, while nobody can take the
 * caller's. Of two admins who demote, ban or delete each other at the same
 * moment, the second has no rights left by then. Both used to get through,
 * and nobody was left to run the instance.
 */
async function whileStaff(
  c: import('hono').Context,
  targetId: bigint,
  act: (tx: Tx) => Promise<unknown>,
) {
  const selfId = requireUserId(c);
  await db.transaction(async (tx) => {
    // Both rows at once and in the order of their ids, or the two would each
    // wait for the other. Whatever only names them, such as a message, neither
    // waits for this nor is waited for.
    const held = await tx
      .select({
        id: schema.users.id,
        isAdmin: schema.users.isAdmin,
        isModerator: schema.users.isModerator,
        bannedAt: schema.users.bannedAt,
        bannedUntil: schema.users.bannedUntil,
        deletedAt: schema.users.deletedAt,
      })
      .from(schema.users)
      .where(inArray(schema.users.id, [selfId, targetId]))
      .orderBy(schema.users.id)
      .for('no key update');
    const me = held.find((u) => u.id === selfId);
    const isStaff = me && (me.isAdmin || (me.isModerator && !staffIsAdmin(c)));
    if (!isStaff || isCurrentlyBanned(me) || me.deletedAt) {
      throw errors.forbidden('Instance staff required');
    }
    await act(tx);
  });
}

// ───────────────────────────────────────────────────────────────────────────
// GET /admin/stats — high-level instance health
// ───────────────────────────────────────────────────────────────────────────

adminRouter.get('/stats', async (c) => {
  // Counts in parallel — each is a single COUNT(*) so the round trip
  // dominates and parallelizing matters less than not adding more
  // queries. Returning a flat object keeps the client render simple.
  const [
    userCountRow,
    bannedUserCountRow,
    guildCountRow,
    channelCountRow,
    messageCountRow,
    messagesLast24hRow,
    sessionsCountRow,
  ] = await Promise.all([
    db.select({ n: sql<number>`COUNT(*)::int` }).from(schema.users).where(isNull(schema.users.deletedAt)),
    db
      .select({ n: sql<number>`COUNT(*)::int` })
      .from(schema.users)
      .where(isNotNull(schema.users.bannedAt)),
    db.select({ n: sql<number>`COUNT(*)::int` }).from(schema.guilds).where(isNull(schema.guilds.deletedAt)),
    db.select({ n: sql<number>`COUNT(*)::int` }).from(schema.channels).where(isNull(schema.channels.deletedAt)),
    db.select({ n: sql<number>`COUNT(*)::int` }).from(schema.messages).where(isNull(schema.messages.deletedAt)),
    db
      .select({ n: sql<number>`COUNT(*)::int` })
      .from(schema.messages)
      .where(
        and(
          isNull(schema.messages.deletedAt),
          gt(schema.messages.createdAt, sql`NOW() - INTERVAL '24 hours'`),
        ),
      ),
    db
      .select({ n: sql<number>`COUNT(*)::int` })
      .from(schema.sessions)
      .where(
        and(
          isNull(schema.sessions.revokedAt),
          gt(schema.sessions.expiresAt, sql`NOW()`),
        ),
      ),
  ]);

  return c.json({
    stats: {
      users: {
        total: userCountRow[0]?.n ?? 0,
        banned: bannedUserCountRow[0]?.n ?? 0,
      },
      guilds: guildCountRow[0]?.n ?? 0,
      channels: channelCountRow[0]?.n ?? 0,
      messages: {
        total: messageCountRow[0]?.n ?? 0,
        last24h: messagesLast24hRow[0]?.n ?? 0,
      },
      // Proxy for "currently active users" — count of unexpired,
      // unrevoked sessions. Not exact (one user can have many
      // sessions across devices) but tracks well enough for a
      // dashboard-style health glance.
      activeSessions: sessionsCountRow[0]?.n ?? 0,
      generatedAt: new Date().toISOString(),
    },
  });
});

// ───────────────────────────────────────────────────────────────────────────
// GET /admin/metrics — operational/runtime observability (instance-admin only)
// ───────────────────────────────────────────────────────────────────────────
//
// Distinct from /stats (DB count aggregates): this surfaces live runtime
// signals an operator watches — gateway connections, uptime, voice occupancy,
// scheduled-send backlog, and DB/Redis health — cheap enough to poll. JSON for
// the admin dashboard; the same numbers are also exposed as Prometheus text at
// GET /metrics (opt-in via METRICS_TOKEN). No secrets are included.
adminRouter.get('/metrics', async (c) => {
  const { gatherMetrics } = await import('../services/metrics');
  return c.json({ metrics: await gatherMetrics() });
});

// ───────────────────────────────────────────────────────────────────────────
// GET /admin/voice-diagnostic — end-to-end LiveKit config check (admin only)
// ───────────────────────────────────────────────────────────────────────────
//
// Tests the instance's LiveKit setup (keys present, browser URL resolvable,
// token minting, and — the #1 self-host gotcha — whether the API can actually
// reach the SFU's signaling/control API with the configured credentials).
// Returns a clear pass/fail per step. Hits the network (listRooms with a
// timeout), so it's a run-on-demand check, not part of the metrics poll. No
// secrets are returned — only config URLs and classified error guidance.
adminRouter.get('/voice-diagnostic', async (c) => {
  const { diagnoseLivekit } = await import('../services/livekitDiagnostic');
  return c.json({ diagnostic: await diagnoseLivekit() });
});

// ───────────────────────────────────────────────────────────────────────────
// GET /admin/voice-live — live LiveKit occupancy + app/SFU reconciliation
// ───────────────────────────────────────────────────────────────────────────
//
// "Who is in voice right now, on what, and is anything obviously broken."
// Sibling of /voice-diagnostic (which answers "is voice CONFIGURED right"):
// this fans out to the SFU (listRooms + listParticipants per room) under a
// hard wall-clock budget, resolves identities and channel names in two batched
// DB queries, and diffs LiveKit's ground truth against our own voice_states
// rows. That ghost/orphan diff is the signal — it makes the dropped-call and
// zombie-participant class visible without a psql session.
//
// Always 200: an unreachable or unconfigured SFU is reported IN the payload
// (status/error) so the panel renders classified guidance instead of a generic
// request failure. No secrets — the SFU URL is redacted of userinfo, TURN
// passwords never leave the service, and participant `region` (coarse user
// geolocation) is deliberately not collected.
//
// Safe to poll at ~10s: the service shares one in-flight build with every
// concurrent caller for as long as it runs, then reuses the finished snapshot
// for a short cool-down. Several admins watching at once — including while the
// SFU is slow, which is when they all will be — still produce one fan-out.
adminRouter.get('/voice-live', async (c) => {
  const { getLiveVoice } = await import('../services/livekitLive');
  const live = await getLiveVoice();
  // One audit row per admin per 10-minute window, not per poll — same reasoning
  // as the per-observe-session row at the guild peek endpoint below. This
  // endpoint discloses that specific DM channels have live calls, and who is on
  // them, so the access itself has to be auditable; logging every 10s tick
  // would drown the security log and make the trail useless.
  if (shouldAuditVoiceLive(requireUserId(c))) {
    await auditStaff(c, 'staff_observe', 'Viewed the live voice monitor');
  }
  return c.json({ live });
});

// ───────────────────────────────────────────────────────────────────────────
// Instance backup / restore (instance-admin only)
// ───────────────────────────────────────────────────────────────────────────
//
// GET  /admin/backup?includeImages=true|false  → bundle every guild's config
//   backup into one downloadable JSON document. Reuses the per-guild backup
//   format verbatim. CONFIGURATION only (settings/roles/channels/overrides/
//   branding) — not a data dump (users/messages live in pg_dump).
// POST /admin/backup/restore  → rebuild each guild in the bundle as a NEW guild
//   owned by the restoring admin. Per-guild best-effort; returns the results.
adminRouter.get(
  '/backup',
  validate('query', z.object({ includeImages: queryBooleanSchema.optional() })),
  async (c) => {
    const { exportInstance } = await import('../services/instanceBackup');
    const includeImages = c.req.valid('query').includeImages ?? true;
    return c.json({ backup: await exportInstance({ includeImages }) });
  },
);

// GET /admin/backups → what the host's cron has actually produced.
//
// Reporting only. Taking a backup needs the host (pg_dump against the db
// container, plus the uploads tree), and handing this process the Docker
// socket to reach them would put a root-equivalent handle on the host behind
// an HTTP endpoint. The directory is mounted read-only, so this cannot delete
// a bundle either.
//
// Deliberately NOT a download: a full bundle is over a gigabyte here, and
// streaming that through an admin's browser is a bad experience and a memory
// hazard in the container. What an admin needs to see is whether backups are
// happening at all — the gap that went unnoticed for months.
//
// Also carries `voiceGuard`: what the host's LiveKit guard last reported
// (ops/livekit-guard.sh → control/status/livekit.json), with `stale` set when
// it hasn't checked in for 15 minutes — i.e. nothing is watching the voice
// server. Null when the guard has never run here. It rides on this endpoint
// because it is the same kind of thing (host-side upkeep the admin can't see
// otherwise) behind the same admin-only gate; older clients ignore it.
adminRouter.get('/backups', async (c) => {
  const { readBackupStatus, readLastMaintenance, isMaintenancePending, readScheduleStatus } =
    await import('../services/backupSnapshots');
  const { readLivekitGuardStatus } = await import('../services/livekitHealth');
  const [status, lastJob, pending, schedule, agent, voiceGuard] = await Promise.all([
    readBackupStatus(),
    readLastMaintenance(),
    isMaintenancePending(),
    readScheduleStatus(),
    readHostAgentState(),
    readLivekitGuardStatus(),
  ]);
  // `agentRunning` is derived, not reported — see readHostAgentState. It is
  // what the UI must say before offering buttons that would silently do
  // nothing. `jobRunning` (additive) says the agent is in the middle of a job.
  return c.json({
    ...status,
    lastJob,
    pending,
    schedule,
    agentRunning: agent.running,
    jobRunning: agent.jobRunning,
    voiceGuard,
  });
});

// ── Is the host agent alive? ────────────────────────────────────────────────
//
// scripts/agent.sh runs from cron every minute and rewrites
// status/schedule.json on every run, so the file's AGE says whether anything
// is picking requests up. This used to check only that the file existed —
// which it does forever once the agent has run once — so after an Unraid
// reboot (root's crontab doesn't survive one) the panel kept saying all was
// well while every button queued work nobody would ever do.
//
// The exception is a job in progress. agent.sh takes its lock BEFORE it
// rewrites schedule.json, so while one job runs — an update or a full backup
// can take many minutes — every later run exits without touching the file. A
// job's log (status/<request name>.log) written after the last result
// (status/last.json) is a job in flight, and counts as the agent being alive
// for as long as that log keeps being written to. A job silent for longer
// than AGENT_JOB_SILENT_MAX_MS has hung, or died with the machine: either way
// nothing is taking requests, and the banner is right to say so.

/** Two missed runs of the per-minute cron line, plus slack for a slow one. */
const AGENT_HEARTBEAT_FRESH_MS = 3 * 60_000;
const AGENT_JOB_SILENT_MAX_MS = 60 * 60_000;
/** `<Date.now()>-<uuid>.log`: requestMaintenance names the request file, and
 *  the agent names the job's log after it. */
const AGENT_JOB_LOG = /^(\d{10,16})-[0-9a-f-]{36}\.log$/i;
/** Logs accumulate (one per job, never pruned); only those whose request is
 *  this recent are stat'ed. A job in flight was requested far more recently. */
const AGENT_JOB_LOOKBACK_MS = 24 * 60 * 60_000;

async function readHostAgentState(now: number = Date.now()): Promise<{ running: boolean; jobRunning: boolean }> {
  const dir = join(env.CONTROL_DIR, 'status');
  const mtimeOf = async (name: string): Promise<number | null> => {
    try {
      return (await stat(join(dir, name))).mtimeMs;
    } catch {
      return null;
    }
  };
  const [schedule, last] = await Promise.all([mtimeOf('schedule.json'), mtimeOf('last.json')]);
  let jobRunning = false;
  try {
    for (const name of await readdir(dir)) {
      const m = AGENT_JOB_LOG.exec(name);
      if (!m || now - Number(m[1]) > AGENT_JOB_LOOKBACK_MS) continue;
      const written = await mtimeOf(name);
      if (written !== null && written > (last ?? 0) && now - written <= AGENT_JOB_SILENT_MAX_MS) {
        jobRunning = true;
        break;
      }
    }
  } catch {
    // No status directory: the agent has never run here.
  }
  const fresh = schedule !== null && now - schedule <= AGENT_HEARTBEAT_FRESH_MS;
  return { running: fresh || jobRunning, jobRunning };
}

// POST /admin/maintenance → ask the HOST to run one action.
//
// This process cannot run any of them itself. A backup needs pg_dump against
// the db container; an update rebuilds the very container serving this
// request. Both would need the Docker socket, which is a root-equivalent
// handle on the host reachable over HTTP — so instead this writes a request
// that scripts/agent.sh picks up with the privileges it already has.
//
// The action name is the ONLY thing that crosses that boundary, and the agent
// uses it to select a branch of a fixed `case`, never to build a command. The
// zod enum here is convenience; the agent's allowlist is the actual boundary.
adminRouter.post(
  '/maintenance',
  validate(
    'json',
    z.object({
      action: z.enum(MAINTENANCE_ACTIONS),
      /** Restore only: the exact bundle filename. Required, and matched to a
          strict pattern in the service — a restore REPLACES the entire
          database, so it must never be something a stray click can trigger.
          Naming the bundle is the confirmation. */
      file: z.string().max(128).optional(),
    }),
  ),
  async (c) => {
    const userId = requireUserId(c);
    const { action, file } = c.req.valid('json');
    const { requestMaintenance } = await import('../services/backupSnapshots');
    const result = await requestMaintenance(action, userId, file);
    if (!result.queued) throw errors.badRequest(result.reason ?? 'could not queue the job');
    // Running a backup or an update is a staff action against the whole
    // instance; it belongs in the same log as bans and peeks.
    await auditStaff(c, 'staff_observe', `Queued host maintenance: ${action}`);
    return c.json({ queued: true, action });
  },
);

adminRouter.post('/backup/restore', async (c) => {
  const userId = requireUserId(c);
  // The bundle can be large (many guilds, embedded images); read it raw and
  // let the service validate the envelope + each guild backup.
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw errors.badRequest('Request body must be a JSON instance backup');
  }
  // It can be on its way for minutes, and they may be no admin any more.
  await requireAdmin(c, async () => {});
  const { importInstance } = await import('../services/instanceBackup');
  const result = await importInstance(userId, body);
  return c.json(result);
});

// ───────────────────────────────────────────────────────────────────────────
// GET /admin/users — paginated user list with optional search
// ───────────────────────────────────────────────────────────────────────────
//
// Search: case-insensitive partial match on username OR display name
// OR email. Returns admins-and-banned-included by default; filter via
// query params if needed. Hard-capped at 50 per page; client cursors
// via `before` (a user id — lower ids are older accounts).

const listUsersQuery = z.object({
  q: z.string().max(100).optional(),
  before: snowflakeSchema.optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
  /** Filter to banned users only. Useful for moderation review. */
  bannedOnly: queryBooleanSchema.optional(),
});

adminRouter.get('/users', validate('query', listUsersQuery), async (c) => {
  const q = c.req.valid('query');
  const conds = [isNull(schema.users.deletedAt)];
  if (q.before) conds.push(sql`${schema.users.id} < ${BigInt(q.before)}`);
  if (q.bannedOnly) conds.push(isNotNull(schema.users.bannedAt));
  // Moderators don't get account info (email, DOB) — user decision
  // 2026-09-27. That also means no matching BY email: a hit would reveal
  // which account an address belongs to.
  const isAdmin = staffIsAdmin(c);
  if (q.q && q.q.trim().length > 0) {
    const pattern = `%${likeLiteral(q.q.trim())}%`;
    conds.push(
      isAdmin
        ? or(
            ilike(schema.users.username, pattern),
            ilike(schema.users.displayName, pattern),
            ilike(schema.users.email, pattern),
          )!
        : or(ilike(schema.users.username, pattern), ilike(schema.users.displayName, pattern))!,
    );
  }

  const rows = await db
    .select({
      id: schema.users.id,
      username: schema.users.username,
      displayName: schema.users.displayName,
      email: schema.users.email,
      avatarUrl: schema.users.avatarUrl,
      isAdmin: schema.users.isAdmin,
      isModerator: schema.users.isModerator,
      dateOfBirth: schema.users.dateOfBirth,
      bannedAt: schema.users.bannedAt,
      bannedUntil: schema.users.bannedUntil,
      mutedAt: schema.users.mutedAt,
      mutedUntil: schema.users.mutedUntil,
      createdAt: schema.users.createdAt,
    })
    .from(schema.users)
    .where(and(...conds))
    .orderBy(desc(schema.users.id))
    .limit(q.limit ?? 25);

  // "Last online" — most recent session activity per user.
  // sessions.lastUsedAt is notNull/defaultNow and bumped on token
  // use/refresh, so MAX(lastUsedAt) is a reliable last-active proxy.
  // Done as a separate aggregate query (with an explicit alias) rather
  // than a correlated subquery, which didn't map back reliably.
  const seenMap = new Map<string, string>();
  const ids = rows.map((r) => r.id);
  if (ids.length > 0) {
    const seen = await db
      .select({
        userId: schema.sessions.userId,
        last: sql<string>`MAX(${schema.sessions.lastUsedAt})`.as('last'),
      })
      .from(schema.sessions)
      .where(inArray(schema.sessions.userId, ids))
      .groupBy(schema.sessions.userId);
    for (const s of seen) {
      if (s.last) seenMap.set(s.userId.toString(), new Date(s.last).toISOString());
    }
  }

  // Perk tiers for the page (own rows only — inherited/family
  // pass-down is a read-time entitlement, not an admin-managed row).
  const subMap = new Map<string, { tier: string; expiresAt: string | null }>();
  if (ids.length > 0) {
    const subRows = await db
      .select()
      .from(schema.subscriptions)
      .where(inArray(schema.subscriptions.userId, ids));
    const now = Date.now();
    for (const s of subRows) {
      if (s.expiresAt && s.expiresAt.getTime() <= now) continue; // expired → not a member
      subMap.set(s.userId.toString(), {
        tier: s.tier,
        expiresAt: s.expiresAt?.toISOString() ?? null,
      });
    }
  }

  return c.json({
    users: rows.map((r) => ({
      id: r.id.toString(),
      username: r.username,
      displayName: r.displayName,
      email: isAdmin ? r.email : null,
      avatarUrl: r.avatarUrl,
      isAdmin: r.isAdmin,
      isModerator: r.isModerator,
      dateOfBirth: isAdmin ? (r.dateOfBirth ?? null) : null,
      bannedAt: r.bannedAt?.toISOString() ?? null,
      bannedUntil: r.bannedUntil?.toISOString() ?? null,
      mutedAt: r.mutedAt?.toISOString() ?? null,
      mutedUntil: r.mutedUntil?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
      lastSeenAt: seenMap.get(r.id.toString()) ?? null,
      subscriptionTier: subMap.get(r.id.toString())?.tier ?? null,
      subscriptionExpiresAt: subMap.get(r.id.toString())?.expiresAt ?? null,
    })),
  });
});

// ───────────────────────────────────────────────────────────────────────────
// POST /admin/users/:id/ban  + /unban  — soft-ban toggle
// ───────────────────────────────────────────────────────────────────────────
//
// Ban sets banned_at and revokes all sessions for an immediate boot.
// Unban clears banned_at; the user can sign in again on their next
// auth attempt.
//
// Self-protection: an admin can't ban themselves (would lock the
// instance if it's the only admin). Other admins CAN ban each other
// — by design; if you've trusted two admins, they can co-moderate.

const userIdParam = z.object({ id: snowflakeSchema });

const banBody = z.object({ duration: z.enum(['1m', '3m', '6m', 'perm']).optional() });

adminRouter.post(
  '/users/:id/ban',
  validate('param', userIdParam),
  validate('json', banBody),
  async (c) => {
  const selfId = requireUserId(c);
  const targetId = BigInt(c.req.valid('param').id);
  if (targetId === selfId) {
    throw errors.badRequest('You cannot ban yourself');
  }
  await assertModCanTouch(c, targetId);
  // Duration: 1/3/6 months or permanent (default). banExpiryFor returns null
  // for 'perm'. Covers text AND voice — sessions revoked + voice evicted below.
  const duration = c.req.valid('json').duration ?? 'perm';
  const bannedUntil = banExpiryFor(duration);
  await whileStaff(c, targetId, (tx) =>
    tx
      .update(schema.users)
      .set({ bannedAt: new Date(), bannedUntil, updatedAt: new Date() })
      .where(and(eq(schema.users.id, targetId), isNull(schema.users.deletedAt))),
  );
  await auditStaff(
    c,
    'staff_ban',
    duration === 'perm'
      ? 'Banned account (permanent)'
      : `Banned account (${duration}, until ${bannedUntil?.toISOString()})`,
    { userId: targetId },
  );
  // Force immediate logout across all devices. Token-level revocation
  // is up to 15 min lagged for currently-issued access tokens; this
  // additionally prevents refresh, so the lag is the worst case for
  // REST requests. Their push registrations go with the sessions.
  await revokeAllUserSessions(targetId);
  // Force-close every open gateway connection for this user so they
  // can't keep reading messages on the still-open WebSocket with a
  // not-yet-expired access token. This fans out ACROSS NODES: the
  // gateway only re-checks ban state at IDENTIFY/RESUME, so a socket
  // held by another replica would otherwise keep receiving live
  // dispatches until it drops. Each connection's own close handler
  // fires onUserFullyDisconnected, whose presence recompute sets
  // users.status='offline' and broadcasts presence — same path as the
  // disconnect-beacon endpoint uses. We DON'T need to manually
  // broadcast presence here; the close cascade handles it.
  // Before their calls end: that waits for the voice server.
  dispatch.forceDisconnectUser(targetId);
  // Their pending scheduled messages are left queued on purpose: the
  // worker's fire-time gates refuse a banned author (isCurrentlyBanned), so
  // rows due during the ban fail with a visible lastError, and rows due after
  // a timed ban lifts still post, as a live send would then. Deleting them
  // here would also destroy those. (Account deletion does delete them.)

  // Voice eviction. Instance ban is more sweeping than the guild-level
  // ban handled in routes/guilds.ts (fix #20), so the unscoped variant
  // (evictFromAllVoice) is what we want — kick from whatever voice
  // channel they happen to be in across every guild. If they weren't
  // in voice, this is a no-op. The LiveKit RemoveParticipant call is
  // best-effort inside the helper so a SFU outage doesn't prevent
  // the ban from landing.
  // Their bots go along: with the owner banned they can't act any more.
  await voice.silencePersonAndBots(targetId);

  return c.json({ ok: true });
  },
);

adminRouter.post('/users/:id/unban', validate('param', userIdParam), async (c) => {
  const targetId = BigInt(c.req.valid('param').id);
  await assertModCanTouch(c, targetId);
  await db
    .update(schema.users)
    .set({ bannedAt: null, bannedUntil: null, updatedAt: new Date() })
    .where(and(eq(schema.users.id, targetId), isNull(schema.users.deletedAt)));
  await auditStaff(c, 'staff_unban', 'Unbanned account', { userId: targetId });
  return c.json({ ok: true });
});

// ───────────────────────────────────────────────────────────────────────────
// DELETE /admin/users/:id — permanently delete an account
// ───────────────────────────────────────────────────────────────────────────
//
// Hard-deletes the user row; FK cascades remove their dependent data,
// same path as the inactivity sweep. Distinct from ban (which only
// disables). Guards:
//   - can't delete yourself (would risk locking out the instance)
//   - can't delete the owner of an ACTIVE guild — guilds.owner_id is ON
//     DELETE RESTRICT, so the delete would fail anyway; we detect it first
//     and return a clear message telling the operator to transfer or
//     delete those guilds. Servers the user already soft-deleted don't
//     count (they're purged first, below).
// Sessions are revoked and live gateway sockets closed before the row
// goes, so the account can't keep operating mid-delete.

adminRouter.delete('/users/:id', validate('param', userIdParam), async (c) => {
  const selfId = requireUserId(c);
  const targetId = BigInt(c.req.valid('param').id);
  if (targetId === selfId) {
    throw errors.badRequest('You cannot delete your own account from here');
  }

  // Guild-owner check — clearer than surfacing a raw FK violation.
  // Only ACTIVE (non-soft-deleted) guilds block deletion: a server the user
  // already deleted is gone from their perspective and shouldn't trap their
  // account. Soft-deleted guilds still hold an owner_id row, though, and
  // guilds.owner_id is ON DELETE RESTRICT — so we hard-delete those orphaned
  // rows below before removing the user, or the delete would FK-fail.
  const ownedActive = await db
    .select({ id: schema.guilds.id })
    .from(schema.guilds)
    .where(and(eq(schema.guilds.ownerId, targetId), isNull(schema.guilds.deletedAt)))
    .limit(1);
  if (ownedActive.length > 0) {
    throw errors.badRequest(
      'This user owns one or more servers. Transfer or delete those servers first.',
    );
  }

  // The account's name is needed for the audit line below, and after the purge
  // the row is a tombstone — read it while it still says something.
  const [target] = await db
    .select({ username: schema.users.username })
    .from(schema.users)
    .where(eq(schema.users.id, targetId))
    .limit(1);
  if (!target) throw errors.notFound('User');
  // Banned until they are gone, which takes a while. If something goes wrong,
  // they stay out until somebody deletes them once more.
  await whileStaff(c, targetId, (tx) =>
    tx
      .update(schema.users)
      .set({ isAdmin: false, isModerator: false, bannedAt: new Date(), bannedUntil: null })
      .where(eq(schema.users.id, targetId)),
  );

  const { purgeAccount, purgeFlaggedGuilds } = await import('../services/purge');
  await purgeFlaggedGuilds(targetId);

  // Boot them before the row disappears.
  await revokeAllUserSessions(targetId);
  dispatch.forceDisconnectUser(targetId);

  // Before the purge takes their voice row, and once more after it: until
  // then the token of a bot that wants back in still works.
  await voice.silencePersonAndBots(targetId);

  // Same semantics as the self-serve path: server content and account data go,
  // DM history stays under the old name, the row becomes a tombstone.
  await purgeAccount(targetId);
  await voice.silencePersonAndBots(targetId);

  // The tombstone still carries the id, so unlike before, the event can point
  // at it — a moderator reading this later can follow it to the DM history
  // that remains.
  await auditStaff(
    c,
    'staff_user_delete',
    `Deleted account @${target.username} (${targetId})`,
    { userId: targetId },
  );
  return c.json({ deleted: true });
});

// ───────────────────────────────────────────────────────────────────────────
// POST /admin/users/:id/role — set instance role (admin-only)
// ───────────────────────────────────────────────────────────────────────────
// Three-state: administrator | moderator | none. The two flags are mutually
// exclusive — promoting to one clears the other. Moderators can't reach this
// endpoint at all (not on the allowlist), so only admins hand out roles.

const setRoleBody = z.object({ role: z.enum(['administrator', 'moderator', 'none']) });

adminRouter.post(
  '/users/:id/role',
  validate('param', userIdParam),
  validate('json', setRoleBody),
  async (c) => {
    const selfId = requireUserId(c);
    const targetId = BigInt(c.req.valid('param').id);
    const { role } = c.req.valid('json');
    if (targetId === selfId && role !== 'administrator') {
      throw errors.badRequest('You cannot demote yourself');
    }
    await whileStaff(c, targetId, (tx) =>
      tx
        .update(schema.users)
        .set({
          isAdmin: role === 'administrator',
          isModerator: role === 'moderator',
          updatedAt: new Date(),
        })
        .where(and(eq(schema.users.id, targetId), isNull(schema.users.deletedAt))),
    );
    await auditStaff(c, 'staff_role_change', `Set instance role to ${role}`, {
      userId: targetId,
    });
    return c.json({ ok: true });
  },
);

// ───────────────────────────────────────────────────────────────────────────
// POST /admin/users/:id/reset-dob-lock — allow the user one more DOB change
// ───────────────────────────────────────────────────────────────────────────
// Unlocks a user's date of birth so they can self-correct it once more (it
// re-locks after they do). Used when someone entered a wrong age at signup, or
// to re-open a legacy account's one-time correction.
adminRouter.post('/users/:id/reset-dob-lock', validate('param', userIdParam), async (c) => {
  const targetId = BigInt(c.req.valid('param').id);
  // A moderator can't clear a fellow-staff account's DOB lock (mirrors the
  // ban/unban/logout guard — moderators may not act on admins/moderators).
  await assertModCanTouch(c, targetId);
  await db
    .update(schema.users)
    .set({ dobLocked: false, updatedAt: new Date() })
    .where(and(eq(schema.users.id, targetId), isNull(schema.users.deletedAt)));
  await auditStaff(c, 'staff_dob_reset', 'Unlocked date of birth for one change', {
    userId: targetId,
  });
  return c.json({ ok: true });
});

// ───────────────────────────────────────────────────────────────────────────
// Account Info (Admin → Users → an account)
// ───────────────────────────────────────────────────────────────────────────
//
// One page per account, replacing the Users tab's row of inline buttons.
//
// WHO GETS WHAT (user-decided 2026-09-27):
//   admins      everything below
//   moderators  mute / unmute and notes ONLY — plus the ban, sign-out and DOB
//               unlock they already had. They do NOT get the info payload
//               (email, DOB, sessions…) or contacts. Enforced by
//               MODERATOR_ALLOWED: the info, contacts and edit endpoints
//               simply aren't on it, so they're admin-only by construction.
//
// AUDIT PRIVACY: moderators can read the staff audit log, so entries for an
// email or DOB change record THAT it changed, never the value. Usernames are
// public, so a rename logs old → new.

/** Resolve a live (not deleted) account or 404. */
async function loadTargetUser(targetId: bigint) {
  const [u] = await db
    .select()
    .from(schema.users)
    .where(and(eq(schema.users.id, targetId), isNull(schema.users.deletedAt)))
    .limit(1);
  if (!u) throw errors.notFound('User');
  return u;
}

// GET /admin/users/:id — the full account record (ADMIN ONLY).
adminRouter.get('/users/:id', validate('param', userIdParam), async (c) => {
  const targetId = BigInt(c.req.valid('param').id);
  const u = await loadTargetUser(targetId);
  const { isCurrentlyMuted } = await import('../services/instanceMutes');
  const { isMinorDob } = await import('../lib/age');

  const [[lastSeen], [sessionCount], [guildCount], [friendCount], [sub]] = await Promise.all([
    db
      .select({ last: sql<string | null>`MAX(${schema.sessions.lastUsedAt})` })
      .from(schema.sessions)
      .where(eq(schema.sessions.userId, targetId)),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.sessions)
      .where(and(eq(schema.sessions.userId, targetId), isNull(schema.sessions.revokedAt), gt(schema.sessions.expiresAt, sql`NOW()`))),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.guildMembers)
      .where(eq(schema.guildMembers.userId, targetId)),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.relationships)
      .where(and(eq(schema.relationships.userId, targetId), eq(schema.relationships.type, 'friend'))),
    db
      .select()
      .from(schema.subscriptions)
      .where(eq(schema.subscriptions.userId, targetId))
      .limit(1),
  ]);
  const subActive = sub && (!sub.expiresAt || sub.expiresAt.getTime() > Date.now());

  return c.json({
    account: {
      id: u.id.toString(),
      username: u.username,
      displayName: u.displayName,
      email: u.email,
      emailVerified: u.emailVerified,
      avatarUrl: u.avatarUrl,
      bannerUrl: u.bannerUrl,
      bio: u.bio,
      dateOfBirth: u.dateOfBirth ?? null,
      dobLocked: u.dobLocked,
      isMinor: isMinorDob(u.dateOfBirth),
      isAdmin: u.isAdmin,
      isModerator: u.isModerator,
      isBot: u.isBot,
      twoFactorEnabled: u.totpEnabled,
      createdAt: u.createdAt.toISOString(),
      usernameChangedAt: u.usernameChangedAt?.toISOString() ?? null,
      lastSeenAt: lastSeen?.last ? new Date(lastSeen.last).toISOString() : null,
      banned: isCurrentlyBanned(u),
      bannedAt: u.bannedAt?.toISOString() ?? null,
      bannedUntil: u.bannedUntil?.toISOString() ?? null,
      muted: isCurrentlyMuted(u),
      mutedAt: u.mutedAt?.toISOString() ?? null,
      mutedUntil: u.mutedUntil?.toISOString() ?? null,
      subscriptionTier: subActive ? sub.tier : null,
      subscriptionExpiresAt: subActive ? (sub.expiresAt?.toISOString() ?? null) : null,
      activeSessions: sessionCount?.n ?? 0,
      guildCount: guildCount?.n ?? 0,
      friendCount: friendCount?.n ?? 0,
    },
  });
});

// GET /admin/users/:id/contacts — friends, requests, blocks, DM partners
// (ADMIN ONLY). Names only; never message content. Audited, like peek: it's a
// look into someone's social graph, and that should leave a trace.
adminRouter.get('/users/:id/contacts', validate('param', userIdParam), async (c) => {
  const targetId = BigInt(c.req.valid('param').id);
  await loadTargetUser(targetId);

  const person = {
    id: schema.users.id,
    username: schema.users.username,
    displayName: schema.users.displayName,
    avatarUrl: schema.users.avatarUrl,
  };
  const rels = await db
    .select({ ...person, type: schema.relationships.type, since: schema.relationships.createdAt })
    .from(schema.relationships)
    .innerJoin(schema.users, eq(schema.users.id, schema.relationships.targetId))
    .where(eq(schema.relationships.userId, targetId))
    .orderBy(desc(schema.relationships.createdAt), desc(schema.relationships.targetId));

  // 1:1 DM partners: the OTHER recipient of every 'dm' channel this account is in.
  const peerRecipients = alias(schema.dmRecipients, 'peer_recipients');
  const dmPartners = await db
    .selectDistinct({ ...person, since: schema.dmRecipients.joinedAt })
    .from(schema.dmRecipients)
    .innerJoin(schema.channels, eq(schema.channels.id, schema.dmRecipients.channelId))
    .innerJoin(
      peerRecipients,
      and(
        eq(peerRecipients.channelId, schema.dmRecipients.channelId),
        sql`${peerRecipients.userId} <> ${targetId}`,
      ),
    )
    .innerJoin(schema.users, eq(schema.users.id, peerRecipients.userId))
    .where(and(eq(schema.dmRecipients.userId, targetId), eq(schema.channels.type, 'dm')))
    .orderBy(desc(schema.dmRecipients.joinedAt), desc(schema.users.id));

  const toPerson = (r: {
    id: bigint;
    username: string;
    displayName: string;
    avatarUrl: string | null;
    since: Date;
  }) => ({
    id: r.id.toString(),
    username: r.username,
    displayName: r.displayName,
    avatarUrl: r.avatarUrl,
    since: r.since.toISOString(),
  });
  const ofType = (t: string) => rels.filter((r) => r.type === t).map(toPerson);

  await auditStaff(c, 'staff_view_contacts', 'Viewed contacts', { userId: targetId });
  return c.json({
    friends: ofType('friend'),
    incomingRequests: ofType('incoming_request'),
    outgoingRequests: ofType('outgoing_request'),
    blocked: ofType('blocked'),
    dmPartners: dmPartners.map(toPerson),
  });
});

// PATCH /admin/users/:id/username (ADMIN ONLY). Same format rules as a self
// rename, but no password and no cooldown — and it does NOT stamp
// usernameChangedAt, so a staff fix doesn't use up the account's own 90-day
// allowance.
adminRouter.patch(
  '/users/:id/username',
  validate('param', userIdParam),
  validate('json', z.object({ username: usernameSchema })),
  async (c) => {
    const targetId = BigInt(c.req.valid('param').id);
    const { username } = c.req.valid('json');
    const u = await loadTargetUser(targetId);
    if (u.username === username) throw errors.badRequest('That is already their username.');
    let updated: typeof schema.users.$inferSelect | undefined;
    try {
      [updated] = await db
        .update(schema.users)
        .set({ username, updatedAt: new Date() })
        .where(and(eq(schema.users.id, targetId), isNull(schema.users.deletedAt)))
        .returning();
    } catch (e) {
      if (isUniqueViolation(e)) throw errors.badRequest('That username is taken.');
      throw e;
    }
    if (!updated) throw errors.notFound('User');
    await announceProfile(updated);
    await auditStaff(c, 'staff_username_change', `Changed username @${u.username} → @${username}`, {
      userId: targetId,
    });
    return c.json({ ok: true, username });
  },
);

// PATCH /admin/users/:id/email (ADMIN ONLY). Set directly and marked verified
// and proven (users.email_proven_at): staff vouch for the address, acting on
// the owner's request, usually because the old address is lost,
// so a verification round-trip to the old address would defeat the point. The
// OLD address always gets a notice: an unrequested change is what a takeover
// looks like, and it's the one party who'd know.
adminRouter.patch(
  '/users/:id/email',
  validate('param', userIdParam),
  validate('json', z.object({ email: newEmailSchema })),
  async (c) => {
    const targetId = BigInt(c.req.valid('param').id);
    const { email } = c.req.valid('json');
    const u = await loadTargetUser(targetId);
    if (u.email === email) throw errors.badRequest('That is already their email.');
    // What belonged to the old address goes with it, in the same transaction:
    // reset links its inbox still holds and any pending change someone else
    // asked for (voidMailedLinks), and the guardian invites children sent it,
    // or their Family view would show the new one (dropGuardianInvitesTo).
    const { voidMailedLinks } = await import('../services/accountChanges');
    const { dropGuardianInvitesTo } = await import('../services/supervision');
    try {
      await db.transaction(async (tx) => {
        const moved = await tx
          .update(schema.users)
          .set({ email, emailVerified: true, emailProvenAt: new Date(), updatedAt: new Date() })
          .where(and(eq(schema.users.id, targetId), isNull(schema.users.deletedAt)))
          .returning({ id: schema.users.id });
        // Deleted while this waited: its address is a tombstone now.
        if (moved.length === 0) throw errors.notFound('User');
        await voidMailedLinks(tx, targetId);
        await dropGuardianInvitesTo(tx, targetId);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw errors.badRequest('That email is already in use.');
      throw e;
    }
    const { isEmailConfigured, mailErrorForLog, sendEmailChangedByStaffNotice } =
      await import('../services/email');
    let oldAddressNotified = false;
    if (isEmailConfigured()) {
      try {
        await sendEmailChangedByStaffNotice({ to: u.email, newEmail: email });
        oldAddressNotified = true;
      } catch (err) {
        // The error's kind only: an SMTP error message can quote the address.
        log.warn('email change notice to the old address failed', mailErrorForLog(err));
      }
    }
    // No addresses in the audit row — moderators can read the log.
    await auditStaff(c, 'staff_email_change', 'Changed email address', { userId: targetId });
    return c.json({ ok: true, oldAddressNotified });
  },
);

// PATCH /admin/users/:id/date-of-birth (ADMIN ONLY). Same 13+ validator as the
// self change; re-locks the DOB. Moving an account across 18 (or into 13–17)
// changes its supervision, so every connected device is told immediately.
adminRouter.patch(
  '/users/:id/date-of-birth',
  validate('param', userIdParam),
  validate('json', z.object({ dateOfBirth: dateOfBirthSchema })),
  async (c) => {
    const targetId = BigInt(c.req.valid('param').id);
    const { dateOfBirth } = c.req.valid('json');
    await loadTargetUser(targetId);
    const set = await db
      .update(schema.users)
      .set({ dateOfBirth, dobLocked: true, updatedAt: new Date() })
      .where(and(eq(schema.users.id, targetId), isNull(schema.users.deletedAt)))
      .returning({ id: schema.users.id });
    if (set.length === 0) throw errors.notFound('User');
    const supervision = await import('../services/supervision');
    await supervision.notifySupervisionChanged(targetId);
    // No value in the audit row — moderators can read the log.
    await auditStaff(c, 'staff_dob_set', 'Set date of birth', { userId: targetId });
    return c.json({ ok: true });
  },
);

// POST /admin/users/:id/password-reset (ADMIN ONLY). Emails the owner the
// standard reset link and signs them out everywhere. Staff never see the link
// or choose the password (user decision 2026-09-27).
adminRouter.post('/users/:id/password-reset', validate('param', userIdParam), async (c) => {
  const targetId = BigInt(c.req.valid('param').id);
  const u = await loadTargetUser(targetId);
  const { isEmailConfigured, mailErrorForLog } = await import('../services/email');
  if (!isEmailConfigured()) {
    throw errors.serviceUnavailable(
      'Email is not configured on this server, so a reset link cannot be sent.',
    );
  }
  // First, or a change an intruder asked for could be confirmed while the
  // link is being mailed, and void it. Signing out cancels them again.
  const { cancelEmailChangesOf } = await import('../services/accountChanges');
  await cancelEmailChangesOf(targetId);
  const { issuePasswordReset } = await import('../services/passwordReset');
  try {
    await issuePasswordReset({ id: u.id, email: u.email });
  } catch (err) {
    // The mail server's refusal quotes the address.
    log.warn('staff password reset send failed', mailErrorForLog(err));
    throw errors.internal('Could not send the reset email');
  }
  await revokeAllUserSessions(targetId);
  dispatch.forceDisconnectUser(targetId);
  await auditStaff(c, 'staff_password_reset', 'Sent password reset and signed out', {
    userId: targetId,
  });
  return c.json({ ok: true });
});

// POST /admin/users/:id/mute + /unmute (ADMINS AND MODERATORS). Can still sign
// in and read; can't post, react, vote, poke or talk. Muting drops them out of
// any call so their next voice token is the listen-only one.
const muteBody = z.object({ duration: z.enum(['1h', '1d', '1w', 'perm']) });

adminRouter.post(
  '/users/:id/mute',
  validate('param', userIdParam),
  validate('json', muteBody),
  async (c) => {
    const selfId = requireUserId(c);
    const targetId = BigInt(c.req.valid('param').id);
    if (targetId === selfId) throw errors.badRequest('You cannot mute yourself');
    await assertModCanTouch(c, targetId);
    await loadTargetUser(targetId);
    const { muteExpiryFor } = await import('../services/instanceMutes');
    const { duration } = c.req.valid('json');
    const mutedUntil = muteExpiryFor(duration);
    const muted = await db
      .update(schema.users)
      .set({ mutedAt: new Date(), mutedUntil, updatedAt: new Date() })
      .where(and(eq(schema.users.id, targetId), isNull(schema.users.deletedAt)))
      .returning({ id: schema.users.id });
    if (muted.length === 0) throw errors.notFound('User');

    await voice.silencePersonAndBots(targetId);
    const label = { '1h': '1 hour', '1d': '1 day', '1w': '1 week', perm: 'permanently' }[duration];
    await auditStaff(c, 'staff_mute', `Muted ${label}`, { userId: targetId });
    return c.json({ ok: true, mutedUntil: mutedUntil?.toISOString() ?? null });
  },
);

adminRouter.post('/users/:id/unmute', validate('param', userIdParam), async (c) => {
  const targetId = BigInt(c.req.valid('param').id);
  await assertModCanTouch(c, targetId);
  await db
    .update(schema.users)
    .set({ mutedAt: null, mutedUntil: null, updatedAt: new Date() })
    .where(and(eq(schema.users.id, targetId), isNull(schema.users.deletedAt)));
  await auditStaff(c, 'staff_unmute', 'Unmuted account', { userId: targetId });
  return c.json({ ok: true });
});

// Staff notes (ADMINS AND MODERATORS). A moderator can't read or write notes on
// a staff account (same rule as ban), and may delete only their own notes.
const noteIdParam = z.object({
  id: snowflakeSchema,
  noteId: snowflakeSchema,
});
const noteBody = z.object({ body: z.string().trim().min(1).max(2000) });

adminRouter.get('/users/:id/notes', validate('param', userIdParam), async (c) => {
  const targetId = BigInt(c.req.valid('param').id);
  await assertModCanTouch(c, targetId);
  const authors = alias(schema.users, 'note_authors');
  const rows = await db
    .select({
      id: schema.staffNotes.id,
      body: schema.staffNotes.body,
      createdAt: schema.staffNotes.createdAt,
      authorId: authors.id,
      authorUsername: authors.username,
      authorDisplayName: authors.displayName,
    })
    .from(schema.staffNotes)
    .leftJoin(authors, eq(authors.id, schema.staffNotes.authorId))
    .where(eq(schema.staffNotes.userId, targetId))
    .orderBy(desc(schema.staffNotes.createdAt), desc(schema.staffNotes.id))
    .limit(200);
  return c.json({
    notes: rows.map((r) => ({
      id: r.id.toString(),
      body: r.body,
      createdAt: r.createdAt.toISOString(),
      author: r.authorId
        ? {
            id: r.authorId.toString(),
            username: r.authorUsername!,
            displayName: r.authorDisplayName!,
          }
        : null,
    })),
  });
});

adminRouter.post(
  '/users/:id/notes',
  validate('param', userIdParam),
  validate('json', noteBody),
  async (c) => {
    const authorId = requireUserId(c);
    const targetId = BigInt(c.req.valid('param').id);
    await assertModCanTouch(c, targetId);
    await loadTargetUser(targetId);
    const id = nextSnowflake();
    const { body } = c.req.valid('json');
    const [row] = await db
      .insert(schema.staffNotes)
      .values({ id, userId: targetId, authorId, body })
      .returning();
    // The note's text stays out of the audit row — the notes list is the
    // record; the log only says one was added.
    await auditStaff(c, 'staff_note', 'Added a staff note', { userId: targetId });
    return c.json({ ok: true, note: { id: id.toString(), body, createdAt: row!.createdAt.toISOString() } });
  },
);

adminRouter.delete('/users/:id/notes/:noteId', validate('param', noteIdParam), async (c) => {
  const selfId = requireUserId(c);
  const targetId = BigInt(c.req.valid('param').id);
  const noteId = BigInt(c.req.valid('param').noteId);
  await assertModCanTouch(c, targetId);
  const [note] = await db
    .select({ authorId: schema.staffNotes.authorId })
    .from(schema.staffNotes)
    .where(and(eq(schema.staffNotes.id, noteId), eq(schema.staffNotes.userId, targetId)))
    .limit(1);
  if (!note) throw errors.notFound('Note');
  if (!staffIsAdmin(c) && note.authorId !== selfId) {
    throw errors.forbidden('Moderators can only delete their own notes');
  }
  await db.delete(schema.staffNotes).where(eq(schema.staffNotes.id, noteId));
  await auditStaff(c, 'staff_note', 'Deleted a staff note', { userId: targetId });
  return c.json({ ok: true });
});

// ───────────────────────────────────────────────────────────────────────────
// Perk tiers — admin give / remove
// ───────────────────────────────────────────────────────────────────────────
// Give: grant (or re-grant — overwrite) a tier for 1/3/6 months or forever.
// Remove: drop the tier. Cosmetics are free, so nothing else is cleared. A
// supervising parent's tier still passes down to their children regardless
// of the child's own row.
const giftSubscriptionBody = z.object({
  tier: z.enum(['scout', 'guardian', 'legend']),
  duration: z.enum(['1m', '3m', '6m', 'forever']),
});

adminRouter.post(
  '/users/:id/subscription',
  validate('param', userIdParam),
  validate('json', giftSubscriptionBody),
  async (c) => {
    const selfId = requireUserId(c);
    const targetId = BigInt(c.req.valid('param').id);
    const { tier, duration } = c.req.valid('json');
    // Gifting is admin-only (not in MODERATOR_ALLOWED), so only admins reach
    // here — no duration cap. assertModCanTouch stays as defense-in-depth in
    // case the allowlist is ever widened to admit moderators again.
    await assertModCanTouch(c, targetId);
    const subs = await import('../services/subscriptions');
    const row = await subs.giftSubscription(selfId, targetId, tier, duration);
    await auditStaff(c, 'staff_gift', `Gave ${tier} perk tier (${duration})`, {
      userId: targetId,
    });
    return c.json({
      ok: true,
      subscription: { tier: row.tier, expiresAt: row.expiresAt?.toISOString() ?? null },
    });
  },
);

adminRouter.delete('/users/:id/subscription', validate('param', userIdParam), async (c) => {
  const targetId = BigInt(c.req.valid('param').id);
  const subs = await import('../services/subscriptions');
  await subs.removeSubscription(targetId);
  await auditStaff(c, 'staff_membership_reset', 'Removed perk tier', {
    userId: targetId,
  });
  return c.json({ ok: true });
});

// ───────────────────────────────────────────────────────────────────────────
// PUT /admin/monetization — what each perk tier unlocks
// ───────────────────────────────────────────────────────────────────────────
// ADMIN ONLY: deliberately NOT on the moderator allowlist (fail-safe default)
// — retuning the instance's perks is an operator decision, and a moderator
// must not be able to change the caps/gates. Accepts a full or partial
// config; only the provided leaves are written. The read side for clients is
// GET /api/v1/instance/monetization (any authed user). The route keeps its
// old name so older apps keep reading it; there are no payments behind it.
const monetizeTier = z.enum(['none', 'scout', 'guardian', 'legend']);
const qualityMatrixBody = z
  .object({
    p1080: monetizeTier.optional(),
    k2: monetizeTier.optional(),
    k4: monetizeTier.optional(),
  })
  .strict();
const streamMatrixBody = qualityMatrixBody.extend({ fps60: monetizeTier.optional() }).strict();
const putMonetizationBody = z.object({
  config: z
    .object({
      stream: streamMatrixBody.optional(),
      camera: qualityMatrixBody.optional(),
      // Accepted and IGNORED: cosmetics are always free, but older iOS and
      // Android builds still send the whole config back on save.
      appearance: monetizeTier.optional(),
      // Integer MB caps; null clears the override back to the env default.
      // The env MAX_UPLOAD_SIZE_MB remains the hard ceiling regardless.
      uploadCapsMb: z
        .object({
          free: z.number().int().min(1).max(10_000).nullable().optional(),
          scout: z.number().int().min(1).max(10_000).nullable().optional(),
          guardian: z.number().int().min(1).max(10_000).nullable().optional(),
          legend: z.number().int().min(1).max(10_000).nullable().optional(),
        })
        .strict()
        .optional(),
    })
    .strict(),
});

adminRouter.put('/monetization', validate('json', putMonetizationBody), async (c) => {
  const { appearance: _ignored, ...patch } = c.req.valid('json').config;
  await mustStillBeAdmin(c);
  const monetization = await import('../services/monetization');
  const changedKeys = await monetization.saveConfig(patch);
  await auditStaff(
    c,
    'staff_monetization',
    `Updated perk settings (${changedKeys.length ? changedKeys.join(', ') : 'no changes'})`,
  );
  const config = await monetization.readConfig();
  return c.json({ config });
});

// ───────────────────────────────────────────────────────────────────────────
// GET /admin/guilds — all guilds with member counts
// ───────────────────────────────────────────────────────────────────────────

const listGuildsQuery = z.object({
  q: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

/**
 * ADMIN ONLY — a user's 1:1 DM correspondents, with friend status and how many
 * messages that conversation holds.
 *
 * Deliberately NOT on MODERATOR_ALLOWED. The allowlist is fail-safe (anything
 * unlisted is admin-only), so this is admin-gated by construction — but say it
 * out loud, because the capability is "see who this person privately messages",
 * which is well outside a moderator's chartered scope and is exactly the kind of
 * endpoint someone might later "fix" by adding to the list. Don't.
 *
 * NEVER returns message content — counts, identity and friend status only. Most
 * DMs here are E2EE and the server could not read them anyway; there is no code
 * path in this handler that touches message bodies.
 *
 * Cost: four bounded queries regardless of how many conversations the user has —
 * their DM channel ids, the other participant of each, one grouped COUNT over
 * `messages_channel_time_idx`, and one friend lookup. No per-conversation query.
 * Capped at MAX_DM_PEERS channels, ordered by most recent activity, so a user
 * with thousands of DMs cannot turn this into a table scan.
 */
const MAX_DM_PEERS = 200;

adminRouter.get(
  '/users/:id/dm-peers',
  validate('param', userIdParam),
  async (c) => {
    const targetId = BigInt(c.req.valid('param').id);

    // 1. The user's 1:1 DM channels (group DMs excluded — "who do they talk to"
    //    is a pairwise question, and a group's members are not correspondents).
    const myChannels = await db
      .select({ channelId: schema.dmRecipients.channelId })
      .from(schema.dmRecipients)
      .innerJoin(schema.channels, eq(schema.channels.id, schema.dmRecipients.channelId))
      .where(and(eq(schema.dmRecipients.userId, targetId), eq(schema.channels.type, 'dm')))
      .orderBy(desc(schema.dmRecipients.channelId))
      .limit(MAX_DM_PEERS);
    const channelIds = myChannels.map((r) => r.channelId);
    if (channelIds.length === 0) {
      await auditStaff(c, 'staff_dm_peers' as SecurityEventKind, 'viewed DM correspondents (none)', {
        userId: targetId,
      });
      return c.json({ peers: [], capped: false });
    }

    // 2. The other participant of each of those channels.
    const others = await db
      .select({
        channelId: schema.dmRecipients.channelId,
        id: schema.users.id,
        username: schema.users.username,
        displayName: schema.users.displayName,
        avatarUrl: schema.users.avatarUrl,
      })
      .from(schema.dmRecipients)
      .innerJoin(schema.users, eq(schema.users.id, schema.dmRecipients.userId))
      .where(
        and(
          inArray(schema.dmRecipients.channelId, channelIds),
          sql`${schema.dmRecipients.userId} <> ${targetId}`,
        ),
      )
      // The newest first where as much was written.
      .orderBy(desc(schema.dmRecipients.channelId));

    // 3. One grouped count for every channel at once.
    const counts = await db
      .select({
        channelId: schema.messages.channelId,
        n: sql<number>`count(*)::int`.as('n'),
      })
      .from(schema.messages)
      .where(and(inArray(schema.messages.channelId, channelIds), isNull(schema.messages.deletedAt)))
      .groupBy(schema.messages.channelId);
    const countByChannel = new Map(counts.map((r) => [r.channelId.toString(), r.n]));

    // 4. One friend lookup. `relationships` is directional, so a friendship is
    //    the row FROM this user; the reciprocal row exists but reading one
    //    direction is enough and keeps this a single indexed read.
    const friendRows = await db
      .select({ targetId: schema.relationships.targetId })
      .from(schema.relationships)
      .where(and(eq(schema.relationships.userId, targetId), eq(schema.relationships.type, 'friend')));
    const friendIds = new Set(friendRows.map((r) => r.targetId.toString()));

    const peers = others
      .map((o) => ({
        channelId: o.channelId.toString(),
        user: {
          id: o.id.toString(),
          username: o.username,
          displayName: o.displayName,
          avatarUrl: o.avatarUrl,
        },
        isFriend: friendIds.has(o.id.toString()),
        messageCount: countByChannel.get(o.channelId.toString()) ?? 0,
      }))
      .sort((a, b) => b.messageCount - a.messageCount);

    await auditStaff(
      c,
      'staff_dm_peers' as SecurityEventKind,
      `viewed DM correspondents (${peers.length})`,
      { userId: targetId },
    );
    return c.json({ peers, capped: channelIds.length >= MAX_DM_PEERS });
  },
);

adminRouter.get('/guilds', validate('query', listGuildsQuery), async (c) => {
  const q = c.req.valid('query');
  const conds = [isNull(schema.guilds.deletedAt)];
  if (q.q && q.q.trim().length > 0) {
    conds.push(ilike(schema.guilds.name, `%${likeLiteral(q.q.trim())}%`));
  }

  const rows = await db
    .select({
      id: schema.guilds.id,
      name: schema.guilds.name,
      iconUrl: schema.guilds.iconUrl,
      ownerId: schema.guilds.ownerId,
      memberCount: sql<number>`(
        SELECT COUNT(*)::int FROM ${schema.guildMembers}
        WHERE ${schema.guildMembers.guildId} = ${schema.guilds.id}
      )`,
      createdAt: schema.guilds.createdAt,
      discoverable: schema.guilds.discoverable,
    })
    .from(schema.guilds)
    .where(and(...conds))
    // An id tells when it was made, and no two are the same.
    .orderBy(desc(schema.guilds.id))
    .limit(q.limit ?? 50);

  return c.json({
    guilds: rows.map((r) => ({
      id: r.id.toString(),
      name: r.name,
      iconUrl: r.iconUrl,
      ownerId: r.ownerId.toString(),
      memberCount: r.memberCount,
      createdAt: r.createdAt.toISOString(),
      discoverable: r.discoverable,
    })),
  });
});

// ───────────────────────────────────────────────────────────────────────────
// GET /admin/storage — disk usage breakdown by upload class
// ───────────────────────────────────────────────────────────────────────────
//
// Aggregates `attachments` table sizes plus head queries on users'
// avatar/banner and guilds' icon/banner (file size is stored on the
// attachment record only — for avatars/icons we approximate at 0
// since they're version-pinned to the request flow that wrote them,
// not the attachment system).
//
// Returns a totals + per-class breakdown the UI renders as a table.

adminRouter.get('/storage', async (c) => {
  const [
    attachSizeRow,
    attachCountRow,
    avatarCountRow,
    bannerCountRow,
    emojiCountRow,
    stickerCountRow,
  ] = await Promise.all([
    db
      .select({ bytes: sql<string>`COALESCE(SUM(${schema.attachments.size})::bigint, 0)::text` })
      .from(schema.attachments),
    db.select({ n: sql<number>`COUNT(*)::int` }).from(schema.attachments),
    db
      .select({ n: sql<number>`COUNT(*)::int` })
      .from(schema.users)
      .where(and(isNull(schema.users.deletedAt), isNotNull(schema.users.avatarUrl))),
    db
      .select({ n: sql<number>`COUNT(*)::int` })
      .from(schema.users)
      .where(and(isNull(schema.users.deletedAt), isNotNull(schema.users.bannerUrl))),
    db
      .select({ n: sql<number>`COUNT(*)::int` })
      .from(schema.guildEmojis),
    db
      .select({ n: sql<number>`COUNT(*)::int` })
      .from(schema.stickers),
  ]);

  // bigint result comes back as a text column to avoid JS precision
  // loss; parse to number knowing the cap is ~9PB for safe integer.
  const attachBytes = Number(attachSizeRow[0]?.bytes ?? '0');

  // Live on-disk totals (actual bytes/files present, with the unused/reclaimable
  // split) from the same measurement that powers the file list — so the headline
  // numbers reflect reality and update after deletions, not just DB metadata.
  const { onDisk, ...measured } = await storageTotals();

  return c.json({
    storage: {
      attachments: {
        count: attachCountRow[0]?.n ?? 0,
        totalBytes: attachBytes,
      },
      avatars: { count: avatarCountRow[0]?.n ?? 0 },
      banners: { count: bannerCountRow[0]?.n ?? 0 },
      emojis: { count: emojiCountRow[0]?.n ?? 0 },
      stickers: { count: stickerCountRow[0]?.n ?? 0 },
      onDisk,
    },
    ...measured,
  });
});

// ───────────────────────────────────────────────────────────────────────────
// GET /admin/storage/weights — all servers or all people, by weight or activity
// ───────────────────────────────────────────────────────────────────────────
//
// Answers from the last measurement and never waits for one: `measuring` says
// that a new one runs, `measuredAt` how old these numbers are.

const storageWeightsQuery = z.object({
  of: z.enum(['servers', 'users']),
  sort: z.enum(['largest', 'smallest', 'active', 'quiet']).default('largest'),
  // Postgres takes no NUL in a text.
  q: z.string().max(100).transform((q) => q.replaceAll('\0', '')).optional(),
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
});

adminRouter.get('/storage/weights', validate('query', storageWeightsQuery), async (c) =>
  c.json(await storageWeights(c.req.valid('query'))),
);

// POST /admin/storage/measure — measure now, unless it is being done already.
adminRouter.post('/storage/measure', (c) => {
  startMeasuring();
  return c.json({ measuring: true });
});

// ───────────────────────────────────────────────────────────────────────────
// GET /admin/storage/items — every stored file with size + usage
// ───────────────────────────────────────────────────────────────────────────
//
// Reports each attachment dir of the last measurement with its size, an
// approximate upload time, and whether it's still referenced anywhere in the DB. Unused (orphaned) items are flagged so
// the operator can see — and reclaim — what's not being used.

adminRouter.get('/storage/items', async (c) => {
  const pageRaw = c.req.query('page');
  const page = pageRaw && /^\d{1,6}$/.test(pageRaw) ? parseInt(pageRaw, 10) : 1;
  const category = c.req.query('category') as
    | 'attachment' | 'avatar' | 'banner' | 'emoji' | 'sticker' | 'other' | 'unused' | 'all'
    | undefined;
  const sortRaw = c.req.query('sort');
  const sort = sortRaw === 'recent' || sortRaw === 'smallest' ? sortRaw : 'size';
  const q = c.req.query('q') ?? undefined;
  const guildIdRaw = c.req.query('guildId');
  const guildId = guildIdRaw && isSnowflake(guildIdRaw) ? guildIdRaw : undefined;
  const userIdRaw = c.req.query('userId');
  const userId = userIdRaw && isSnowflake(userIdRaw) ? userIdRaw : undefined;
  const listing = await listStorageItems({ page, category: category ?? 'all', sort, q, guildId, userId });
  return c.json(listing);
});

// ───────────────────────────────────────────────────────────────────────────
// DELETE /admin/storage/items/:id — remove a stored file from disk
// ───────────────────────────────────────────────────────────────────────────
//
// Deletes the on-disk bytes for one attachment id. Allowed even when
// the item is still referenced (the operator's call) — the URL will
// 404 afterward. Primarily used to clear orphaned/unused files.
// `unused=1`: the page showed it as unused. If it isn't any more, 409.

adminRouter.delete('/storage/items/:id', async (c) => {
  const raw = c.req.param('id');
  if (!isSnowflake(raw)) throw errors.badRequest('Invalid storage item id');
  const deleted = await deleteStorageItem(BigInt(raw), c.req.query('unused') === '1');
  return c.json({ deleted });
});

// ───────────────────────────────────────────────────────────────────────────
// POST /admin/storage/items/:id/compress — re-compress one image in place
// ───────────────────────────────────────────────────────────────────────────
//
// Downscales + re-encodes the stored image in the same format (URL
// stays valid) to reclaim space. Requires zk-media on the server; if it
// isn't installed the action returns a clear error and nothing else is
// affected.

adminRouter.post('/storage/items/:id/compress', async (c) => {
  const raw = c.req.param('id');
  if (!isSnowflake(raw)) throw errors.badRequest('Invalid storage item id');
  return c.json(await compressStorageItem(BigInt(raw)));
});

// ───────────────────────────────────────────────────────────────────────────
// POST /admin/storage/gc — delete all unused files in one sweep
// ───────────────────────────────────────────────────────────────────────────
//
// Runs the same garbage-collection sweep as the periodic background
// job, on demand. Only removes unreferenced files older than the grace
// window. Returns how many dirs were scanned and deleted.

adminRouter.post('/storage/gc', async (c) => {
  const result = await runAttachmentGcSweep();
  return c.json(result);
});
// ───────────────────────────────────────────────────────────────────────────
//
// Different from ban: this signs the user out of every device but
// doesn't mark the account as disabled. They can sign back in on the
// next visit. Useful for "I think this account was phished, force
// re-auth" or "this user changed devices, their old phone is logged
// in and lost." Also closes any open WebSockets so the live session
// stops receiving events immediately (same closing logic as the ban
// path uses — except we use a different close code since this isn't
// a moderation action).

adminRouter.post('/users/:id/logout', validate('param', userIdParam), async (c) => {
  const targetId = BigInt(c.req.valid('param').id);
  await assertModCanTouch(c, targetId);
  await revokeAllUserSessions(targetId);
  // Close live WebSockets so the in-flight session can't keep reading
  // events with a not-yet-expired access token. Without this the
  // forced logout takes up to 15 min (access token TTL) to actually
  // sever the live connection. Use dispatch.forceDisconnectUser (same
  // helper the ban path uses) so the close fans out across every
  // replica via the internal force-disconnect bus — the node-local
  // registry.byUserId loop only reaches sockets held by THIS API
  // replica and silently misses connections on other nodes. It closes
  // with code 4004 (AUTHENTICATION_FAILED); the client surfaces this
  // as "you've been signed out" and falls back to the login screen.
  dispatch.forceDisconnectUser(targetId);
  await auditStaff(c, 'staff_logout', 'Signed out all sessions', { userId: targetId });
  return c.json({ ok: true });
});

// ───────────────────────────────────────────────────────────────────────────
// DELETE /admin/guilds/:id — instance-level force-delete
// ───────────────────────────────────────────────────────────────────────────
//
// Distinct from the owner-initiated delete in routes/guilds.ts. The
// admin path skips the ownership check (the operator can delete any
// guild on the instance) and notes it in the staff log. The deletion
// itself is the same: services/guilds.ts deleteGuild.

const guildIdParam = z.object({ id: snowflakeSchema });

adminRouter.delete('/guilds/:id', validate('param', guildIdParam), async (c) => {
  const guildId = BigInt(c.req.valid('param').id);

  const [guild] = await db
    .select({ name: schema.guilds.name })
    .from(schema.guilds)
    .where(and(eq(schema.guilds.id, guildId), isNull(schema.guilds.deletedAt)));
  if (!guild) throw errors.notFound('Guild');

  // BEFORE the deletion: the event references guilds.id, and the server's name
  // is put onto it on the way past (see services/purge.ts).
  await auditStaff(c, 'staff_guild_delete', `Deleted server "${guild.name}"`, { guildId });

  const { deleteGuild } = await import('../services/guilds');
  await deleteGuild(guildId);

  return c.json({ ok: true });
});

// ───────────────────────────────────────────────────────────────────────────
// GET /admin/activity — recent registrations + guild creations
// ───────────────────────────────────────────────────────────────────────────
//
// Powers the "what's been happening" feed on the Overview tab. Two
// parallel small queries — last 10 user signups + last 10 guild
// creations, the newest first. The Overview tab pulls
// stats and activity in parallel so the page loads with one HTTP
// round-trip per concern.

adminRouter.get('/activity', async (c) => {
  const [recentUsers, recentGuilds] = await Promise.all([
    db
      .select({
        id: schema.users.id,
        username: schema.users.username,
        displayName: schema.users.displayName,
        avatarUrl: schema.users.avatarUrl,
        createdAt: schema.users.createdAt,
      })
      .from(schema.users)
      .where(isNull(schema.users.deletedAt))
      .orderBy(desc(schema.users.id))
      .limit(10),
    db
      .select({
        id: schema.guilds.id,
        name: schema.guilds.name,
        iconUrl: schema.guilds.iconUrl,
        ownerId: schema.guilds.ownerId,
        createdAt: schema.guilds.createdAt,
      })
      .from(schema.guilds)
      .where(isNull(schema.guilds.deletedAt))
      .orderBy(desc(schema.guilds.id))
      .limit(10),
  ]);

  return c.json({
    activity: {
      recentUsers: recentUsers.map((u) => ({
        id: u.id.toString(),
        username: u.username,
        displayName: u.displayName,
        avatarUrl: u.avatarUrl,
        createdAt: u.createdAt.toISOString(),
      })),
      recentGuilds: recentGuilds.map((g) => ({
        id: g.id.toString(),
        name: g.name,
        iconUrl: g.iconUrl,
        ownerId: g.ownerId.toString(),
        createdAt: g.createdAt.toISOString(),
      })),
    },
  });
});

// ───────────────────────────────────────────────────────────────────────────
// Ghost-mode observation: read any guild's channels and messages without
// joining or being detected.
// ───────────────────────────────────────────────────────────────────────────
//
// Design notes (read these before adding anything to this section):
//
//   * READ ONLY. These endpoints don't accept or perform any write
//     operation. No message-send, no reaction, no read-state update,
//     no typing broadcast, no presence update. If a future addition
//     would write, it needs to go through a different route and not
//     leak observation as a side effect.
//
//   * NO MEMBERSHIP. We never insert a guild_members row for the
//     observing admin. The admin's guildIds list is unchanged. They
//     don't appear in the member list, in typing indicators, in
//     voice-state lists, or in any presence broadcast.
//
//   * NO LIVEKIT. Voice and stage channel "observation" is excluded.
//     LiveKit lists participants to other room participants — there's
//     no way to be undetected in a voice room without forking the
//     SFU. Voice channels are visible by metadata only (name, member
//     list pulled from voice_states); the admin can see who's
//     talking but cannot listen in.
//
//   * NO HYDRATION OF EXPENSIVE ENRICHMENTS. The regular message
//     listing route hydrates poll state, forwarded-source messages,
//     sticker bodies, mentions, etc — necessary for the live chat UI
//     but unnecessary for the admin's "what was said here" question.
//     We return a slimmer DTO that hits the obvious fields plus
//     attachments + a reaction summary. This both reduces server
//     work and makes the observe view visually distinct from a real
//     guild view (clearly a moderation tool, not a member view).
//
//   * AUDIT. Every observe call writes to the API log via Hono's
//     middleware (request log line). For instances that need
//     compliance-grade audit trails, the operator should pipe API
//     logs to a retention store — fix scope for an instance_audit_log
//     table is documented in AUDIT_NOTES.md as a feature gap.

adminRouter.get('/guilds/:id/peek', validate('param', guildIdParam), async (c) => {
  const guildId = BigInt(c.req.valid('param').id);

  // Pull the guild row + every channel in one round-trip pair so the
  // observe view can render its channel list without a second fetch.
  // No permission filtering — admins see all channels including
  // ones with @everyone DENY_VIEW_CHANNEL, which is precisely the
  // case where ghost mode is useful (reviewing a hidden mod channel
  // for an abuse report, e.g.).
  const [guildRows, channelRows] = await Promise.all([
    db
      .select({
        id: schema.guilds.id,
        name: schema.guilds.name,
        iconUrl: schema.guilds.iconUrl,
        ownerId: schema.guilds.ownerId,
        createdAt: schema.guilds.createdAt,
        memberCount: sql<number>`(
          SELECT COUNT(*)::int FROM ${schema.guildMembers}
          WHERE ${schema.guildMembers.guildId} = ${schema.guilds.id}
        )`,
      })
      .from(schema.guilds)
      .where(and(eq(schema.guilds.id, guildId), isNull(schema.guilds.deletedAt)))
      .limit(1),
    db
      .select({
        id: schema.channels.id,
        guildId: schema.channels.guildId,
        parentId: schema.channels.parentId,
        type: schema.channels.type,
        name: schema.channels.name,
        topic: schema.channels.topic,
        position: schema.channels.position,
        nsfw: schema.channels.nsfw,
      })
      .from(schema.channels)
      .where(and(eq(schema.channels.guildId, guildId), isNull(schema.channels.deletedAt)))
      .orderBy(asc(schema.channels.position), asc(schema.channels.id)),
  ]);
  const g = guildRows[0];
  if (!g) throw errors.notFound('Guild');

  // One audit row per observe session (opening the peek view). The
  // per-channel message fetches below aren't logged individually — that
  // would flood the log with a row per channel click.
  await auditStaff(c, 'staff_observe', `Observed server "${g.name}"`, { guildId });

  return c.json({
    guild: {
      id: g.id.toString(),
      name: g.name,
      iconUrl: g.iconUrl,
      ownerId: g.ownerId.toString(),
      createdAt: g.createdAt.toISOString(),
      memberCount: g.memberCount,
    },
    channels: channelRows.map((ch) => ({
      id: ch.id.toString(),
      guildId: ch.guildId?.toString() ?? null,
      parentId: ch.parentId?.toString() ?? null,
      type: ch.type,
      name: ch.name,
      topic: ch.topic,
      position: ch.position,
      nsfw: ch.nsfw,
    })),
  });
});

const peekMessagesQuery = z.object({
  before: snowflakeSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

adminRouter.get(
  '/channels/:id/peek/messages',
  validate('param', guildIdParam),
  validate('query', peekMessagesQuery),
  async (c) => {
    const channelId = BigInt(c.req.valid('param').id);
    const q = c.req.valid('query');

    // Verify the channel exists and is not deleted — admins can
    // observe any channel that exists on the instance, but a
    // missing/deleted id still 404s for honesty.
    const channelRows = await db
      .select({
        id: schema.channels.id,
        guildId: schema.channels.guildId,
        type: schema.channels.type,
        name: schema.channels.name,
      })
      .from(schema.channels)
      .where(and(eq(schema.channels.id, channelId), isNull(schema.channels.deletedAt)))
      .limit(1);
    const ch = channelRows[0];
    if (!ch) throw errors.notFound('Channel');

    // Admin observe is a GUILD moderation tool only. DMs and group DMs are
    // private conversations (and may be E2EE) — their backlog must never be
    // exposed through peek, regardless of who holds the admin/mod bit. A
    // null guildId also fences off any non-guild channel type. 404 (not 403)
    // to avoid confirming a DM channel exists by id.
    if (ch.guildId === null || ch.type === 'dm' || ch.type === 'group_dm') {
      throw errors.notFound('Channel');
    }

    // Voice and stage channels have no message backlog to observe.
    // Return an empty list with a hint rather than 400 so the UI can
    // render a sensible "no messages — voice channel" state.
    if (ch.type === 'guild_voice' || ch.type === 'guild_stage') {
      return c.json({ messages: [], voiceChannel: true });
    }

    const { listMessages, loadAttachments } = await import('../services/messages');
    const rows = await listMessages(channelId, {
      before: q.before ? BigInt(q.before) : undefined,
      limit: q.limit ?? 50,
    });

    if (rows.length === 0) {
      return c.json({ messages: [], voiceChannel: false });
    }

    // Slim hydration: authors, attachments, reaction summary. No
    // mentions, no polls, no forwards, no stickers — the observe view
    // is a moderation tool, not a chat client. If the operator needs
    // to see the full message they can still fetch the regular
    // /channels/:id/messages/:messageId endpoint while in observe
    // mode (it does its own permission check, so they'd need to be
    // a member there — but for v1, slim view is enough for the
    // 90%-case of "what did this user say in this channel").
    const authorIds = Array.from(
      new Set(rows.map((m) => m.authorId).filter((x): x is bigint => x !== null)),
    );
    const messageIds = rows.map((m) => m.id);

    const [authors, attachmentMap, reactionRows] = await Promise.all([
      authorIds.length === 0
        ? Promise.resolve([] as Array<{ id: bigint; username: string; displayName: string | null; avatarUrl: string | null }>)
        : db
            .select({
              id: schema.users.id,
              username: schema.users.username,
              displayName: schema.users.displayName,
              avatarUrl: schema.users.avatarUrl,
            })
            .from(schema.users)
            .where(inArray(schema.users.id, authorIds)),
      loadAttachments(messageIds),
      db
        .select({ messageId: schema.reactions.messageId, emoji: schema.reactions.emoji })
        .from(schema.reactions)
        .where(inArray(schema.reactions.messageId, messageIds))
        // Each emoji where it was first used, as in the chat.
        .orderBy(asc(schema.reactions.createdAt), asc(schema.reactions.userId), asc(schema.reactions.emoji)),
    ]);

    const authorMap = new Map(authors.map((u) => [u.id, u]));

    // Reaction summary: per-message, per-emoji count. No userIds —
    // observers don't need the full reaction electorate, just the
    // tally to interpret the room.
    const reactionByMsg = new Map<bigint, Map<string, number>>();
    for (const r of reactionRows) {
      let inner = reactionByMsg.get(r.messageId);
      if (!inner) {
        inner = new Map();
        reactionByMsg.set(r.messageId, inner);
      }
      inner.set(r.emoji, (inner.get(r.emoji) ?? 0) + 1);
    }

    return c.json({
      voiceChannel: false,
      messages: rows.map((m) => {
        const a = m.authorId ? authorMap.get(m.authorId) ?? null : null;
        const atts = attachmentMap.get(m.id) ?? [];
        const reacts = reactionByMsg.get(m.id);
        return {
          id: m.id.toString(),
          channelId: m.channelId.toString(),
          authorId: m.authorId?.toString() ?? null,
          authorUsername: a?.username ?? null,
          authorDisplayName: a?.displayName ?? null,
          authorAvatarUrl: a?.avatarUrl ?? null,
          content: m.content,
          createdAt: m.createdAt.toISOString(),
          editedAt: m.editedAt?.toISOString() ?? null,
          // Full AttachmentDTO (see the same note in routes/family.ts):
          // observers need `thumbnailUrl` so a peek renders previews
          // rather than full-size originals, and `blobExpiredAt` so an
          // aged-out original reads as "no longer stored" instead of a
          // broken image.
          attachments: atts.map(toAttachment),
          reactions: reacts
            ? Array.from(reacts.entries()).map(([emoji, count]) => ({ emoji, count }))
            : [],
          hasReply: m.replyToId !== null,
          hasForward: m.forwardedFromMessageId !== null,
          hasSticker: m.stickerId !== null,
        };
      }),
    });
  },
);

// ───────────────────────────────────────────────────────────────────────────
// Security (Admin → Security): event log, banned words, throttle config.
// ───────────────────────────────────────────────────────────────────────────

const securityEventsQuery = z.object({
  // 'staff' is a meta-filter matching every staff_* audit kind.
  kind: z.enum(['spam_limited', 'banned_word', 'watch_word', 'staff']).optional(),
  before: snowflakeSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

adminRouter.get('/security/events', validate('query', securityEventsQuery), async (c) => {
  const q = c.req.valid('query');
  const security = await import('../services/security');
  const events = await security.listEvents({
    kind: q.kind,
    before: q.before ? BigInt(q.before) : undefined,
    limit: q.limit,
  });
  return c.json({ events });
});

adminRouter.get('/security/words', async (c) => {
  const security = await import('../services/security');
  return c.json({ words: await security.listBannedWords() });
});

adminRouter.post(
  '/security/words',
  validate(
    'json',
    z.object({
      word: z.string().min(1).max(64),
      // 'blocked' = hard block (default, back-compat), 'watch' = alert only.
      severity: z.enum(['blocked', 'watch']).optional(),
    }),
  ),
  async (c) => {
    const userId = requireUserId(c);
    const { word, severity } = c.req.valid('json');
    await mustStillBeAdmin(c);
    const security = await import('../services/security');
    await security.addBannedWord(word, severity ?? 'blocked', userId);
    return c.json({ words: await security.listBannedWords() }, 201);
  },
);

// The common moderation wordlist itself (read-only — nothing is added).
// The client renders this so the admin can pick words individually.
adminRouter.get('/security/words/preset', async (c) => {
  const { BANNED_WORDS_PRESET } = await import('../data/bannedWordsPreset');
  return c.json({ words: BANNED_WORDS_PRESET });
});

// Bulk-load the common moderation wordlist. Insert-only: existing words
// are kept, duplicates skipped. Returns the refreshed full list plus how
// many entries were new.
adminRouter.post('/security/words/preset', async (c) => {
  const userId = requireUserId(c);
  const security = await import('../services/security');
  const added = await security.addPresetWords(userId);
  return c.json({ added, words: await security.listBannedWords() }, 201);
});

adminRouter.delete('/security/words/:word', async (c) => {
  const word = decodedAgain(c.req.param('word'));
  const security = await import('../services/security');
  await security.removeBannedWord(word);
  return c.json({ words: await security.listBannedWords() });
});

adminRouter.get('/security/config', async (c) => {
  const security = await import('../services/security');
  return c.json({ config: await security.readConfig() });
});

const securityConfigPatch = z.object({
  spamEnabled: z.boolean().optional(),
  spamMaxMessages: z.coerce.number().int().min(2).max(100).optional(),
  spamWindowSeconds: z.coerce.number().int().min(2).max(300).optional(),
  spamCooldownSeconds: z.coerce.number().int().min(60).max(86400).optional(),
  wordFilterEnabled: z.boolean().optional(),
});

adminRouter.patch('/security/config', validate('json', securityConfigPatch), async (c) => {
  await mustStillBeAdmin(c);
  const security = await import('../services/security');
  return c.json({ config: await security.updateConfig(c.req.valid('json')) });
});

// ───────────────────────────────────────────────────────────────────────────
// GET /admin/embed-test?url=... — link preview diagnostic
//
// Synchronously runs the embed pipeline for a single URL and returns every
// step's outcome. Lets the operator pinpoint where things break (DNS,
// fetch, parse, etc) without having to send messages and grep logs.
//
// Usage:
//   curl -H 'Authorization: Bearer ...' \
//     'https://zekktris.com/api/v1/admin/embed-test?url=https://example.com'
//
// Response on success:
//   {
//     ok: true,
//     embed: { ... },                  // null if metadata couldn't be parsed
//     diagnostics: {
//       resolvedIp: '93.184.216.34',
//       fetchStatus: 200,
//       contentType: 'text/html; charset=utf-8',
//       htmlBytes: 1256,
//     }
//   }
//
// Response on failure: { ok: false, stage: 'dns'|'fetch'|'parse', details: ... }
// ───────────────────────────────────────────────────────────────────────────

const embedTestQuery = z.object({
  url: z.string().url(),
});

adminRouter.get(
  '/embed-test',
  validate('query', embedTestQuery),
  async (c) => {
    const { url } = c.req.valid('query');
    const embeds = await import('../services/embeds');

    // Step 1: extract URLs from the query (sanity check that our
    // regex would have matched it from message content too).
    const extracted = embeds.extractUrls(url);
    if (extracted.length === 0) {
      return c.json({
        ok: false,
        stage: 'extract',
        details:
          "URL doesn't match the extractor regex. Make sure it starts with http(s)://.",
        input: url,
      });
    }

    // Step 2: try to resolve the full embed. resolveEmbed returns
    // null on any failure (DNS / SSRF / fetch / non-HTML / no
    // metadata). The internals log to the api logger at info level,
    // so the actual failure cause is visible in `docker compose logs
    // api | grep embed`.
    const startedAt = Date.now();
    const embed = await embeds.resolveEmbed(extracted[0]!);
    const elapsedMs = Date.now() - startedAt;

    if (!embed) {
      return c.json({
        ok: false,
        stage: 'resolve',
        details:
          'resolveEmbed returned null. Check `docker compose logs api --tail 200 | grep embed` for the specific failure (DNS, SSRF, fetch error, non-HTML content, or no extractable metadata).',
        input: url,
        elapsedMs,
      });
    }

    return c.json({
      ok: true,
      embed,
      elapsedMs,
      input: url,
    });
  },
);
