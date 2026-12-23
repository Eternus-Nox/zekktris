/**
 * One target with everything around it: its own Redis, LiveKit and way to
 * Postgres, and the clients that talk to it. Every world of a test file uses
 * the file's database.
 */
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, onTestFinished } from 'vitest';
import type { BaseClient } from './base-client';
import { Bus, to } from './bus';
import { Client, type ClientOptions } from './client';
import { databaseUrl, POSTGRES } from './databases';
import { Gate } from './gate';
import { FakeLiveKit } from './livekit';
import { freePort } from './ports';
import { PostgresRelay } from './postgres-relay';
import { RawClient, type RawOptions } from './raw-client';
import { FakeRedis } from './redis';
import { type Program, ServerProcess } from './server-process';
import * as settings from './settings';
import { claims, signIn, signToken } from './tokens';
import { eventually } from './wait';

export interface WorldOptions {
  /** More environment for the target and the API, on top of what production
   *  sets. `''` counts as not set, as in docker-compose. */
  env?: Record<string, string>;
  /** Shorter waits for the target. Without them it takes as long as in
   *  production. */
  seams?: {
    closeGraceMs?: number;
    voiceGraceMs?: number;
    resumeWindowMs?: number;
    bootGraceMs?: number;
    recheckMs?: number;
    /** false: leaves the status rows alone when it starts. */
    bootReset?: boolean;
  };
  /** On Node, runs the whole src/index.ts, for scenarios about starting and
   *  stopping. It has no seams. Rust runs its one program either way. */
  wholeApi?: boolean;
  /** For slow scenarios that run at the same time, in a describe.concurrent.
   *  Nothing is reset between them, so none may use faults or gates. */
  sideBySide?: boolean;
}

export interface ConnectOptions extends ClientOptions {
  /** Default: a new sign-in. */
  token?: string;
  /** Whether the device is in use; null doesn't say, like an old app. Default
   *  true. */
  active?: boolean | null;
}

export class World {
  readonly redis = new FakeRedis();
  readonly postgres = new PostgresRelay(POSTGRES);
  readonly livekit = new FakeLiveKit();
  readonly bus = new Bus(this.redis);
  /** There from start() on. */
  target!: ServerProcess;

  private api: ServerProcess | null = null;
  private clients: BaseClient[] = [];
  private gates: Gate[] = [];

  constructor(private readonly options: WorldOptions = {}) {
    if (options.wholeApi && options.seams) throw new Error('src/index.ts has no seams');
  }

  async start(): Promise<void> {
    await Promise.all([this.redis.start(), this.postgres.start(), this.livekit.start()]);
    const port = await freePort();
    this.target = new ServerProcess(
      `the ${settings.TARGET} target`,
      port,
      this.targetProgram(port),
    );
    try {
      await this.startTarget();
    } catch (error) {
      await this.stopStandIns();
      throw error;
    }
  }

  /** Starts the target again after `world.target.stop()` or `.kill()`. */
  async startTarget(): Promise<void> {
    await this.startServer(this.target);
    await this.warmUpLimits();
  }

  /** The whole API on the same database and Redis, for scenarios that begin with
   *  a REST call. No client connects to its gateway. It runs on for the scenarios
   *  after this one; they get it by calling this again. */
  async startApi(): Promise<Api> {
    if (!this.api) {
      const port = await freePort();
      const env = {
        ...this.environment(port),
        WORKER_ID: String(settings.WORKER_ID.api),
        // Beside Rust it leaves all connections to the gateway (src/env.ts).
        GATEWAY: settings.TARGET === 'rust' ? 'rust-gateway' : '',
      };
      this.api = new ServerProcess('the API', port, { ...nodeProgram('src/index.ts'), env });
    }
    if (!this.api.pid) await this.startServer(this.api);
    return new Api(this.api);
  }

  /** After the last scenario. */
  async stop(): Promise<void> {
    const { violations, faults } = await this.settle();
    await (faults ? this.killServers() : this.stopServers()).finally(() => this.stopStandIns());
    failOn('the gateway did what it must never do', violations);
    failOn("the Redis stand-in doesn't know", this.redis.unknown);
  }

  /** Somebody opens the app on one more device. Resolves when it is up: READY
   *  came, and then its own status, which goes out last. Others may still be on
   *  their way to hearing of it: fence them before you count their frames. */
  async connect(userId: bigint, options: ConnectOptions = {}): Promise<Client> {
    return this.identify(await this.open(options), userId, options);
  }

  /** The same with the rude client, which may stop reading or fall silent. */
  async connectRaw(userId: bigint, options: ConnectOptions = {}): Promise<RawClient> {
    return this.identify(await this.openRaw(options), userId, options);
  }

  /** `previous` comes back on a new socket. Resolves when it is up: RESUMED came,
   *  and then its own status. `seq` is the last number it claims to have seen,
   *  if not the true one. */
  async resume(
    previous: BaseClient,
    { seq = previous.seq, ...options }: ConnectOptions & { seq?: number } = {},
  ): Promise<Client> {
    const client = await this.open({ device: previous.device, ...options });
    client.user = previous.user;
    client.resume(options.token ?? previous.token, previous.sessionId, seq, options.active);
    await isUp(client, 'RESUMED');
    return client;
  }

  /** A socket that has had HELLO and not said anything yet. */
  async open(options?: ClientOptions): Promise<Client> {
    return this.keep(await Client.open(this.target.port, options));
  }

  /** A rude client and what its upgrade request got, a socket or a refusal. */
  async openRaw(options?: RawOptions): Promise<RawClient> {
    return this.keep(await RawClient.open(this.target.port, options));
  }

  /** Resolves when all that was published so far has been dealt with. The bus
   *  keeps its order: what these clients don't have by now was never sent. Only
   *  what waits for the database (a visibility change, a status) may still come. */
  async fence(...clients: BaseClient[]): Promise<void> {
    const id = randomUUID();
    for (const user of new Set(clients.map((client) => client.user))) {
      if (user === null) throw new Error('a fence needs clients that are signed in');
      this.bus.publish('FENCE', { id }, to.user(user));
    }
    await Promise.all(clients.map((client) => client.event('FENCE', { id })));
  }

  /** Nobody can read this table until the gate opens: see gate.ts. */
  async gate(table: string): Promise<Gate> {
    const gate = await Gate.close(table);
    this.gates.push(gate);
    return gate;
  }

  /** After every scenario: everybody leaves, gates open and faults end. After a
   *  fault, or when the target is down, the servers start over with an empty
   *  Redis, so that the next scenario finds everything as new. */
  async reset(): Promise<void> {
    const { violations, faults } = await this.settle();
    if (faults || !this.target.pid) {
      await this.killServers();
      this.redis.flush();
      await this.startTarget();
    }
    failOn('the gateway did what it must never do', violations);
  }

  private async identify<T extends BaseClient>(
    client: T,
    userId: bigint,
    { token, active }: ConnectOptions,
  ): Promise<T> {
    client.identify(token ?? (await signIn(userId)).token, active);
    await isUp(client, 'READY');
    return client;
  }

  private keep<T extends BaseClient>(client: T): T {
    this.clients.push(client);
    return client;
  }

  private async settle(): Promise<{ violations: string[]; faults: boolean }> {
    const clients = this.clients.splice(0);
    for (const client of clients) client.drop();
    for (const gate of this.gates.splice(0)) await gate.open();
    this.livekit.restore();
    const faults = await Promise.all([this.redis.restore(), this.postgres.restore()]);
    return {
      violations: clients.flatMap((client) => client.violations),
      faults: faults.includes(true),
    };
  }

  /** Ready is: it answers, and it listens to the bus. */
  private async startServer(server: ServerProcess): Promise<void> {
    const subscriptions = this.redis.count('SUBSCRIBE');
    // The API beside Rust has no connections, so it doesn't listen.
    const listens = settings.TARGET === 'node' || server === this.target;
    await server.start(async () => {
      const health = await healthStatus(server.port);
      const answers = health === 200 || health === 404; // 404: it has no such route
      return answers && (!listens || this.redis.count('SUBSCRIBE') > subscriptions);
    });
  }

  /** Stopping cleanly is part of what a server has to do. */
  private async stopServers(): Promise<void> {
    const stop = async (server: ServerProcess | null) => {
      const code = await server?.stop();
      if (code) throw new Error(`${server!.name} ended with code ${code}\n${server!.lastLines()}`);
    };
    await Promise.all([stop(this.api), stop(this.target)]);
  }

  /** What a fault did to its connections can keep a server from stopping soon. */
  private async killServers(): Promise<void> {
    await Promise.all([this.api?.kill(), this.target.kill()]);
  }

  private async stopStandIns(): Promise<void> {
    await Promise.all([this.redis.stop(), this.postgres.stop(), this.livekit.stop()]);
    for (const server of [this.target, this.api]) {
      if (server) rmSync(uploadDir(server.port), { recursive: true, force: true });
    }
  }

  private targetProgram(port: number): Program {
    const env = { ...this.environment(port), ...this.seams() };
    if (settings.TARGET === 'rust') {
      const command = process.env.ZK_CONFORM_RUST_BIN;
      if (!command) throw new Error('ZK_CONFORM_RUST_BIN names the gateway to test');
      return { command, args: [], env };
    }
    const { wholeApi } = this.options;
    return {
      ...nodeProgram(wholeApi ? 'src/index.ts' : 'test/conformance/rig/node-gateway.ts'),
      env,
    };
  }

  /** What docker-compose gives the servers, as far as they need it here. */
  private environment(port: number): Record<string, string> {
    const { PATH = '', HOME = '', TMPDIR = '' } = process.env;
    const database = new URL(process.env.DATABASE_URL!).pathname.slice(1);
    return {
      PATH,
      HOME,
      TMPDIR,
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: String(port),
      DATABASE_URL: databaseUrl(database, this.postgres.port),
      DB_POOL_MAX: '6',
      GATEWAY_DB_POOL_MAX: '6',
      REDIS_URL: this.redis.url,
      JWT_SECRET: settings.JWT_SECRET,
      JWT_REFRESH_SECRET: settings.JWT_REFRESH_SECRET,
      TRUST_PROXY: 'true',
      LIVEKIT_API_KEY: settings.LIVEKIT_API_KEY,
      LIVEKIT_API_SECRET: settings.LIVEKIT_API_SECRET,
      LIVEKIT_WS_URL: `ws://127.0.0.1:${this.livekit.port}`,
      LIVEKIT_HTTP_URL: `http://127.0.0.1:${this.livekit.port}`,
      WORKER_ID: String(settings.WORKER_ID.gateway),
      UPLOAD_DIR: uploadDir(port),
      LOG_LEVEL: 'info',
      ...this.options.env,
    };
  }

  private seams(): Record<string, string> {
    const { closeGraceMs, voiceGraceMs, resumeWindowMs, bootGraceMs, recheckMs, bootReset } =
      this.options.seams ?? {};
    const values = {
      CLOSE_GRACE_MS: closeGraceMs,
      VOICE_GRACE_MS: voiceGraceMs,
      RESUME_WINDOW_MS: resumeWindowMs,
      BOOT_GRACE_MS: bootGraceMs,
      RECHECK_MS: recheckMs,
      BOOT_RESET: bootReset === false ? 0 : undefined,
    };
    const set = Object.entries(values).filter(([, value]) => value !== undefined);
    return {
      ZK_GW_TEST: '1',
      ...Object.fromEntries(set.map(([name, value]) => [`ZK_GW_TEST_${name}`, String(value)])),
    };
  }

  /** Node connects its rate limiter to Redis on first use and lets everything
   *  through until then. Use it up front, so that limits count from the first
   *  scenario on. */
  private async warmUpLimits(): Promise<void> {
    const { env = {} } = this.options;
    const limits = ['GATEWAY_CONNECTS_PER_MINUTE_PER_IP', 'GATEWAY_IDENTIFIES_PER_MINUTE_PER_USER'];
    if (limits.every((name) => env[name] === '0')) return; // it never asks Redis
    const before = this.redis.count('EVAL');
    await eventually('the rate limiter to reach Redis', async () => {
      const nobody = await Client.open(this.target.port);
      nobody.identify(signToken(claims(1n, 1n)));
      await nobody.end();
      return this.redis.count('EVAL') > before;
    });
  }
}

/** The API and how to call it. */
export class Api {
  constructor(readonly process: ServerProcess) {}

  /** Calls /api/v1/…; `body` goes out as JSON, and JSON comes back. */
  async request(
    method: string,
    path: string,
    options: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; body: any }> {
    const { token, body, headers } = options;
    const response = await fetch(`http://127.0.0.1:${this.process.port}/api/v1${path}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text === '' ? null : JSON.parse(text) };
  }
}

/** Every app shows its own status from the frame behind READY or RESUMED. */
async function isUp(client: BaseClient, start: 'READY' | 'RESUMED'): Promise<void> {
  const { s } = await client.event(start);
  const own = { user_id: client.user, guild_id: null };
  await client.until(`its own status after ${start}`, () =>
    client.events('PRESENCE_UPDATE', own).find((event) => event.s! > s!),
  );
}

/** One for each API, which makes it itself: they all write the same probe file
 *  when they start. */
const uploadDir = (port: number) => join(tmpdir(), `zk-conform-${port}`);

function failOn(what: string, list: string[]): void {
  if (list.length > 0) throw new Error(`${what}:\n${list.join('\n')}`);
}

function nodeProgram(entry: string): Pick<Program, 'command' | 'args'> {
  return { command: process.execPath, args: ['--no-deprecation', '--import', '@zekktris/tsconfig/run', entry] };
}

/** What GET /health/ready answers; null while nobody listens. */
function healthStatus(port: number): Promise<number | null> {
  return new Promise((resolve) => {
    http
      .get({ host: '127.0.0.1', port, path: '/health/ready', agent: false }, (response) => {
        response.resume();
        resolve(response.statusCode ?? null);
      })
      .on('error', () => resolve(null));
  });
}

/** A world of one scenario, started in the middle of it. It stops by itself
 *  when the scenario is over. */
export async function startWorld(options?: WorldOptions): Promise<World> {
  const world = new World(options);
  onTestFinished(() => world.stop());
  await world.start();
  return world;
}

/** A world for the scenarios of this file, or of this describe block: started
 *  before the first, reset after each, stopped after the last. */
export function useWorld(options: WorldOptions = {}): World {
  const world = new World(options);
  beforeAll(async () => {
    await world.start().catch((error) => {
      console.log(`the target's log:\n${world.target?.lastLines()}`);
      throw error;
    });
  });
  afterEach(async ({ task }) => {
    if (task.result?.state === 'fail')
      console.log(`the target's log:\n${world.target.lastLines()}`);
    if (!options.sideBySide) await world.reset();
  });
  afterAll(() => world.stop());
  return world;
}
