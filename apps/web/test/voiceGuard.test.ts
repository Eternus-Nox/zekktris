import { describe, expect, it } from 'vitest';
import type { AdminVoiceLive, HostBackupStatus, VoiceGuardStatus } from '@zekktris/client';
import {
  checkedAgo,
  fmtDuration,
  restartConfirmText,
  restartJobText,
  voiceGuardView,
} from '../src/lib/voiceGuard';

// Admin → Backup & Maintenance → Voice server: the LiveKit guard's status
// file (ops/livekit-guard.sh status_json, passed through by GET
// /admin/backups as `voiceGuard`) in words.

/** A healthy check, as the guard writes it, plus the api's ageSec/stale. */
function healthy(extra: Partial<VoiceGuardStatus> = {}): VoiceGuardStatus {
  return {
    version: 1,
    checkedAt: '2026-12-08T10:00:00Z',
    checkedAtEpoch: 1796724000,
    guard: 'on',
    health: 'ok',
    skipped: null,
    action: 'none',
    actionReason: null,
    advice: null,
    container: 'running',
    startedAt: '2026-12-04T05:10:00Z',
    uptimeSec: 4 * 86400 + 2 * 3600,
    rssMb: 112,
    openFiles: 61,
    occupancy: {
      known: true,
      rooms: 0,
      participants: 0,
      publishers: 0,
      voiceStates: 0,
      recentJoins: 0,
    },
    wan: 'ok',
    lastRestart: null,
    restarts24h: 0,
    autoRestarts24h: 0,
    nextAutoRestartAt: null,
    gaveUp: false,
    gaveUpUntil: null,
    preventive: {
      everyDays: 7,
      rssLimitMb: 1024,
      window: '05:00-06:00',
      tz: 'CET',
      utcOffset: '+0100',
      inWindow: false,
      due: false,
      dueReason: null,
      dueAt: '2026-12-11T05:10:00Z',
      overdue: false,
      blockedBy: null,
      nextWindowAt: '2026-12-09T04:00:00Z',
    },
    ageSec: 180,
    stale: false,
    ...extra,
  };
}

function live(participants: number, status: AdminVoiceLive['status'] = 'ok'): AdminVoiceLive {
  return {
    status,
    error: null,
    totals: {
      rooms: participants > 0 ? 1 : 0,
      participants,
      publishers: participants,
      ghosts: 0,
      orphans: 0,
    },
    rooms: [],
    tookMs: 12,
    generatedAt: '2026-12-08T10:00:00Z',
  };
}

function job(
  exitCode: number,
  output = '',
  action = 'livekit-restart',
): NonNullable<HostBackupStatus['lastJob']> {
  return {
    action,
    startedAt: '2026-12-08T10:00:00+00:00',
    finishedAt: '2026-12-08T10:00:09+00:00',
    exitCode,
    ok: exitCode === 0,
    output,
  };
}

describe('voice guard: times', () => {
  it('reads durations like the rest of the admin panel', () => {
    expect(fmtDuration(42)).toBe('42s');
    expect(fmtDuration(12 * 60)).toBe('12m');
    expect(fmtDuration(2 * 3600 + 5 * 60)).toBe('2h 5m');
    expect(fmtDuration(3 * 86400 + 4 * 3600)).toBe('3d 4h');
  });

  it('says when it last checked', () => {
    expect(checkedAgo(20)).toBe('checked just now');
    expect(checkedAgo(4 * 60 + 10)).toBe('checked 4 min ago');
    expect(checkedAgo(3 * 3600)).toBe('checked 3h 0m ago');
    expect(checkedAgo(null)).toBe('never checked');
  });
});

describe('voice guard: the row', () => {
  it('a healthy server: green pill, the facts, the next weekly restart', () => {
    const v = voiceGuardView(healthy());
    expect(v.pill).toEqual({ label: 'Healthy', tone: 'ok' });
    expect(v.notRunning).toBe(false);
    expect(v.facts).toBe('checked 3 min ago · up 4d 2h · 112 MB · nobody in a call');
    expect(v.notes).toEqual([]);
    expect(v.lastRestart).toBeNull();
    expect(v.preventive).toMatch(
      /^Weekly restart after .+, in 05:00–06:00 host time \(CET, UTC\+0100\), only while nobody is in a call$/,
    );
    expect(v.canRestart).toBe(true);
  });

  it('stale: a red "guard not running" that says how to bring it back', () => {
    const v = voiceGuardView(healthy({ stale: true, ageSec: 3 * 3600 }));
    expect(v.pill).toEqual({ label: 'Guard not running', tone: 'bad' });
    expect(v.notRunning).toBe(true);
    expect(v.notes[0]!.tone).toBe('bad');
    expect(v.notes[0]!.text).toContain('3h 0m ago');
    expect(v.notes[0]!.text).toContain('Check & repair setup');
    expect(v.notes[0]!.text).toContain('sudo ./scripts/doctor.sh --fix');
    // Still worth a restart from here: the agent does that, not the guard's cron.
    expect(v.canRestart).toBe(true);
  });

  it('an unreadable status file is a red state too', () => {
    const v = voiceGuardView({ ageSec: null, stale: true, unreadable: true });
    expect(v.pill).toEqual({ label: 'Status unreadable', tone: 'bad' });
    expect(v.notRunning).toBe(true);
  });

  it('names the problems a restart cannot fix, with what to run', () => {
    expect(
      voiceGuardView(healthy({ health: 'auth', advice: 'apply-env' })).notes[0]!.text,
    ).toContain('docker compose up -d livekit api');
    expect(voiceGuardView(healthy({ health: 'stopped', advice: 'start-livekit' })).pill).toEqual({
      label: 'Stopped',
      tone: 'bad',
    });
    expect(
      voiceGuardView(healthy({ health: 'crash-loop', advice: 'check-logs' })).notes[0]!.text,
    ).toContain('docker logs --tail 50 zekktris-livekit');
  });

  it('gave up: says until when, and how to reset (once, not twice)', () => {
    const v = voiceGuardView(
      healthy({
        health: 'down',
        gaveUp: true,
        gaveUpUntil: '2026-12-09T07:25:00Z',
        advice: 'reset-guard',
      }),
    );
    expect(v.pill.tone).toBe('bad');
    expect(v.notes).toHaveLength(1);
    expect(v.notes[0]!.text).toContain('sudo ops/livekit-guard.sh --reset');
  });

  it('the last restart, with why', () => {
    const v = voiceGuardView(
      healthy({
        lastRestart: { at: '2026-12-06T04:12:00Z', reason: 'preventive', ok: true },
        restarts24h: 1,
      }),
    );
    expect(v.lastRestart).toMatch(/^Last restart .+ — weekly restart · 1 in the last 24 h$/);
    const failed = voiceGuardView(
      healthy({ lastRestart: { at: '2026-12-06T04:12:00Z', reason: 'down', ok: false } }),
    );
    expect(failed.lastRestart).toMatch(/it stopped answering — it did NOT come back$/);
  });

  it('a due weekly restart says what holds it', () => {
    const due = (blockedBy: string | null, extra = {}) =>
      voiceGuardView(
        healthy({
          preventive: {
            ...healthy().preventive!,
            due: true,
            dueReason: 'uptime',
            blockedBy,
            ...extra,
          },
        }),
      ).preventive;
    expect(due('participants')).toBe('Weekly restart due — held: someone is in a call');
    expect(due('recent-joins')).toBe(
      'Weekly restart due — held: someone joined a call in the last 10 minutes',
    );
    expect(due('config-changed', { overdue: true })).toBe(
      'Weekly restart due — held: the LiveKit config changed since it started — overdue',
    );
    expect(due('outside-window')).toMatch(
      /^Weekly restart due — next window .+, only while nobody is in a call$/,
    );
    expect(due(null)).toBe(
      'Weekly restart due — it happens at the next check in 05:00–06:00 host time (CET, UTC+0100)',
    );
  });

  it('a different cadence, or none', () => {
    const every = (everyDays: number) =>
      voiceGuardView(healthy({ preventive: { ...healthy().preventive!, everyDays, dueAt: null } }))
        .preventive;
    expect(every(14)).toBe(
      'Restart every 14 days in 05:00–06:00 host time (CET, UTC+0100), only while nobody is in a call',
    );
    expect(every(0)).toBe(
      'Weekly restart off; it still restarts in 05:00–06:00 host time (CET, UTC+0100) if LiveKit holds over 1024 MB with nobody in a call',
    );
  });

  it('LiveKit Cloud or voice off: nothing to restart here', () => {
    for (const health of ['external', 'voice-off']) {
      const v = voiceGuardView(healthy({ health, uptimeSec: null, rssMb: null, occupancy: null }));
      expect(v.canRestart).toBe(false);
      expect(v.preventive).toBeNull();
      expect(v.pill.tone).toBe('muted');
    }
  });

  it('a skipped check and report-only mode are said quietly', () => {
    const v = voiceGuardView(healthy({ skipped: 'paused', guard: 'report' }));
    expect(v.notes.map((n) => n.tone)).toEqual(['muted', 'muted']);
    expect(v.notes[0]!.text).toContain('control/paused');
    expect(v.notes[1]!.text).toContain('LIVEKIT_GUARD=report');
  });

  it('switched off: says so, keeps the restart button, shows no weekly restart', () => {
    const v = voiceGuardView(
      healthy({ health: 'disabled', guard: 'off', uptimeSec: null, rssMb: null }),
    );
    expect(v.pill).toEqual({ label: 'Guard off', tone: 'muted' });
    expect(v.notes.map((n) => n.text).join(' ')).toContain('LIVEKIT_GUARD=off');
    expect(v.preventive).toBeNull();
    expect(v.canRestart).toBe(true);
  });

  it('a code from a newer guard reads as itself', () => {
    expect(voiceGuardView(healthy({ health: 'brand-new' })).pill).toEqual({
      label: 'brand-new',
      tone: 'muted',
    });
  });
});

describe('voice guard: restarting from the panel', () => {
  it('the confirm says who is in a call right now', () => {
    expect(restartConfirmText(live(0))).toContain('Nobody is in a call right now.');
    expect(restartConfirmText(live(1))).toContain('1 person is in a call right now.');
    expect(restartConfirmText(live(3))).toContain('3 people are in calls right now.');
    expect(restartConfirmText(live(0, 'error'))).toContain("Couldn't tell who is in a call");
    expect(restartConfirmText(null)).toContain("Couldn't tell who is in a call");
    expect(restartConfirmText(live(3))).toContain('drops for a few seconds');
  });

  it("the last restart job: the guard's own verdict, else its exit code", () => {
    expect(
      restartJobText(job(0, 'Restarting…\nRestarted in 7s — LiveKit answers again.\n')),
    ).toMatchObject({
      tone: 'ok',
      text: expect.stringMatching(/Restarted in 7s — LiveKit answers again\.$/),
    });
    expect(
      restartJobText(
        job(
          75,
          'Not restarted: the voice server was restarted 30s ago and may still be settling. Try again after 05:22.',
        ),
      )!.tone,
    ).toBe('warn');
    expect(restartJobText(job(75))!.text).toContain('under 2 minutes');
    expect(restartJobText(job(69))!.text).toContain('nothing to restart');
    expect(restartJobText(job(64, 'ignored unknown action: livekit-restart'))).toMatchObject({
      tone: 'bad',
      text: expect.stringContaining('update the server first'),
    });
    expect(restartJobText(job(1))!.text).toContain('FAILED (exit 1)');
    expect(restartJobText(job(0, '', 'backup'))).toBeNull();
    expect(restartJobText(null)).toBeNull();
  });
});
