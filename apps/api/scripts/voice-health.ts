/**
 * Print the api's view of voice health as ONE JSON line.
 * ------------------------------------------------------
 * ops/livekit-guard.sh runs this inside the api container on every check:
 *
 *   docker exec -u node -w /app/apps/api -e LOG_LEVEL=warn zekktris-api \
 *     node --import tsx/esm scripts/voice-health.ts
 *
 * and an operator can run it the same way, or with
 * `docker compose exec -w /app/apps/api api node --import tsx/esm scripts/voice-health.ts`.
 * It lives in the container, not on the host, because the LiveKit secret does:
 * the ListRooms request is signed here, so no secret is ever on the host's
 * command line. Ships with the image through the Dockerfile's existing
 * `COPY apps/api/scripts`.
 *
 * Output: one line on stdout, printed last, e.g.
 *
 *   {"configured":true,"sfu":"ok","rooms":1,"participants":2,"publishers":2,"db":"ok","voiceStates":2,"recentJoins":0,"tookMs":41}
 *
 * See VoiceHealth in src/services/livekitHealth.ts for the fields — codes and
 * counts only, never a URL, a key or a name. The guard picks the line out with
 * sed patterns (no jq on Unraid): keep it ONE flat line with every key unique.
 *
 * Hard cap: 8 seconds from start, whatever hangs — a slow import on a starved
 * CPU, a connection that won't close. If the probe has answered by then, its
 * line is what gets printed. If it hasn't, the line has NO "sfu" key, which
 * the guard reads as "the api's probe is unavailable": occupancy unknown, so no
 * preventive restart, and no strike against LiveKit for what may well be the
 * api's own trouble. (An "sfu":"timeout" there would count towards restarting
 * LiveKit, so it is only ever said about the SFU call itself.)
 *
 * Exit codes: 0 answered (whatever the codes say), 1 the probe itself failed,
 * 2 it hit the cap without an answer. An environment the api would refuse to
 * start with exits 1 before printing anything at all (env.ts exits on its
 * own) — no line, which the guard also reads as "unavailable".
 */

import { fileURLToPath } from 'node:url';
import type { VoiceHealth } from '../src/services/livekitHealth';

export const VOICE_HEALTH_CAP_MS = 8000;

/** The probe as the single line the guard parses. Field by field, in a fixed
 *  order, so nothing but these keys can ever reach the line. */
export function formatVoiceHealthLine(h: VoiceHealth): string {
  return JSON.stringify({
    configured: h.configured,
    sfu: h.sfu,
    rooms: h.rooms,
    participants: h.participants,
    publishers: h.publishers,
    db: h.db,
    voiceStates: h.voiceStates,
    recentJoins: h.recentJoins,
    tookMs: h.tookMs,
  });
}

/** Write the line, then exit — after the write has flushed, so a pipe gets the
 *  whole line even though we exit straight away. The fallback timer covers a
 *  reader that went away (the guard's own timeout killed `docker exec`). */
function printAndExit(line: string, code: number): void {
  process.exitCode = code;
  setTimeout(() => process.exit(code), 1000).unref();
  process.stdout.write(`${line}\n`, () => process.exit(code));
}

async function closeDbQuietly(): Promise<void> {
  try {
    const { closeDb } = await import('../src/db');
    await closeDb();
  } catch {
    // Never opened (the import itself failed), or already gone: nothing to do.
  }
}

function run(): void {
  const startedAt = Date.now();
  let answer: string | null = null;
  let done = false;

  // Armed before anything heavy is imported: the imports below are dynamic for
  // exactly this reason (a static import would run before this line).
  const cap = setTimeout(() => {
    if (done) return;
    done = true;
    if (answer) printAndExit(answer, 0);
    else printAndExit(JSON.stringify({ probe: 'gave-up', afterMs: VOICE_HEALTH_CAP_MS }), 2);
  }, VOICE_HEALTH_CAP_MS);

  void (async () => {
    let code = 0;
    let line: string;
    try {
      const { probeVoiceHealth } = await import('../src/services/livekitHealth');
      line = formatVoiceHealthLine(await probeVoiceHealth());
      answer = line;
    } catch (err) {
      // probeVoiceHealth never throws, so this is the import failing: a module
      // missing or broken in this image. (A bad environment never gets here —
      // env.ts prints which keys are wrong and exits by itself.) The line
      // printed has no "sfu", so the guard reads the probe as unavailable.
      // eslint-disable-next-line no-console
      console.error('voice-health:', err instanceof Error ? err.message : err);
      line = JSON.stringify({ probe: 'failed' });
      code = 1;
    }
    // Close the pool so Postgres sees a clean goodbye, not a dropped socket,
    // every five minutes — but never past the cap. The line goes out after
    // this, so it is the last thing on stdout even if a log line is written
    // while closing.
    const remaining = VOICE_HEALTH_CAP_MS - (Date.now() - startedAt) - 250;
    if (remaining > 0) {
      await Promise.race([closeDbQuietly(), new Promise((r) => setTimeout(r, remaining))]);
    }
    if (done) return;
    done = true;
    clearTimeout(cap);
    printAndExit(line, code);
  })();
}

// Only auto-run when invoked directly, not when imported by a test.
const invokedDirectly = process.argv[1] === fileURLToPath(import.meta.url);
if (invokedDirectly) run();
