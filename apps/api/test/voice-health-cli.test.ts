/**
 * scripts/voice-health.ts the way ops/livekit-guard.sh runs it: its own node
 * process under tsx, LOG_LEVEL=warn, the output read as text. What the guard
 * depends on:
 *   - exactly one line carrying "sfu" on stdout, last, which it picks out with
 *     `grep -E '^[[:space:]]*\{.*"sfu"[[:space:]]*:' | tail -1`;
 *   - the process ends by itself, quickly, whatever the SFU does (the guard's
 *     `timeout 25` is a backstop, not the plan);
 *   - a broken api prints NO such line ("unavailable" to the guard), rather
 *     than a code that could count against LiveKit.
 *
 * The SFU is a local server answering like LiveKit's Twirp API.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

const apiDir = fileURLToPath(new URL('..', import.meta.url));
const GUARD_SELECTOR = /^[\s]*\{.*"sfu"[\s]*:/;

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

function runCli(env: Record<string, string | undefined>): Promise<Run> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', '@zekktris/tsconfig/run', 'scripts/voice-health.ts'], {
      cwd: apiDir,
      env: { ...process.env, LOG_LEVEL: 'warn', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    // Far past the script's own 8 s cap plus a cold start; only a hang
    // gets here.
    const killer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(killer);
      resolve({ code, stdout, stderr, ms: Date.now() - started });
    });
  });
}

let server: ReturnType<typeof createServer> | null = null;
async function fakeSfu(answer: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => answer(req, res));
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
afterEach(async () => {
  if (!server) return;
  const s = server;
  server = null;
  s.closeAllConnections();
  await new Promise<void>((r) => s.close(() => r()));
});

/** The line the guard would take, parsed. */
function guardLine(stdout: string): Record<string, unknown> {
  const lines = stdout.split('\n').filter((l) => GUARD_SELECTOR.test(l));
  expect(lines).toHaveLength(1);
  // …and it is the last thing printed.
  expect(stdout.trimEnd().split('\n').pop()).toBe(lines[0]);
  return JSON.parse(lines[0]!) as Record<string, unknown>;
}

describe('scripts/voice-health.ts', () => {
  it('prints one line with the counts and exits 0', async () => {
    const url = await fakeSfu((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ rooms: [{ name: 'g1-c2', num_participants: 2, num_publishers: 1 }] }));
    });
    const r = await runCli({ LIVEKIT_HTTP_URL: url });
    expect(r.code).toBe(0);
    // stderr may carry the runtime's own warnings (a newer Node has some), but
    // never the script's failure message.
    expect(r.stderr).not.toContain('voice-health:');
    const line = guardLine(r.stdout);
    expect(line).toMatchObject({ configured: true, sfu: 'ok', rooms: 1, participants: 2, publishers: 1 });
    expect(['ok', 'error', 'timeout']).toContain(line.db);
    expect(r.stdout).not.toContain('g1-c2');
    expect(r.stdout).not.toContain(process.env.LIVEKIT_API_SECRET!);
  });

  it('an SFU that never answers is "timeout", and the script still ends promptly', async () => {
    const url = await fakeSfu(() => {
      /* never answer */
    });
    const r = await runCli({ LIVEKIT_HTTP_URL: url });
    expect(r.code).toBe(0);
    expect(guardLine(r.stdout)).toMatchObject({ sfu: 'timeout', participants: null, rooms: null });
    // 3 s of SDK timeout plus process start — nowhere near the guard's 25 s.
    expect(r.ms).toBeLessThan(20_000);
  });

  it('an environment the api would refuse to start with prints no "sfu" line', async () => {
    const r = await runCli({ JWT_SECRET: 'too-short' });
    expect(r.code).toBe(1);
    expect(r.stdout.split('\n').some((l) => GUARD_SELECTOR.test(l))).toBe(false);
    expect(r.stderr).toContain('JWT_SECRET');
    expect(r.stderr).not.toContain('too-short');
  });
});
