import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomInt } from 'node:crypto';

// Real gateway on a real http.Server, driven by a real ws client: one
// IDENTIFY/RESUME per socket at a time, and the per-socket frame budget.
// Proxy trust lets each test pick its own client IP via X-Real-IP, so the
// per-IP connect limit never carries over between tests. Env is read at
// import, so it is set BEFORE importing the app modules.
const ENV_KEYS = { TRUST_PROXY: 'true' };
const saved: Record<string, string | undefined> = {};
for (const [k, v] of Object.entries(ENV_KEYS)) {
  saved[k] = process.env[k];
  process.env[k] = v;
}

const { default: WebSocket } = await import('ws');
const { GatewayOp } = await import('@zekktris/shared/events');
const { attachGateway, detachGateway } = await import('../src/gateway/server');
const { registry } = await import('../src/gateway/registry');
const { createSession } = await import('../src/auth/sessions');
const { signAccessToken } = await import('../src/auth/tokens');
const { createUser, cleanupAll } = await import('./seed');
const { probeDb, closeDb } = await import('./db-available');

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping gateway frame-limit tests — no database reachable');
}

const freshIp = () => `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Result = { code: number; reason: string; ready: boolean; acks: number };

describe.runIf(dbReady)('gateway per-socket limits (integration)', () => {
  let server: Server;
  let url: string;

  beforeAll(async () => {
    server = createServer();
    attachGateway(server, { resetPresenceOnBoot: false });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/gateway`;
  });

  afterAll(async () => {
    detachGateway();
    await new Promise<void>((r) => server.close(() => r()));
    await cleanupAll();
    await closeDb();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  async function tokenFor(userId: bigint): Promise<string> {
    const { session } = await createSession({ userId, userAgent: 'vitest', ipAddress: null });
    return signAccessToken({ userId, sessionId: session.id });
  }

  /** Open a socket, run `onHello` when HELLO arrives, and report how the
   *  server ended it (or, after `openFor` ms, that it didn't). */
  function run(onHello: (ws: InstanceType<typeof WebSocket>) => void, openFor = 5_000): Promise<Result> {
    return new Promise((resolve) => {
      const ws = new WebSocket(url, { headers: { 'x-real-ip': freshIp() } });
      const out: Result = { code: 0, reason: '', ready: false, acks: 0 };
      const timer = setTimeout(() => {
        resolve({ ...out, code: -1, reason: 'still open' });
        ws.removeAllListeners();
        ws.on('error', () => {});
        ws.terminate();
      }, openFor);
      ws.on('error', () => {});
      ws.on('message', (raw) => {
        const f = JSON.parse(raw.toString()) as { op: number; t?: string };
        if (f.op === GatewayOp.HELLO) onHello(ws);
        else if (f.op === GatewayOp.HEARTBEAT_ACK) out.acks++;
        else if (f.op === GatewayOp.DISPATCH && f.t === 'READY') out.ready = true;
      });
      ws.on('close', (code, reason) => {
        clearTimeout(timer);
        resolve({ ...out, code, reason: reason.toString() });
      });
    });
  }

  it('a second IDENTIFY sent right behind the first closes the socket and registers nothing', async () => {
    const u = await createUser();
    const token = await tokenFor(u);
    const frame = JSON.stringify({ op: GatewayOp.IDENTIFY, d: { token } });
    const r = await run((ws) => {
      ws.send(frame);
      ws.send(frame);
    });
    expect(r.code).toBe(4005);
    expect(r.ready).toBe(false);
    // Let the first IDENTIFY finish its queries: it finds the socket closed
    // and must leave no connection indexed under the user.
    await sleep(1_500);
    expect(registry.byUserId(u)).toEqual([]);
    expect(registry.isUserLive(u)).toBe(false);
  });

  it('a RESUME racing an IDENTIFY is refused the same way', async () => {
    const u = await createUser();
    const token = await tokenFor(u);
    const r = await run((ws) => {
      ws.send(JSON.stringify({ op: GatewayOp.IDENTIFY, d: { token } }));
      ws.send(JSON.stringify({ op: GatewayOp.RESUME, d: { token, session_id: 'none', seq: 0 } }));
    });
    expect(r.code).toBe(4005);
    await sleep(1_500);
    expect(registry.byUserId(u)).toEqual([]);
  });

  it('closes a socket that floods heartbeats with 4008', async () => {
    const heartbeat = JSON.stringify({ op: GatewayOp.HEARTBEAT, d: null });
    const r = await run((ws) => {
      for (let i = 0; i < 1_000; i++) ws.send(heartbeat);
    });
    expect(r.code).toBe(4008);
    expect(r.reason).toBe('rate limited');
    expect(r.acks).toBeLessThan(1_000);
  });

  it('counts WebSocket pings against the same budget', async () => {
    const r = await run((ws) => {
      for (let i = 0; i < 1_000; i++) ws.ping();
    });
    expect(r.code).toBe(4008);
  });

  it('leaves a socket within its budget alone', async () => {
    const heartbeat = JSON.stringify({ op: GatewayOp.HEARTBEAT, d: null });
    const r = await run((ws) => {
      for (let i = 0; i < 50; i++) ws.send(heartbeat);
    }, 1_500);
    expect(r.reason).toBe('still open');
    expect(r.acks).toBeGreaterThan(0);
  });
});
