/**
 * LiveKit health probe + the LiveKit guard's status
 * -------------------------------------------------
 * The machine-readable sibling of the admin diagnostic (livekitDiagnostic.ts,
 * "is voice CONFIGURED right") and the live monitor (livekitLive.ts, "who is
 * in voice and what's broken"). This answers the two questions the host's
 * LiveKit guard (ops/livekit-guard.sh) asks every five minutes:
 *
 *   1. Can the api reach the SFU's control plane with its key/secret? As a
 *      CODE the guard matches on, not prose: ok | auth | refused | timeout |
 *      http5xx | error (see SfuErrorCode for what it does with each).
 *   2. Is anyone in a call, or about to be? LiveKit's own participant count,
 *      plus the voice_states rows joined in the last 10 minutes — twice the
 *      5-minute join-token TTL, so someone holding a token who hasn't finished
 *      connecting still counts. Older rows are reported but never block
 *      anything: ghosts outlive calls, and LiveKit's count is the authority.
 *
 * The guard restarts a hung SFU, and about once a week restarts an IDLE one;
 * the second answer is what keeps that preventive restart off anyone's call.
 *
 * It runs INSIDE the api container (scripts/voice-health.ts, via docker exec)
 * because the LiveKit secret is already here: the ListRooms JWT is signed in
 * this process, so no secret ever appears on the host's command line. The
 * result is codes and counts only — no URL, no key, no room names, no
 * identities — so it is safe to print, log and persist.
 *
 * Bounded: the SFU call and the one SQL query run in parallel, each under its
 * own timeout, so the probe answers in about 3.5 s whatever is broken.
 *
 * Also here: readLivekitGuardStatus(), the api's view of what the guard last
 * wrote (control/status/livekit.json), for the admin panel.
 */

import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { RoomServiceClient } from 'livekit-server-sdk';
import { db, schema } from '../db';
import { env } from '../env';
import { classifyErrorCode, resolveHttpUrl, withTimeout, type SfuErrorCode } from './livekitDiagnostic';
import { SFU_ADMIN_CLIENT_OPTIONS } from './voice';

/** How far back a voice_states join still counts as "someone is connecting":
 *  twice the join token's 5-minute TTL (voice.ts). */
export const RECENT_JOIN_MINUTES = 10;

/** Our wait for ListRooms. Slightly wider than the SDK's own abort
 *  (SFU_ADMIN_CLIENT_OPTIONS, 3 s) so its cleaner, typed timeout is what
 *  normally fires — the same pairing livekitLive.ts uses. */
const LIST_ROOMS_MS = 3500;

/** Our wait for the count. db.ts sets no statement_timeout, and a count that
 *  waits behind a lock (a migration, a restore) must not hold the probe. This
 *  only stops us waiting; the query itself is trivial — one row per person in
 *  voice — and ends with the connection. */
const DB_COUNT_MS = 3000;
const DB_COUNT_LABEL = 'voice_states count';

export type VoiceHealthSfu = 'ok' | 'unconfigured' | SfuErrorCode;
export type VoiceHealthDb = 'ok' | 'timeout' | 'error';

/**
 * One probe's answer. Flat on purpose, and every key unique: the guard reads
 * the line scripts/voice-health.ts prints with sed patterns (no jq on Unraid),
 * which can only pick a key out reliably when it occurs once.
 */
export interface VoiceHealth {
  /** Key, secret and a server URL are all set. False is presence-only voice
   *  (a supported mode, nothing for the guard to watch). */
  configured: boolean;
  sfu: VoiceHealthSfu;
  /** From ListRooms. Null unless `sfu` is 'ok' — unknown is not zero. */
  rooms: number | null;
  participants: number | null;
  publishers: number | null;
  /** Whether the voice_states count below worked. */
  db: VoiceHealthDb;
  /** voice_states rows: who the app believes is in voice, ghosts included. */
  voiceStates: number | null;
  /** …of which joined in the last RECENT_JOIN_MINUTES. */
  recentJoins: number | null;
  tookMs: number;
}

/**
 * Instance-wide voice_states totals. Takes the executor so a test can run it
 * inside a transaction whose snapshot other test files' rows can't disturb;
 * everything else uses the shared pool.
 */
export async function countVoiceStates(
  executor: Pick<typeof db, 'select'> = db,
): Promise<{ voiceStates: number; recentJoins: number }> {
  // now() on the database's clock, like joined_at's own default, so app/db
  // clock skew can't shift the window.
  const [row] = await executor
    .select({
      voiceStates: sql<number>`count(*)::int`,
      recentJoins: sql<number>`(count(*) filter (where ${schema.voiceStates.joinedAt} > now() - make_interval(mins => ${RECENT_JOIN_MINUTES})))::int`,
    })
    .from(schema.voiceStates);
  return { voiceStates: Number(row?.voiceStates ?? 0), recentJoins: Number(row?.recentJoins ?? 0) };
}

type SfuPart = Pick<VoiceHealth, 'sfu' | 'rooms' | 'participants' | 'publishers'>;
type DbPart = Pick<VoiceHealth, 'db' | 'voiceStates' | 'recentJoins'>;

async function probeSfu(httpUrl: string, apiKey: string, apiSecret: string): Promise<SfuPart> {
  try {
    // SFU_ADMIN_CLIENT_OPTIONS: requestTimeout in SECONDS, real cancellation
    // (the SDK aborts the fetch). withTimeout is only the outer guard.
    const svc = new RoomServiceClient(httpUrl, apiKey, apiSecret, SFU_ADMIN_CLIENT_OPTIONS);
    const rooms = await withTimeout(svc.listRooms(), LIST_ROOMS_MS, 'LiveKit listRooms');
    let participants = 0;
    let publishers = 0;
    for (const r of rooms) {
      participants += Number(r.numParticipants) || 0;
      publishers += Number(r.numPublishers) || 0;
    }
    return { sfu: 'ok', rooms: rooms.length, participants, publishers };
  } catch (e) {
    // The shared classifier, so the guard's code and the admin panel's prose
    // for the same failure always agree.
    return { sfu: classifyErrorCode(e), rooms: null, participants: null, publishers: null };
  }
}

async function probeVoiceStates(): Promise<DbPart> {
  try {
    const counts = await withTimeout(countVoiceStates(), DB_COUNT_MS, DB_COUNT_LABEL);
    return { db: 'ok', ...counts };
  } catch (e) {
    const timedOut = e instanceof Error && e.message.startsWith(`${DB_COUNT_LABEL} timed out`);
    return { db: timedOut ? 'timeout' : 'error', voiceStates: null, recentJoins: null };
  }
}

/**
 * Probe the SFU's control plane and count voice_states, in parallel. Never
 * throws: every failure is a code in the result, which is what a cron-driven
 * caller needs. A database failure never colours `sfu` — the guard may restart
 * LiveKit over a 'timeout' there, and a slow database is not LiveKit's fault.
 */
export async function probeVoiceHealth(): Promise<VoiceHealth> {
  const startedAt = Date.now();
  const apiKey = env.LIVEKIT_API_KEY;
  const apiSecret = env.LIVEKIT_API_SECRET;
  const httpUrl = resolveHttpUrl();
  const configured = !!apiKey && !!apiSecret && !!httpUrl;

  const [sfuPart, dbPart] = await Promise.all([
    configured
      ? probeSfu(httpUrl!, apiKey!, apiSecret!)
      : Promise.resolve<SfuPart>({ sfu: 'unconfigured', rooms: null, participants: null, publishers: null }),
    probeVoiceStates(),
  ]);
  // Spelled out field by field (not spread) so this object can only ever hold
  // what the interface promises — nothing from the SDK's Room objects, which
  // carry room names and a TURN password, can ride along.
  return {
    configured,
    sfu: sfuPart.sfu,
    rooms: sfuPart.rooms,
    participants: sfuPart.participants,
    publishers: sfuPart.publishers,
    db: dbPart.db,
    voiceStates: dbPart.voiceStates,
    recentJoins: dbPart.recentJoins,
    tookMs: Date.now() - startedAt,
  };
}

// ── The guard's status file ─────────────────────────────────────────────────

/**
 * A check older than this means the guard isn't running. Its cron line fires
 * every 5 minutes, so this is two missed runs plus room for one slow check (a
 * check that restarts the SFU waits for it, two to three minutes). The usual
 * cause is an Unraid reboot: root's crontab doesn't survive one.
 */
export const GUARD_STALE_AFTER_SEC = 15 * 60;

/** A checkedAt this far in the FUTURE can't be trusted either (a clock that
 *  jumped back, or a hand-edited file). Both sides read the same kernel clock,
 *  so this only needs to absorb rounding. */
const GUARD_FUTURE_TOLERANCE_SEC = 5 * 60;

/** The guard writes one short line; anything this large is not its file. */
const GUARD_STATUS_MAX_BYTES = 64 * 1024;

/**
 * What ops/livekit-guard.sh last wrote, passed through as written (version 1:
 * codes, counts and times — it never writes keys or addresses), plus two
 * fields the api adds. The guard's fields are documented in the script; the
 * ones the admin panel needs are typed here, all optional, because a newer or
 * older guard may add or lack any of them.
 */
export interface LivekitGuardStatus {
  version?: number;
  /** ISO time of the check, and the same as epoch seconds. */
  checkedAt?: string;
  checkedAtEpoch?: number;
  /** on | report | off */
  guard?: string;
  /** ok | starting | degraded | down | crash-loop | stopped | missing | auth |
   *  path | wan | external | voice-off | disabled | unknown */
  health?: string;
  advice?: string;
  uptimeSec?: number | null;
  rssMb?: number | null;
  lastRestart?: { at?: string; reason?: string; ok?: boolean | null } | null;
  restarts24h?: number;
  gaveUp?: boolean;
  gaveUpUntil?: string | null;
  occupancy?: Record<string, unknown>;
  preventive?: Record<string, unknown>;
  [field: string]: unknown;
  /** Added by the api: seconds since checkedAt (null when it can't be read). */
  ageSec: number | null;
  /** Added by the api: the guard hasn't checked in GUARD_STALE_AFTER_SEC, or
   *  its file can't be read — either way, nothing is watching the SFU. */
  stale: boolean;
  /** Added by the api, only when the file exists but isn't a status object. */
  unreadable?: true;
}

/**
 * The guard's last status, or null when it has never written one on this
 * server — not installed yet (scripts/doctor.sh --fix installs it), or a host
 * it can't run on (Docker Desktop, colima). Never throws.
 */
export async function readLivekitGuardStatus(now: number = Date.now()): Promise<LivekitGuardStatus | null> {
  const file = join(env.CONTROL_DIR, 'status', 'livekit.json');
  let raw: string;
  try {
    const s = await stat(file);
    if (!s.isFile()) return null;
    if (s.size > GUARD_STATUS_MAX_BYTES) return { ageSec: null, stale: true, unreadable: true };
    raw = await readFile(file, 'utf8');
  } catch {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // The guard replaces the file with a rename, so a half-written one isn't a
    // thing; this is a file someone else wrote.
    return { ageSec: null, stale: true, unreadable: true };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ageSec: null, stale: true, unreadable: true };
  }
  const status = parsed as Record<string, unknown>;

  // Prefer the epoch the guard wrote for exactly this; fall back to the ISO.
  let checkedMs: number | null = null;
  if (typeof status.checkedAtEpoch === 'number' && Number.isFinite(status.checkedAtEpoch)) {
    checkedMs = status.checkedAtEpoch * 1000;
  } else if (typeof status.checkedAt === 'string') {
    const t = Date.parse(status.checkedAt);
    if (Number.isFinite(t)) checkedMs = t;
  }
  const rawAgeSec = checkedMs === null ? null : Math.round((now - checkedMs) / 1000);
  const stale =
    rawAgeSec === null || rawAgeSec > GUARD_STALE_AFTER_SEC || rawAgeSec < -GUARD_FUTURE_TOLERANCE_SEC;

  return {
    ...status,
    ageSec: rawAgeSec === null ? null : Math.max(0, rawAgeSec),
    stale,
  };
}
