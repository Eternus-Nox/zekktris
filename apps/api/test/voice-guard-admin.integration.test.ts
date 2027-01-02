/**
 * The admin side of the LiveKit guard, behind the real createApp() stack:
 *   - GET /admin/backups carries `voiceGuard` (the guard's last status, or
 *     null) and an `agentRunning` that goes false once the agent's cron is gone
 *     — but not while the agent is busy with a long job;
 *   - 'livekit-restart' is a maintenance action: admin-only, queued like the
 *     others (nothing but its name crosses to the host), and audited;
 *   - the voice-health count: recentJoins is the last 10 minutes of
 *     voice_states joins, voiceStates all of them.
 *
 * CONTROL_DIR points at a fresh temp folder per test, standing in for the
 * host's appdata/control that the agent and the guard write.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { and, eq, TransactionRollbackError } from 'drizzle-orm';
import { createApp } from '../src/server';
import { db, schema } from '../src/db';
import { env } from '../src/env';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import { countVoiceStates, RECENT_JOIN_MINUTES } from '../src/services/livekitHealth';
import { createUser, createDmChannel, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping voice-guard admin tests — no database reachable');
}

const app = createApp();

async function signedIn(role: 'admin' | 'moderator' | 'none'): Promise<{ userId: bigint; auth: string }> {
  const userId = await createUser();
  if (role !== 'none') {
    await db
      .update(schema.users)
      .set(role === 'admin' ? { isAdmin: true } : { isModerator: true })
      .where(eq(schema.users.id, userId));
  }
  const { session } = await createSession({ userId, userAgent: 'test', ipAddress: null });
  return { userId, auth: `Bearer ${await signAccessToken({ userId, sessionId: session.id })}` };
}

async function backups(auth: string): Promise<{ status: number; json: any }> {
  const r = await app.request('/api/v1/admin/backups', { headers: { authorization: auth } });
  return { status: r.status, json: await r.json() };
}

async function maintenance(auth: string, body: unknown): Promise<{ status: number; json: any }> {
  const r = await app.request('/api/v1/admin/maintenance', {
    method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json() };
}

describe.runIf(dbReady)('admin: the LiveKit guard and the host agent', () => {
  const savedDir = env.CONTROL_DIR;
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'zk-control-'));
    mkdirSync(join(dir, 'status'));
    env.CONTROL_DIR = dir;
  });
  afterEach(() => {
    env.CONTROL_DIR = savedDir;
    rmSync(dir, { recursive: true, force: true });
  });
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  /** Write status/<name>, last modified `ageMs` ago. */
  function statusFile(name: string, ageMs: number, body = '{}'): void {
    const p = join(dir, 'status', name);
    writeFileSync(p, body);
    const t = (Date.now() - ageMs) / 1000;
    utimesSync(p, t, t);
  }
  const SCHEDULE = '{"enabled":true,"nightly":"03:30 database-only","weekly":"Sun 04:00 full"}';
  /** A job log, named as the agent names it: after the request file. */
  const jobLog = (requestedAgoMs: number) => `${Date.now() - requestedAgoMs}-${randomUUID()}.log`;
  const MIN = 60_000;

  it('voiceGuard is null until the guard reports, then its status with ageSec and stale', async () => {
    const admin = await signedIn('admin');
    const none = await backups(admin.auth);
    expect(none.status).toBe(200);
    expect(none.json).toHaveProperty('voiceGuard', null);
    // The existing fields are all still there for older clients.
    for (const k of ['configured', 'count', 'snapshots', 'lastJob', 'pending', 'schedule', 'agentRunning']) {
      expect(none.json).toHaveProperty(k);
    }

    const at = Math.floor(Date.now() / 1000) - 90;
    const line = JSON.stringify({
      version: 1,
      checkedAt: new Date(at * 1000).toISOString(),
      checkedAtEpoch: at,
      guard: 'on',
      health: 'ok',
      uptimeSec: 3600,
      lastRestart: { at: '2026-12-01T05:10:00Z', reason: 'preventive', ok: true },
      preventive: { window: '05:00-06:00', tz: 'UTC', blockedBy: null },
    });
    writeFileSync(join(dir, 'status', 'livekit.json'), `${line}\n`);
    const fresh = await backups(admin.auth);
    expect(fresh.json.voiceGuard).toMatchObject({
      health: 'ok',
      stale: false,
      lastRestart: { reason: 'preventive' },
      preventive: { window: '05:00-06:00' },
    });
    expect(fresh.json.voiceGuard.ageSec).toBeGreaterThanOrEqual(90);
    expect(fresh.json.voiceGuard.ageSec).toBeLessThan(150);

    // Twenty minutes without a check: nothing is watching the SFU.
    const old = Math.floor(Date.now() / 1000) - 20 * 60;
    writeFileSync(
      join(dir, 'status', 'livekit.json'),
      JSON.stringify({ version: 1, checkedAtEpoch: old, health: 'ok' }),
    );
    expect((await backups(admin.auth)).json.voiceGuard).toMatchObject({ health: 'ok', stale: true });
  });

  it('agentRunning needs schedule.json rewritten in the last 3 minutes', async () => {
    const admin = await signedIn('admin');
    expect((await backups(admin.auth)).json).toMatchObject({ agentRunning: false, jobRunning: false });

    statusFile('schedule.json', 30_000, SCHEDULE);
    const live = (await backups(admin.auth)).json;
    expect(live).toMatchObject({ agentRunning: true, jobRunning: false, schedule: { enabled: true } });

    // The file outlives the agent (an Unraid reboot empties root's crontab,
    // the file stays on appdata) — its age is what tells.
    statusFile('schedule.json', 4 * MIN, SCHEDULE);
    const gone = (await backups(admin.auth)).json;
    expect(gone).toMatchObject({ agentRunning: false, schedule: { enabled: true } });
  });

  it('a job in progress keeps agentRunning true while its log is being written', async () => {
    const admin = await signedIn('admin');
    // The agent holds its lock for the whole job, so schedule.json goes stale.
    statusFile('schedule.json', 12 * MIN, SCHEDULE);
    statusFile('last.json', 20 * MIN, '{"action":"backup","ok":true}');
    const log = jobLog(13 * MIN);
    statusFile(log, 30_000, 'building…');
    expect((await backups(admin.auth)).json).toMatchObject({ agentRunning: true, jobRunning: true });

    // The job finished: its result is newer than its log.
    statusFile('last.json', 10_000, '{"action":"update","ok":true}');
    expect((await backups(admin.auth)).json).toMatchObject({ agentRunning: false, jobRunning: false });

    // A "running" job silent for over an hour has hung or died with the box.
    statusFile('last.json', 3 * 60 * MIN, '{"action":"backup","ok":true}');
    statusFile(log, 61 * MIN, 'building…');
    expect((await backups(admin.auth)).json).toMatchObject({ agentRunning: false, jobRunning: false });

    // Only the agent's job logs count: not the guard's event log, and not a
    // log for a request from days ago.
    statusFile('livekit-events.log', 5_000, 'restart reason=down');
    statusFile(jobLog(3 * 24 * 60 * MIN), 5_000, 'x');
    expect((await backups(admin.auth)).json).toMatchObject({ agentRunning: false, jobRunning: false });
  });

  it('livekit-restart is an admin-only, audited maintenance action', async () => {
    const admin = await signedIn('admin');
    const mod = await signedIn('moderator');
    const plain = await signedIn('none');
    const requests = () => {
      try {
        return readdirSync(join(dir, 'requests')).filter((f) => f.endsWith('.json'));
      } catch {
        return [];
      }
    };

    // Not a moderator's to press: it drops every call in progress.
    const byMod = await maintenance(mod.auth, { action: 'livekit-restart' });
    expect(byMod.status).toBe(403);
    expect(byMod.json.error.code).toBe('FORBIDDEN');
    expect((await maintenance(plain.auth, { action: 'livekit-restart' })).status).toBe(403);
    expect((await backups(mod.auth)).status).toBe(403);
    expect(requests()).toHaveLength(0);

    // A stray `file` is not carried: only the action's name crosses to the host.
    const r = await maintenance(admin.auth, { action: 'livekit-restart', file: 'zekktris-20261208-000000.tar.gz' });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ queued: true, action: 'livekit-restart' });
    const files = requests();
    expect(files).toHaveLength(1);
    const req = JSON.parse(readFileSync(join(dir, 'requests', files[0]!), 'utf8'));
    expect(Object.keys(req).sort()).toEqual(['action', 'at', 'requestedBy']);
    expect(req).toMatchObject({ action: 'livekit-restart', requestedBy: admin.userId.toString() });
    // The request's name is what the agent will name the job's log after.
    expect(files[0]!.replace(/\.json$/, '.log')).toMatch(/^\d{10,16}-[0-9a-f-]{36}\.log$/);

    const audit = await db
      .select({ kind: schema.securityEvents.kind, detail: schema.securityEvents.detail })
      .from(schema.securityEvents)
      .where(and(eq(schema.securityEvents.actorId, admin.userId)));
    expect(audit).toContainEqual({ kind: 'staff_observe', detail: 'Queued host maintenance: livekit-restart' });

    // An action outside the list is still a validation error.
    expect((await maintenance(admin.auth, { action: 'livekit-stop' })).status).toBe(400);
  });

  it('queues one of several jobs that are asked for at the same instant', async () => {
    const admin = await signedIn('admin');
    for (const action of ['update', 'restart']) {
      const all = await Promise.all(Array.from({ length: 6 }, () => maintenance(admin.auth, { action })));
      expect(all.filter((r) => r.status === 200)).toHaveLength(1);
      expect(all.find((r) => r.status === 400)!.json.error.message).toBe('a maintenance job is already queued');
      expect(readdirSync(join(dir, 'requests'))).toHaveLength(1);
      // The agent takes it, and the next one may come.
      rmSync(join(dir, 'requests'), { recursive: true });
    }
  });

  it(`recentJoins counts voice_states joined in the last ${RECENT_JOIN_MINUTES} minutes; voiceStates counts them all`, async () => {
    const a = await createUser();
    const b = await createUser();
    const c = await createUser();
    const dm = await createDmChannel([a, b, c], 'group_dm');
    // REPEATABLE READ: the snapshot is taken at the first count, so voice
    // rows other test files commit meanwhile can't move the numbers. Rolled
    // back, so nothing is left behind.
    let before: Awaited<ReturnType<typeof countVoiceStates>> | undefined;
    let after: Awaited<ReturnType<typeof countVoiceStates>> | undefined;
    await db
      .transaction(
        async (tx) => {
          before = await countVoiceStates(tx);
          const ago = (min: number) => new Date(Date.now() - min * MIN);
          await tx.insert(schema.voiceStates).values([
            { userId: a, channelId: dm, guildId: null, sessionId: 'now', joinedAt: ago(0) },
            { userId: b, channelId: dm, guildId: null, sessionId: 'nine', joinedAt: ago(RECENT_JOIN_MINUTES - 1) },
            // A ghost: reported, but it must never count as someone connecting.
            { userId: c, channelId: dm, guildId: null, sessionId: 'twenty', joinedAt: ago(20) },
          ]);
          after = await countVoiceStates(tx);
          tx.rollback();
        },
        { isolationLevel: 'repeatable read' },
      )
      .catch((e: unknown) => {
        if (!(e instanceof TransactionRollbackError)) throw e;
      });
    expect(after!.voiceStates - before!.voiceStates).toBe(3);
    expect(after!.recentJoins - before!.recentJoins).toBe(2);
    const rows = await db.select().from(schema.voiceStates).where(eq(schema.voiceStates.channelId, dm));
    expect(rows).toHaveLength(0);
  });
});
