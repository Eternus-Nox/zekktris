/**
 * The LiveKit guard, as the admin panel shows it
 * ----------------------------------------------
 * ops/livekit-guard.sh checks the bundled voice server every 5 minutes and
 * restarts it when it stops answering, gets stuck, can't be reached the way
 * calls reach it, or advertises an old WAN address — plus a weekly restart
 * in a quiet window, only while nobody is in a call. It writes what it found
 * to control/status/livekit.json, which GET /admin/backups passes through as
 * `voiceGuard` (packages/client VoiceGuardStatus), adding `ageSec` and
 * `stale` (no check for 15 minutes: nothing is watching the voice server —
 * usually an Unraid reboot that emptied root's crontab).
 *
 * Pure: the status in, the words out (test/voiceGuard.test.ts). The codes
 * are the guard's (its status_json); one this app doesn't know reads as
 * itself rather than breaking the row.
 */

import type { AdminVoiceLive, HostBackupStatus, VoiceGuardStatus } from '@zekktris/client';

export type GuardTone = 'ok' | 'warn' | 'bad' | 'muted';

export interface VoiceGuardView {
  /** The health pill. */
  pill: { label: string; tone: GuardTone };
  /** Nothing is watching the voice server (the red "guard not running"). */
  notRunning: boolean;
  /** "Checked 3 min ago · up 4d 2h · 112 MB · nobody in a call". */
  facts: string;
  /** What the admin should know or do, most important first. */
  notes: Array<{ text: string; tone: GuardTone }>;
  /** "Last restart Tue 5:12 AM — weekly restart · 1 in the last 24 h". */
  lastRestart: string | null;
  /** The weekly restart's state. */
  preventive: string | null;
  /** Whether the Restart button makes sense: there is a bundled voice
   *  server the guard runs against (not LiveKit Cloud, not voice off). */
  canRestart: boolean;
}

const HEALTH: Record<string, { label: string; tone: GuardTone }> = {
  ok: { label: 'Healthy', tone: 'ok' },
  starting: { label: 'Starting', tone: 'warn' },
  degraded: { label: 'Degraded', tone: 'warn' },
  down: { label: 'Not answering', tone: 'bad' },
  'crash-loop': { label: 'Crash loop', tone: 'bad' },
  stopped: { label: 'Stopped', tone: 'bad' },
  missing: { label: 'No container', tone: 'bad' },
  auth: { label: 'Key mismatch', tone: 'bad' },
  path: { label: 'Unreachable from the app', tone: 'bad' },
  wan: { label: 'WAN address changed', tone: 'warn' },
  unknown: { label: 'Unknown', tone: 'muted' },
  external: { label: 'External (LiveKit Cloud)', tone: 'muted' },
  'voice-off': { label: 'Voice off', tone: 'muted' },
  disabled: { label: 'Guard off', tone: 'muted' },
};

/** Why the voice server was restarted (lastRestart.reason / actionReason). */
const REASON: Record<string, string> = {
  down: 'it stopped answering',
  'not-ready': 'it was stuck ("Not Ready")',
  path: "Caddy or the api couldn't reach it",
  wan: 'the WAN address changed',
  preventive: 'weekly restart',
  admin: 'from the admin panel',
  manual: 'by hand on the host',
};

/** What held a weekly restart that was due (preventive.blockedBy). */
const BLOCKED: Record<string, string> = {
  'report-only': 'LIVEKIT_GUARD=report only reports',
  'outside-window': 'waiting for the window',
  'gave-up': 'the guard has given up for now',
  unhealthy: "LiveKit isn't healthy",
  'occupancy-unknown': "it couldn't tell who is in a call",
  participants: 'someone is in a call',
  'recent-joins': 'someone joined a call in the last 10 minutes',
  'recently-busy': 'waiting for 15 quiet minutes',
  'config-changed': 'the LiveKit config changed since it started',
  budget: 'the restart budget is used up',
};

/** The guard's advice code, as something to do. */
const ADVICE: Record<string, string> = {
  'apply-env':
    "The api's LiveKit key or secret doesn't match the voice server's. A restart won't fix it; on the host: docker compose up -d livekit api",
  'start-livekit': "The voice server isn't running. On the host: docker compose up -d livekit",
  'check-logs': 'LiveKit keeps crashing. On the host: docker logs --tail 50 zekktris-livekit',
  'check-network':
    "Caddy or the api can't reach LiveKit though the host can, and a restart didn't fix it: a configuration problem (see Voice self-healing in the self-hosting guide).",
  'reset-guard':
    'The guard gave up after 4 automatic restarts in 24 hours. Fix the cause, then on the host: sudo ops/livekit-guard.sh --reset',
  'apply-config':
    "ops/livekit.yaml or the LiveKit entrypoint changed since it started, so the weekly restart won't apply it unattended. Restart it when you're ready.",
};

/** Why a check stopped early (skipped). */
const SKIPPED: Record<string, string> = {
  paused: 'paused (control/paused exists on the host)',
  'agent-job': 'the host agent was running a job',
  'update-running': 'an update or restore was running',
  'docker-unavailable': 'Docker was not answering',
};

/** "3d 4h", "2h 5m", "12m", "40s" — the admin panel's elapsed-time style. */
export function fmtDuration(s: number): string {
  const n = Math.max(0, Math.floor(s));
  if (n < 60) return `${n}s`;
  const d = Math.floor(n / 86400);
  const h = Math.floor((n % 86400) / 3600);
  const m = Math.floor((n % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

/** "checked just now" / "checked 4 min ago" / "checked 3h 0m ago". */
export function checkedAgo(ageSec: number | null | undefined): string {
  if (typeof ageSec !== 'number' || !Number.isFinite(ageSec)) return 'never checked';
  if (ageSec < 60) return 'checked just now';
  if (ageSec < 3600) return `checked ${Math.floor(ageSec / 60)} min ago`;
  return `checked ${fmtDuration(ageSec)} ago`;
}

/** A guard timestamp (ISO UTC) in the viewer's own time, or null. */
function when(isoTime: string | null | undefined): string | null {
  if (typeof isoTime !== 'string') return null;
  const t = Date.parse(isoTime);
  if (!Number.isFinite(t)) return null;
  return new Date(t).toLocaleString([], {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** The window in the host's own time: "05:00–06:00 host time (CET, UTC+0100)". */
function windowText(p: NonNullable<VoiceGuardStatus['preventive']>): string {
  const w = str(p.window)?.replace('-', '–') ?? '05:00–06:00';
  const zone = [str(p.tz), str(p.utcOffset) ? `UTC${p.utcOffset}` : null]
    .filter(Boolean)
    .join(', ');
  return `${w} host time${zone ? ` (${zone})` : ''}`;
}

/** The weekly restart, in one line. */
function preventiveText(g: VoiceGuardStatus): string | null {
  const p = g.preventive;
  if (!p || typeof p !== 'object') return null;
  const every = num(p.everyDays);
  if (every === 0) {
    const rss = num(p.rssLimitMb);
    return rss
      ? `Weekly restart off; it still restarts in ${windowText(p)} if LiveKit holds over ${rss} MB with nobody in a call`
      : 'Weekly restart off (LIVEKIT_RESTART_EVERY_DAYS=0)';
  }
  const cadence = every === 7 || every === null ? 'Weekly restart' : `Restart every ${every} days`;
  const overdue = p.overdue === true ? ' — overdue' : '';
  if (p.due === true) {
    const held = str(p.blockedBy);
    const reason = p.dueReason === 'memory' ? ' (memory)' : '';
    if (!held)
      return `${cadence} due${reason} — it happens at the next check in ${windowText(p)}${overdue}`;
    if (held === 'outside-window') {
      const next = when(p.nextWindowAt);
      return `${cadence} due${reason} — ${next ? `next window ${next}` : `waits for ${windowText(p)}`}, only while nobody is in a call${overdue}`;
    }
    return `${cadence} due${reason} — held: ${BLOCKED[held] ?? held}${overdue}`;
  }
  const dueAt = when(p.dueAt);
  return dueAt
    ? `${cadence} after ${dueAt}, in ${windowText(p)}, only while nobody is in a call`
    : `${cadence} in ${windowText(p)}, only while nobody is in a call`;
}

/** Everything the Voice server row shows, from the guard's status. */
export function voiceGuardView(g: VoiceGuardStatus): VoiceGuardView {
  const health = str(g.health) ?? 'unknown';
  const external = health === 'external' || health === 'voice-off';
  const notes: VoiceGuardView['notes'] = [];

  if (g.unreadable) {
    return {
      pill: { label: 'Status unreadable', tone: 'bad' },
      notRunning: true,
      facts: 'control/status/livekit.json is there but is not the guard’s status file.',
      notes: [],
      lastRestart: null,
      preventive: null,
      canRestart: true,
    };
  }

  const pill = g.stale
    ? { label: 'Guard not running', tone: 'bad' as const }
    : (HEALTH[health] ?? { label: health, tone: 'muted' as const });

  if (g.stale) {
    notes.push({
      tone: 'bad',
      text:
        `The voice guard's last check was ${typeof g.ageSec === 'number' ? `${fmtDuration(g.ageSec)} ago` : 'too long ago'}, so nothing is watching the voice server. ` +
        'Usually an Unraid reboot took its cron line away. On the host: sudo ./scripts/doctor.sh --fix ' +
        '(Check & repair setup does the same while the maintenance agent runs — a reboot that took the guard usually took the agent too).',
    });
  }
  if (g.gaveUp === true) {
    const until = when(g.gaveUpUntil);
    notes.push({
      tone: 'bad',
      text: `Gave up after 4 automatic restarts in 24 hours${until ? `; none until ${until}` : ''} or until someone runs sudo ops/livekit-guard.sh --reset on the host.`,
    });
  }
  const advice = str(g.advice);
  if (advice && !(advice === 'reset-guard' && g.gaveUp === true)) {
    notes.push({
      tone: advice === 'apply-config' ? 'warn' : 'bad',
      text: ADVICE[advice] ?? advice,
    });
  }
  const skipped = str(g.skipped);
  if (skipped && !g.stale) {
    notes.push({
      tone: 'muted',
      text: `The last check was skipped: ${SKIPPED[skipped] ?? skipped}.`,
    });
  }
  if (g.guard === 'report' && !external) {
    notes.push({
      tone: 'muted',
      text: 'LIVEKIT_GUARD=report: it checks and reports, but never restarts on its own.',
    });
  }
  if (health === 'disabled') {
    notes.push({
      tone: 'muted',
      text: "LIVEKIT_GUARD=off: it doesn't check or restart the voice server on its own (Restart voice server still does).",
    });
  }
  if (g.action === 'waiting') {
    const next = when(g.nextAutoRestartAt);
    const reason = str(g.actionReason);
    notes.push({
      tone: 'warn',
      text: `A restart (${reason ? (REASON[reason] ?? reason) : 'needed'}) waits for the 30-minute gap since the last one${next ? ` — ${next}` : ''}.`,
    });
  }
  if (g.wan === 'persistent-mismatch') {
    notes.push({
      tone: 'muted',
      text: 'LiveKit keeps finding a different public address than the WAN lookups (multi-WAN or carrier-grade NAT?) — remembered, not restarted for.',
    });
  }

  const facts: string[] = [checkedAgo(g.ageSec)];
  const up = num(g.uptimeSec);
  if (up !== null && !external) facts.push(`up ${fmtDuration(up)}`);
  const rss = num(g.rssMb);
  if (rss !== null && !external) facts.push(`${rss} MB`);
  const occ = g.occupancy;
  if (occ && occ.known === true && !external) {
    const n = num(occ.participants) ?? 0;
    facts.push(
      n === 0 ? 'nobody in a call' : n === 1 ? '1 person in a call' : `${n} people in calls`,
    );
  }

  let lastRestart: string | null = null;
  const lr = g.lastRestart;
  if (lr && typeof lr === 'object') {
    const at = when(lr.at);
    if (at) {
      const reason = str(lr.reason);
      lastRestart = `Last restart ${at}${reason ? ` — ${REASON[reason] ?? reason}` : ''}${lr.ok === false ? ' — it did NOT come back' : ''}`;
      const n = num(g.restarts24h);
      if (n !== null && n > 0) lastRestart += ` · ${n} in the last 24 h`;
    }
  }

  return {
    pill,
    notRunning: g.stale === true,
    facts: facts.join(' · '),
    notes,
    lastRestart,
    // Switched off, the guard computes no weekly restart worth showing.
    preventive: external || health === 'disabled' ? null : preventiveText(g),
    canRestart: !external,
  };
}

/** The confirm before a restart: who it would cut off, from /admin/voice-live
 *  (null when that couldn't be read). */
export function restartConfirmText(live: AdminVoiceLive | null): string {
  let who: string;
  if (!live || live.status !== 'ok') {
    who = "Couldn't tell who is in a call right now (LiveKit didn't answer).";
  } else {
    const n = live.totals.participants;
    who =
      n === 0
        ? 'Nobody is in a call right now.'
        : n === 1
          ? '1 person is in a call right now.'
          : `${n} people are in calls right now.`;
  }
  return (
    `Restart the voice server?\n\n${who}\n\n` +
    'Every call in progress drops for a few seconds while the apps reconnect by themselves. ' +
    'The host agent runs it within a minute.'
  );
}

/** The last line a job printed: the guard ends a restart with its verdict
 *  ("Restarted in 7s — LiveKit answers again …", "Not restarted: … Try
 *  again after 05:22."). */
function lastLine(output: string | null | undefined): string | null {
  if (typeof output !== 'string') return null;
  const lines = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const last = lines[lines.length - 1];
  return last ? last.slice(0, 300) : null;
}

/** What the last livekit-restart job came to, in words. The guard's own
 *  last line says it best; without one, its exit code (0 restarted, 1
 *  failed, 69 nothing to restart, 75 too soon after the last restart or a
 *  check holding the lock). 64 is an agent older than the button. Null for
 *  any other job. */
export function restartJobText(
  job: HostBackupStatus['lastJob'],
): { text: string; tone: GuardTone } | null {
  if (!job || job.action !== 'livekit-restart') return null;
  const at = when(job.finishedAt);
  const lead = `Restart from here${at ? ` (${at})` : ''}:`;
  if (job.exitCode === 64) {
    return {
      text: `${lead} the host agent doesn't know this action yet — update the server first.`,
      tone: 'bad',
    };
  }
  const tone: GuardTone =
    job.exitCode === 0 ? 'ok' : job.exitCode === 69 || job.exitCode === 75 ? 'warn' : 'bad';
  const said = lastLine(job.output);
  if (said) return { text: `${lead} ${said}`, tone };
  switch (job.exitCode) {
    case 0:
      return { text: `${lead} done — LiveKit answers again.`, tone };
    case 75:
      return {
        text: `${lead} not done — the voice server was restarted under 2 minutes before, or a check was running. Try again shortly.`,
        tone,
      };
    case 69:
      return { text: `${lead} nothing to restart on this server.`, tone };
    default:
      return {
        text: `${lead} FAILED (exit ${job.exitCode}). On the host: docker logs --tail 50 zekktris-livekit`,
        tone,
      };
  }
}
