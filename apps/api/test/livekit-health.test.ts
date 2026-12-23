/**
 * LiveKit health: the shared failure classifier, the probe the LiveKit guard
 * runs (scripts/voice-health.ts), the line it prints, and the api's reader of
 * the guard's status file.
 *
 * No real SFU: the probe runs the real client (src/lib/livekit.ts) against a
 * local HTTP server that answers like LiveKit's Twirp API (or refuses, hangs,
 * errors), so what's tested is the code path production takes — the client,
 * its timeout, the error shapes Node's fetch actually produces.
 *
 * The voice_states half is counted against whatever database is reachable;
 * its exact numbers are pinned down in voice-guard-admin.integration.test.ts,
 * inside a transaction other test files can't disturb.
 */
import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { env } from '../src/env';
import { TwirpError } from '../src/lib/livekit';
import { classifyError, classifyErrorCode, withTimeout } from '../src/services/livekitDiagnostic';
import {
  GUARD_STALE_AFTER_SEC,
  probeVoiceHealth,
  readLivekitGuardStatus,
  type VoiceHealth,
} from '../src/services/livekitHealth';
import { formatVoiceHealthLine } from '../scripts/voice-health';
import { closeDb } from './db-available';

afterAll(async () => {
  await closeDb();
});

// ── The classifier ──────────────────────────────────────────────────────────

/** What Node's fetch throws for a network failure: the errno is on `cause`. */
function fetchFailed(code: string, message = `connect ${code} 127.0.0.1:7880`): Error {
  return new TypeError('fetch failed', { cause: Object.assign(new Error(message), { code }) });
}

describe('classifyErrorCode / classifyError (one classification, two readings)', () => {
  const URL_SHOWN = 'http://host.docker.internal:7880';

  const cases: Array<{ name: string; err: () => Promise<unknown> | unknown; code: string; prose: string }> = [
    { name: 'Twirp 401', err: () => new TwirpError('invalid token', 401, 'unauthenticated'), code: 'auth', prose: 'rejected the credentials (HTTP 401)' },
    { name: 'Twirp 403', err: () => new TwirpError('no permissions', 403, 'permission_denied'), code: 'auth', prose: 'rejected the credentials (HTTP 403)' },
    { name: 'Twirp 404', err: () => new TwirpError('bad route', 404, 'bad_route'), code: 'error', prose: 'returned 404 for the control API' },
    { name: 'Twirp 503', err: () => new TwirpError('draining', 503, 'unavailable'), code: 'http5xx', prose: 'returned HTTP 503' },
    { name: 'Twirp 502 from a proxy', err: () => new TwirpError('<html>', 502), code: 'http5xx', prose: 'returned HTTP 502' },
    // The SFU answered; "invalid" in its message is not a credentials problem.
    { name: 'Twirp 400 "invalid room name"', err: () => new TwirpError('invalid room name', 400, 'invalid_argument'), code: 'error', prose: 'returned HTTP 400' },
    { name: 'fetch failed: ECONNREFUSED', err: () => fetchFailed('ECONNREFUSED'), code: 'refused', prose: 'Connection refused at' },
    {
      // `localhost` → one attempt per address, wrapped in an AggregateError
      // whose own message is empty.
      name: 'fetch failed: AggregateError ECONNREFUSED',
      err: () =>
        new TypeError('fetch failed', {
          cause: Object.assign(
            new AggregateError([fetchFailed('ECONNREFUSED').cause, fetchFailed('ECONNREFUSED').cause], ''),
            { code: 'ECONNREFUSED' },
          ),
        }),
      code: 'refused',
      prose: 'Connection refused at',
    },
    { name: 'the client’s own timeout (TimeoutError)', err: () => new DOMException('The operation was aborted due to timeout', 'TimeoutError'), code: 'timeout', prose: 'Timed out reaching' },
    { name: 'AbortError', err: () => new DOMException('This operation was aborted', 'AbortError'), code: 'timeout', prose: 'Timed out reaching' },
    {
      name: 'our withTimeout guard',
      err: () => withTimeout(new Promise(() => {}), 5, 'LiveKit listRooms').catch((e: unknown) => e),
      code: 'timeout',
      prose: 'Timed out reaching',
    },
    { name: 'undici connect timeout', err: () => fetchFailed('UND_ERR_CONNECT_TIMEOUT', 'Connect Timeout Error'), code: 'timeout', prose: 'Timed out reaching' },
    { name: 'fetch failed: ENOTFOUND', err: () => fetchFailed('ENOTFOUND', 'getaddrinfo ENOTFOUND livekit.test'), code: 'error', prose: 'does not resolve' },
    { name: 'fetch failed: ECONNRESET', err: () => fetchFailed('ECONNRESET', 'read ECONNRESET'), code: 'error', prose: 'fetch failed (read ECONNRESET)' },
    {
      // Its code contains INVALID; it's a certificate problem, not the keys.
      name: 'TLS altname mismatch',
      err: () => fetchFailed('ERR_TLS_CERT_ALTNAME_INVALID', "Hostname/IP does not match certificate's altnames"),
      code: 'error',
      prose: 'TLS error reaching',
    },
    { name: 'self-signed certificate', err: () => fetchFailed('DEPTH_ZERO_SELF_SIGNED_CERT', 'self-signed certificate'), code: 'error', prose: 'TLS error reaching' },
    // A malformed LIVEKIT_HTTP_URL is not a key mismatch.
    { name: 'Invalid URL', err: () => Object.assign(new TypeError('Invalid URL'), { code: 'ERR_INVALID_URL' }), code: 'error', prose: 'Could not reach LiveKit at' },
    // A port in an address is not an HTTP status.
    { name: 'EHOSTUNREACH on port 4010', err: () => fetchFailed('EHOSTUNREACH', 'connect EHOSTUNREACH 10.0.0.1:4010'), code: 'error', prose: 'Could not reach LiveKit at' },
    // A transport error that still reads like a credentials problem.
    { name: 'plain "Unauthorized"', err: () => new Error('Unauthorized'), code: 'auth', prose: 'rejected the credentials —' },
    { name: 'a string', err: () => 'something odd', code: 'error', prose: 'Could not reach LiveKit at' },
  ];

  for (const c of cases) {
    it(`${c.name} → ${c.code}`, async () => {
      const err = await c.err();
      expect(classifyErrorCode(err)).toBe(c.code);
      const prose = classifyError(err, URL_SHOWN);
      expect(prose).toContain(c.prose);
    });
  }

  it('the code and the prose never disagree', async () => {
    const proseFor: Record<string, RegExp> = {
      auth: /rejected the credentials/,
      refused: /^Connection refused/,
      timeout: /^Timed out/,
      http5xx: /returned HTTP 5\d\d/,
    };
    for (const c of cases) {
      const err = await c.err();
      const code = classifyErrorCode(err);
      const prose = classifyError(err, URL_SHOWN);
      for (const [k, re] of Object.entries(proseFor)) {
        expect([c.name, k, re.test(prose)]).toEqual([c.name, k, code === k]);
      }
    }
  });

  it('never echoes URL credentials, though fetch quotes the whole URL in its error', async () => {
    // A real fetch, with credentials in the URL (LIVEKIT_HTTP_URL may carry
    // them): fetch refuses and puts the full URL in the message.
    const err = await fetch('https://APIKEY:SUPERSECRET@127.0.0.1:1/twirp/livekit.RoomService/ListRooms', {
      method: 'POST',
    }).catch((e: unknown) => e);
    expect(String((err as Error).message)).toContain('SUPERSECRET'); // the hazard is real
    const prose = classifyError(err, 'https://127.0.0.1:1');
    expect(prose).not.toContain('SUPERSECRET');
    expect(prose).not.toContain('APIKEY');
    expect(classifyErrorCode(err)).toBe('error');
  });
});

// ── The probe, against a fake SFU ───────────────────────────────────────────

interface FakeSfu {
  url: string;
  requests: Array<{ path: string; authorization: string | undefined }>;
  close: () => Promise<void>;
}

/** A local server answering like LiveKit's Twirp API (or not answering). */
async function fakeSfu(answer: (req: IncomingMessage, res: ServerResponse) => void): Promise<FakeSfu> {
  const requests: FakeSfu['requests'] = [];
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      requests.push({ path: req.url ?? '', authorization: req.headers.authorization });
      answer(req, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

const json = (status: number, body: unknown) => (_req: IncomingMessage, res: ServerResponse) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

/** A port with nothing listening on it. */
async function closedPort(): Promise<number> {
  const s = createNetServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

describe('probeVoiceHealth', () => {
  const saved = {
    http: env.LIVEKIT_HTTP_URL,
    key: env.LIVEKIT_API_KEY,
    secret: env.LIVEKIT_API_SECRET,
  };
  let sfu: FakeSfu | null = null;
  afterEach(async () => {
    env.LIVEKIT_HTTP_URL = saved.http;
    env.LIVEKIT_API_KEY = saved.key;
    env.LIVEKIT_API_SECRET = saved.secret;
    await sfu?.close();
    sfu = null;
  });

  /** Codes and counts only — none of these may ever appear in the result. */
  function expectNoSecrets(h: VoiceHealth, extra: string[] = []) {
    const blob = JSON.stringify(h);
    for (const s of [env.LIVEKIT_API_KEY, env.LIVEKIT_API_SECRET, '127.0.0.1', 'http', ...extra]) {
      if (s) expect(blob).not.toContain(s);
    }
  }

  function expectDbHalf(h: VoiceHealth) {
    // Whatever database this run has: either counted, or a code with nulls —
    // never a guess.
    expect(['ok', 'timeout', 'error']).toContain(h.db);
    if (h.db === 'ok') {
      expect(Number.isInteger(h.voiceStates)).toBe(true);
      expect(Number.isInteger(h.recentJoins)).toBe(true);
      expect(h.recentJoins!).toBeLessThanOrEqual(h.voiceStates!);
    } else {
      expect(h.voiceStates).toBeNull();
      expect(h.recentJoins).toBeNull();
    }
  }

  it('sums participants and publishers across rooms, signs the request, and returns no names or secrets', async () => {
    sfu = await fakeSfu(
      json(200, {
        rooms: [
          { sid: 'RM_1', name: 'g11-c22', num_participants: 3, num_publishers: 2, turn_password: 'turn-pw-1' },
          { sid: 'RM_2', name: 'dm-c33', num_participants: 2, num_publishers: 2, turn_password: 'turn-pw-2' },
          { sid: 'RM_3', name: 'g11-c44' },
        ],
      }),
    );
    env.LIVEKIT_HTTP_URL = sfu.url;
    const h = await probeVoiceHealth();
    expect(h).toMatchObject({ configured: true, sfu: 'ok', rooms: 3, participants: 5, publishers: 4 });
    expect(h.tookMs).toBeGreaterThanOrEqual(0);
    expectDbHalf(h);
    expectNoSecrets(h, ['g11-c22', 'dm-c33', 'RM_1', 'turn-pw-1', 'turn-pw-2']);
    // The real client's path: ListRooms, signed with our key (a JWT, not the secret).
    expect(sfu.requests).toHaveLength(1);
    expect(sfu.requests[0]!.path).toBe('/twirp/livekit.RoomService/ListRooms');
    expect(sfu.requests[0]!.authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(sfu.requests[0]!.authorization).not.toContain(env.LIVEKIT_API_SECRET!);
    // Exactly the documented keys, nothing else.
    expect(Object.keys(h).sort()).toEqual(
      ['configured', 'db', 'participants', 'publishers', 'recentJoins', 'rooms', 'sfu', 'tookMs', 'voiceStates'].sort(),
    );
  });

  it('no rooms is zero, not unknown', async () => {
    sfu = await fakeSfu(json(200, {}));
    env.LIVEKIT_HTTP_URL = sfu.url;
    expect(await probeVoiceHealth()).toMatchObject({ sfu: 'ok', rooms: 0, participants: 0, publishers: 0 });
  });

  it('401 and 403 are auth', async () => {
    for (const [status, code] of [
      [401, 'unauthenticated'],
      [403, 'permission_denied'],
    ] as const) {
      sfu = await fakeSfu(json(status, { code, msg: 'no' }));
      env.LIVEKIT_HTTP_URL = sfu.url;
      const h = await probeVoiceHealth();
      expect(h).toMatchObject({ configured: true, sfu: 'auth', rooms: null, participants: null, publishers: null });
      expectNoSecrets(h);
      await sfu.close();
      sfu = null;
    }
  });

  it('a 5xx is http5xx; a 404 (not the Twirp API) is error', async () => {
    sfu = await fakeSfu(json(503, { code: 'unavailable', msg: 'draining' }));
    env.LIVEKIT_HTTP_URL = sfu.url;
    expect((await probeVoiceHealth()).sfu).toBe('http5xx');
    await sfu.close();
    sfu = await fakeSfu((_req, res) => {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('404 page not found');
    });
    env.LIVEKIT_HTTP_URL = sfu.url;
    expect((await probeVoiceHealth()).sfu).toBe('error');
  });

  it('nothing listening is refused', async () => {
    env.LIVEKIT_HTTP_URL = `http://127.0.0.1:${await closedPort()}`;
    const h = await probeVoiceHealth();
    expect(h).toMatchObject({ configured: true, sfu: 'refused', participants: null });
    expectNoSecrets(h);
  });

  it('an SFU that never answers is a timeout, within the probe budget', async () => {
    let hungUp = false;
    sfu = await fakeSfu((_req, res) => {
      /* accept, never answer */
      res.on('close', () => (hungUp = true));
    });
    env.LIVEKIT_HTTP_URL = sfu.url;
    const started = Date.now();
    const h = await probeVoiceHealth();
    expect(h.sfu).toBe('timeout');
    expect(h.participants).toBeNull();
    // The client's own 3 s abort (SFU_ADMIN_CLIENT_OPTIONS), well inside the
    // CLI's 8 s cap.
    expect(Date.now() - started).toBeGreaterThan(2500);
    expect(Date.now() - started).toBeLessThan(5000);
    // It hung up, too. The probe's own guard would only have stopped waiting.
    await vi.waitFor(() => expect(hungUp).toBe(true));
    expectDbHalf(h);
  });

  it('without a key, a secret or a URL it is unconfigured, and the SFU is not called', async () => {
    sfu = await fakeSfu(json(200, { rooms: [] }));
    env.LIVEKIT_HTTP_URL = sfu.url;
    env.LIVEKIT_API_KEY = undefined;
    const h = await probeVoiceHealth();
    expect(h).toMatchObject({ configured: false, sfu: 'unconfigured', rooms: null, participants: null });
    expect(sfu.requests).toHaveLength(0);
    expectDbHalf(h);
  });
});

// ── The line the guard parses ───────────────────────────────────────────────

describe('formatVoiceHealthLine', () => {
  const sample: VoiceHealth = {
    configured: true,
    sfu: 'ok',
    rooms: 2,
    participants: 3,
    publishers: 1,
    db: 'ok',
    voiceStates: 4,
    recentJoins: 0,
    tookMs: 41,
  };

  it('is one flat line, fixed order, every key once', () => {
    const line = formatVoiceHealthLine(sample);
    expect(line).toBe(
      '{"configured":true,"sfu":"ok","rooms":2,"participants":3,"publishers":1,"db":"ok","voiceStates":4,"recentJoins":0,"tookMs":41}',
    );
    expect(line).not.toContain('\n');
    // Nothing but the documented fields, whatever the object carries.
    const extra = { ...sample, roomNames: ['g1-c2'], secret: 'x' } as unknown as VoiceHealth;
    expect(formatVoiceHealthLine(extra)).toBe(line);
  });

  // The guard reads the line with sed, not a JSON parser (scripts/lib/
  // livekit-status.sh — no jq on Unraid). Run its real helpers on our line.
  const lib = fileURLToPath(new URL('../../../scripts/lib/livekit-status.sh', import.meta.url));
  const haveBash = (() => {
    try {
      execFileSync('bash', ['-c', 'true']);
      return true;
    } catch {
      return false;
    }
  })();
  it.runIf(haveBash && existsSync(lib))('parses with the guard’s own sed helpers', () => {
    const read = (line: string) =>
      execFileSync(
        'bash',
        [
          '-c',
          'source "$1"; printf "%s|%s|%s|%s|%s|%s" "$(lk_str "$2" sfu)" "$(lk_bool "$2" configured)" "$(lk_num "$2" participants)" "$(lk_num "$2" recentJoins)" "$(lk_num "$2" voiceStates)" "$(lk_str "$2" db)"',
          '_',
          lib,
          line,
        ],
        { encoding: 'utf8' },
      );
    expect(read(formatVoiceHealthLine(sample))).toBe('ok|true|3|0|4|ok');
    // Unknowns are null → empty for the guard, never a number it could act on.
    const down: VoiceHealth = {
      ...sample,
      sfu: 'timeout',
      rooms: null,
      participants: null,
      publishers: null,
      db: 'error',
      voiceStates: null,
      recentJoins: null,
    };
    expect(read(formatVoiceHealthLine(down))).toBe('timeout|true||||error');
    // The guard's own selector for "the api's line".
    const selector = /^[\s]*\{.*"sfu"[\s]*:/;
    expect(selector.test(formatVoiceHealthLine(sample))).toBe(true);
  });
});

// ── The guard's status file ─────────────────────────────────────────────────

describe('readLivekitGuardStatus', () => {
  const savedDir = env.CONTROL_DIR;
  let dir: string;
  const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);
  const nowSec = Math.floor(NOW / 1000);
  const file = () => join(dir, 'status', 'livekit.json');

  /** One line, shaped exactly like ops/livekit-guard.sh's status_json. */
  function guardLine(checkedAtEpoch: number, extra: Record<string, unknown> = {}): string {
    const iso = new Date(checkedAtEpoch * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    return `${JSON.stringify({
      version: 1,
      checkedAt: iso,
      checkedAtEpoch,
      guard: 'on',
      health: 'ok',
      skipped: null,
      action: 'none',
      uptimeSec: 86400,
      rssMb: 212,
      occupancy: { known: true, rooms: 0, participants: 0, publishers: 0, voiceStates: 0, recentJoins: 0 },
      lastRestart: { at: '2026-12-01T05:10:00Z', reason: 'preventive', ok: true },
      restarts24h: 0,
      gaveUp: false,
      preventive: { everyDays: 7, window: '05:00-06:00', tz: 'UTC', due: false, blockedBy: null },
      ...extra,
    })}\n`;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'zk-guard-status-'));
    mkdirSync(join(dir, 'status'));
    env.CONTROL_DIR = dir;
  });
  afterEach(() => {
    env.CONTROL_DIR = savedDir;
    rmSync(dir, { recursive: true, force: true });
  });

  it('is null when the guard has never written one', async () => {
    expect(await readLivekitGuardStatus(NOW)).toBeNull();
    rmSync(join(dir, 'status'), { recursive: true });
    expect(await readLivekitGuardStatus(NOW)).toBeNull();
  });

  it('passes a fresh status through, with its age', async () => {
    writeFileSync(file(), guardLine(nowSec - 120));
    const s = await readLivekitGuardStatus(NOW);
    expect(s).toMatchObject({
      version: 1,
      health: 'ok',
      stale: false,
      ageSec: 120,
      lastRestart: { reason: 'preventive' },
      preventive: { window: '05:00-06:00', tz: 'UTC' },
    });
  });

  it(`is stale past ${GUARD_STALE_AFTER_SEC / 60} minutes — the guard has stopped (an Unraid reboot wiping cron)`, async () => {
    writeFileSync(file(), guardLine(nowSec - GUARD_STALE_AFTER_SEC));
    expect(await readLivekitGuardStatus(NOW)).toMatchObject({ stale: false, ageSec: GUARD_STALE_AFTER_SEC });
    writeFileSync(file(), guardLine(nowSec - GUARD_STALE_AFTER_SEC - 1));
    expect(await readLivekitGuardStatus(NOW)).toMatchObject({ stale: true, ageSec: GUARD_STALE_AFTER_SEC + 1 });
    writeFileSync(file(), guardLine(nowSec - 3 * 86400));
    expect(await readLivekitGuardStatus(NOW)).toMatchObject({ stale: true, ageSec: 3 * 86400, health: 'ok' });
  });

  it('falls back to the ISO time when there is no epoch', async () => {
    writeFileSync(file(), JSON.stringify({ version: 1, checkedAt: new Date(NOW - 30_000).toISOString(), health: 'down' }));
    expect(await readLivekitGuardStatus(NOW)).toMatchObject({ stale: false, ageSec: 30, health: 'down' });
  });

  it('does not trust a time far in the future, or no time at all', async () => {
    writeFileSync(file(), guardLine(nowSec + 3600));
    expect(await readLivekitGuardStatus(NOW)).toMatchObject({ stale: true, ageSec: 0 });
    writeFileSync(file(), guardLine(nowSec + 30)); // rounding-sized: fine
    expect(await readLivekitGuardStatus(NOW)).toMatchObject({ stale: false, ageSec: 0 });
    writeFileSync(file(), JSON.stringify({ version: 1, health: 'ok' }));
    expect(await readLivekitGuardStatus(NOW)).toMatchObject({ stale: true, ageSec: null });
  });

  it('a file that is not a status object reads as unreadable (and stale), never as healthy', async () => {
    for (const body of ['{"version":1,"checked', '[1,2]', 'null', '']) {
      writeFileSync(file(), body);
      expect([body, await readLivekitGuardStatus(NOW)]).toEqual([
        body,
        { ageSec: null, stale: true, unreadable: true },
      ]);
    }
    writeFileSync(file(), `{"pad":"${'x'.repeat(70 * 1024)}"}`);
    expect(await readLivekitGuardStatus(NOW)).toEqual({ ageSec: null, stale: true, unreadable: true });
  });

  it('the api’s own fields win over anything the file says about them', async () => {
    writeFileSync(file(), guardLine(nowSec - 3600, { stale: false, ageSec: 1 }));
    expect(await readLivekitGuardStatus(NOW)).toMatchObject({ stale: true, ageSec: 3600 });
  });
});
