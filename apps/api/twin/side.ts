/**
 * One of the two servers of a twin run, and everything it can touch: a database
 * of its own, a stand-in for Redis, a folder for files, the process itself.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { Agent, request as httpRequest, type ClientRequest } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { basename, dirname, join, relative } from 'node:path';
import { text } from 'node:stream/consumers';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';
import { FakeRedis, type Trouble } from '../test/helpers/fakeRedis';
import { parse, type Json } from './json';
import { authority, json, PostOffice, settings } from './post-office';
import { Unsaid } from './unsaid';
import type { Stored, World } from './world';

export interface Program {
  /** The folder of an API (apps/api), of this version or another. */
  dir: string;
  /** Only for this side, e.g. to have the Rust server in front. */
  env: Record<string, string>;
}

export interface Request {
  method: string;
  path: string;
  /** More than one of a name as a list. */
  headers: Record<string, string | string[]>;
  body: Buffer | Upload | null;
}

/** A body that is made while it is sent. */
export interface Upload {
  /** What the header says. Null: nothing, it comes in chunks. */
  length: number | null;
  parts: () => AsyncIterable<Buffer>;
  /** At the end of the parts the client hangs up. */
  givesUp?: boolean;
}

export interface Answer {
  /** 0: there was none, and the body says why. */
  status: number;
  /** In lower case, one entry per name. */
  headers: Record<string, string>;
  body: Buffer;
  /** What the body says, if it is JSON. */
  json: Json | undefined;
  /** How long it took to come. */
  ms: number;
  /** What B has said to the same. */
  other?: Answer;
}

export interface RowChange {
  table: string;
  /** Values of the primary key, in its order. */
  key: string[];
  /** Null: it is gone. */
  row: Record<string, Json> | null;
  /** The columns that are not what they were. */
  changed: string[];
  /** Null: it wasn't there. */
  before: Record<string, Json> | null;
}

export interface Effects {
  events: Json[];
  rows: RowChange[];
  redis: Map<string, { value: string | string[]; msLeft: number | null } | null>;
  /** What is in the new ones, in short. And which of a world's own are gone. */
  files: string[];
  /** Notifications, as Apple, Google and the browsers got them, and mails. */
  letters: PostOffice['letters'];
  complaints: string[];
  /** Lines of the log that say what none may say, see unsaid.ts. */
  telltales: string[];
}

/** Rows as they are inserted: bigints and dates as text. */
export type Row = Record<string, unknown>;

/** How a program of Node's is started here. */
const LED_ASTRAY = ['--import', '@zekktris/tsconfig/run', '--import', pathToFileURL(join(import.meta.dirname, 'lead-astray.ts')).href];
const HEARTBEAT = '_zk.internal.tick';
/** Who has something that the servers wait for, see `holds`. */
const HOLDER = 'somebody else';
/** Leases and the like, which each process renews when it is time, and when a
 *  job ran last. */
const HOUSEKEEPING = /^zekktris:((cluster|gateway):|jobs$)/;

/** Which of two people heard something first, nobody can tell, nor who of
 *  several was the first to be taken out of a call. So whatever is for or about
 *  one person, right after the same kind of thing for or about another, is put
 *  in the order of the people. */
function byPerson(events: Json[]): Json[] {
  const whose = (event: Json): [kind: string, person: string] | null => {
    const { t, d, a } = event as { t: string; d: { userId?: string } | null; a?: { kind?: string; userId?: string } };
    if (a?.kind === 'user') return ['for', a.userId!];
    return t === 'VOICE_STATE_UPDATE' ? ['about', d!.userId!] : null;
  };
  const sorted: Json[] = [];
  for (let at = 0; at < events.length; ) {
    const kind = whose(events[at]!)?.[0];
    let end = at + 1;
    if (kind) while (end < events.length && whose(events[end]!)?.[0] === kind) end++;
    sorted.push(...events.slice(at, end).sort((a, b) => (whose(a)?.[1] ?? '').localeCompare(whose(b)?.[1] ?? '')));
    at = end;
  }
  return sorted;
}

/** What a message does on the side is said at any moment: that it answers a poke, makes a streak longer, has a
 *  word in it that a guardian watches for. Here that comes at the end, one kind after the other. */
const ON_THE_SIDE = ['POKE_STATE', 'DM_STREAK_UPDATE', 'FAMILY_FLAG_CREATE'];

function onTheSideLast(events: Json[]): Json[] {
  const kind = (event: Json) => (event as { t: string }).t;
  if (!events.some((event) => kind(event) === 'MESSAGE_CREATE')) return events;
  const others = events.filter((event) => !ON_THE_SIDE.includes(kind(event)));
  return [...others, ...ON_THE_SIDE.flatMap((one) => events.filter((event) => kind(event) === one))];
}

/** What else somebody gives who has the server do something by hand. */
export interface ByHand {
  /** As if it were piped in. */
  input?: string;
  /** Others than the server has. */
  settings?: Record<string, string>;
  /** Each says it in its own way, so only how it ends counts. */
  inOwnWords?: boolean;
}

export class Side {
  private process: ChildProcess | null = null;
  private env: NodeJS.ProcessEnv = {};
  private port = 0;
  private readonly agent = new Agent({ keepAlive: true });
  private readonly output: string[] = [];
  private readonly unsaid = new Unsaid();
  private outputRead = 0;
  private heardRead = 0;
  /** What a zk-server does when nobody asks it for anything (`behindAnswers`). */
  private atRest = 0;
  private lettersRead = 0;
  private redisBefore: ReturnType<FakeRedis['contents']> = new Map();
  private redisReadAt = 0;
  private filesBefore = new Set<string>();
  private readonly placed = new Set<string>();
  /** What the host has been asked for already, or has put there itself. */
  private readonly wanted = new Set<string>();
  private readonly primaryKeys = new Map<string, string[]>();

  readonly name: 'A' | 'B';
  readonly uploads: string;
  readonly office: PostOffice;
  private readonly program: Program;
  private readonly databaseUrl: string;
  private readonly sql: postgres.Sql;
  private readonly redis: FakeRedis;
  private readonly dropDatabase: () => Promise<void>;

  private constructor(
    name: 'A' | 'B',
    program: Program,
    uploads: string,
    databaseUrl: string,
    redis: FakeRedis,
    office: PostOffice,
    dropDatabase: () => Promise<void>,
  ) {
    this.name = name;
    this.program = program;
    this.uploads = uploads;
    this.databaseUrl = databaseUrl;
    this.sql = postgres(databaseUrl, { max: 1, onnotice: () => undefined });
    this.redis = redis;
    this.office = office;
    this.dropDatabase = dropDatabase;
  }

  /** `admin`: a connection that may create databases. `template`: the name of an
   *  empty one of the current version. */
  static async create(
    name: 'A' | 'B',
    program: Program,
    folder: string,
    { admin, template }: { admin: URL; template: string },
  ): Promise<Side> {
    const url = new URL(admin);
    url.pathname = `/zk_twin_${name.toLowerCase()}_${process.pid}`;
    const root = postgres(admin.href, { max: 1, onnotice: () => undefined });
    await root.unsafe(`CREATE DATABASE ${url.pathname.slice(1)} TEMPLATE ${template}`);
    const drop = async () => {
      await root.unsafe(`DROP DATABASE ${url.pathname.slice(1)} WITH (FORCE)`);
      await root.end();
    };
    const side = new Side(name, program, join(folder, `uploads-${name}`), url.href, await FakeRedis.start(), await PostOffice.open(), drop);
    await mkdir(side.uploads, { recursive: true });
    await writeFile(side.trusted, authority.cert);
    // Old attachments have their keys (services/cdnRekey.ts): that job would
    // begin in the middle of a story.
    await side.sql`INSERT INTO instance_settings (key, value) VALUES ('cdn.attachment_rekey_v1.covered_below', ${'9223372036854775807'})`;
    // A story asks more in a second than a person writes in a minute.
    await side.sql`UPDATE security_config SET spam_enabled = false`;
    await side.keepLog();
    return side;
  }

  /** Who vouches for the post office. */
  private get trusted(): string {
    return `${this.uploads}.pem`;
  }

  /** What the server and the machine it runs on have in common: `control/` and
   *  `backups/`. */
  get host(): string {
    return `${this.uploads}-host`;
  }

  /** A zk-server with no Node behind it. */
  private get isAlone(): boolean {
    return this.program.env.NODE_ADDRESS === 'none';
  }

  // ── The process ────────────────────────────────────────────────────────

  /** `coverage`: a folder that gets, at the end, what was carried out. */
  async start(env: Record<string, string>, coverage?: string): Promise<void> {
    const media = this.program.env.ZK_MEDIA ?? join(this.program.dir, '../../rust/target/release/zk-media');
    if (!existsSync(media)) throw new Error(`${media} is missing. Without it pictures stay as they came, on both sides, and nothing differs.`);
    this.port ||= await freePorts();
    // Nobody leads, so no job writes in the middle of a story, but when it is
    // told to (`job`).
    for (const jobs of ['leader', 'jobs']) this.redis.call('SET', `zekktris:cluster:${jobs}`, 'the twin run');
    // The numbers of a process that was here before (`isReady`).
    for (const key of this.redis.contents().keys()) if (key.startsWith('zekktris:cluster:worker:')) this.redis.call('DEL', key);
    this.env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      HOST: '127.0.0.1',
      PORT: String(this.port),
      DATABASE_URL: this.databaseUrl,
      REDIS_URL: this.redis.url,
      UPLOAD_DIR: this.uploads,
      // Rust's. Node has them beside its own code.
      MIGRATIONS_DIR: join(this.program.dir, '../../packages/db/migrations'),
      CONTROL_DIR: join(this.host, 'control'),
      BACKUP_DIR: join(this.host, 'backups'),
      ZK_STAND_IN: this.office.address,
      // Without SMTP_FROM no mail is sent: a story can have that.
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(this.office.mailPort),
      NODE_EXTRA_CA_CERTS: this.trusted,
      // Or an id made on one side could be, by chance, one of the other's.
      WORKER_ID: this.name === 'A' ? '1' : '2',
      // Several runs share one Postgres.
      DB_POOL_MAX: '8',
      // There is no limit for films by itself.
      MAX_VIDEO_UPLOAD_SIZE_MB: '2',
      ...settings,
      ...this.filled(env),
      ...this.program.env,
    };
    const child = this.isAlone
      ? this.inRust([], this.env)
      : spawn(process.execPath, [...LED_ASTRAY, 'src/index.ts'], {
          cwd: this.program.dir,
          env: { ...this.env, ...(coverage ? { NODE_V8_COVERAGE: coverage } : {}) },
          // The last one is for `job`.
          stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
        });
    this.process = child;
    this.hear(child);
    const until = Date.now() + 10_000;
    while (!(await this.isReady())) {
      if (hasEnded(child) && this.output.some((line) => line.includes('EADDRINUSE'))) {
        // Another run took the port in between.
        this.port = this.output.length = 0;
        return this.start(env, coverage);
      }
      if (hasEnded(child) || Date.now() > until) {
        throw new Error(`${this.name} did not start:\n${this.output.slice(-30).join('\n')}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    this.atRest = await this.behindAnswers();
    await this.settle();
    await this.takeEffects();
  }

  private hear(child: ChildProcess): void {
    for (const stream of [child.stdout!, child.stderr!]) {
      let rest = '';
      stream.setEncoding('utf8').on('data', (text: string) => {
        const lines = (rest + text).split('\n');
        rest = lines.pop()!;
        this.output.push(...lines);
      });
    }
  }

  /** One of the things the server does by itself (src/jobs.ts), now. Rust's are
   *  done by a program of their own. Whether it worked. */
  async job(name: string, behind = false): Promise<boolean> {
    const inRust = this.program.env.RUST_JOBS?.split(',').some((one) => one === name || one === 'all');
    if (behind || !inRust) {
      this.process!.send({ job: name });
      const [said] = (await once(this.process!, 'message')) as [{ ok: boolean }];
      return said.ok;
    }
    const child = this.inRust(['job', name], this.env);
    this.hear(child);
    const [code] = (await once(child, 'close')) as [number | null];
    return code === 0;
  }

  /** What whoever runs the server has it do by hand (scripts/), with `input`
   *  piped in. Its lines, and the code it ends with. */
  async command(words: string[], { input = '', settings: more = {}, inOwnWords }: ByHand, behind = false): Promise<Answer> {
    const env = { ...this.env, ...this.filled(more) };
    const [name, ...others] = words;
    const began = performance.now();
    const child = this.program.env.RUST_AREAS && !behind
      ? this.inRust(words, env)
      : spawn(process.execPath, [...LED_ASTRAY, `scripts/${name}.ts`, ...others], { cwd: this.program.dir, env });
    child.stdin.end(input);
    const ended = once(child, 'close') as Promise<[number | null]>;
    const [said, complained] = await Promise.all([text(child.stdout), text(child.stderr)]);
    const [code] = await ended;
    const lines = (all: string) => all.split('\n').slice(0, -1).filter((line) => {
      const isOfTheLog = line.startsWith('{"ts":');
      if (isOfTheLog) this.output.push(line);
      return !isOfTheLog;
    }).map((line) => (line.startsWith('{"') ? parse(line) : line));
    const json = { said: lines(said), complained: lines(complained) };
    return { status: code ?? -1, headers: {}, body: Buffer.from(said + complained), json: inOwnWords ? {} : json, ms: performance.now() - began };
  }

  /** Our own server, with something else to do than to serve. */
  private inRust(words: string[], env: NodeJS.ProcessEnv) {
    const rust = join(this.program.dir, '../../rust/target');
    return spawn(env.ZK_SERVER ?? join(rust, 'server/zk-server'), words, { env: { ZK_MEDIA: join(rust, 'release/zk-media'), ...env } });
  }

  private filled(env: Record<string, string>): Record<string, string> {
    return Object.fromEntries(Object.entries(env).map(([name, value]) => [name, value.replace('{livekit}', this.office.livekitAddress)]));
  }

  async stop(): Promise<void> {
    const child = this.process;
    this.process = null;
    if (child && !hasEnded(child)) {
      child.kill('SIGTERM');
      await once(child, 'exit');
    }
  }

  async close(): Promise<void> {
    await this.stop();
    this.agent.destroy();
    await this.sql.end();
    await this.dropDatabase();
    await this.redis.stop();
    await this.office.close();
    await rm(this.uploads, { recursive: true, force: true });
  }

  /** Up, and with a number of its own for the ids it makes: until it has one,
   *  a zk-server leaves to Node whatever changes something. */
  private async isReady(): Promise<boolean> {
    const asked = this.program.env.RUST_AREAS && this.program.env.RUST_AREAS !== 'none';
    const numbered = [...this.redis.contents().keys()].some((key) => /^zekktris:cluster:worker:(5[1-9]\d|[6-9]\d\d|1\d{3})$/.test(key));
    return (!asked || numbered) && this.isUp();
  }

  private async isUp(): Promise<boolean> {
    return this.send({ method: 'GET', path: '/health', headers: {}, body: null }).then(
      (answer) => answer.status === 200,
      () => false,
    );
  }

  // ── Asking ─────────────────────────────────────────────────────────────

  /** `behind`: straight to the Node behind a zk-server, as if that weren't there. */
  send(asked: Request, behind = false): Promise<Answer> {
    const { method, path, headers, body } = asked;
    this.unsaid.sent(asked);
    const began = performance.now();
    return new Promise((resolve) => {
      const nothing = (error: NodeJS.ErrnoException) =>
        resolve({ status: 0, headers: {}, body: Buffer.from(error.code ?? error.message), json: undefined, ms: performance.now() - began });
      const request = httpRequest(
        { host: '127.0.0.1', port: this.port + (behind ? 1 : 0), agent: this.agent, method, path, headers },
        (response) => {
          const parts: Buffer[] = [];
          response.on('data', (part: Buffer) => parts.push(part));
          response.on('error', nothing);
          response.on('end', () => {
            // An answer can come before all is sent.
            if (!request.writableFinished) request.destroy();
            const bytes = Buffer.concat(parts);
            const type = response.headers['content-type'] ?? '';
            const isNumbers = type.startsWith('text/plain; version=');
            const json = isNumbers ? numbersIn(bytes.toString()) : type.startsWith('application/json') && bytes.length ? parse(bytes.toString()) : undefined;
            this.unsaid.said(json);
            resolve({
              status: response.statusCode!,
              headers: Object.fromEntries(
                Object.entries(response.headers).map(([name, value]) => [name, [value].flat().join('\n')]),
              ),
              body: bytes,
              json,
              ms: performance.now() - began,
            });
          });
        },
      );
      request.on('error', nothing);
      if (body && body.length !== null) request.setHeader('content-length', body.length);
      if (body && 'parts' in body) void sendParts(request, body);
      else request.end(body);
    });
  }

  /** Wait for what goes on after the answer: nothing new asked of the database,
   *  Redis or the post office while the process had a few turns. `long`: it may first have to
   *  load what it needs for that, or read a file. */
  async settle(long = false): Promise<void> {
    let patience = 20;
    for (let before = await this.busy(); ; ) {
      for (let turn = 0; turn < 3; turn++) {
        if (long) await new Promise((resolve) => setTimeout(resolve, 20));
        await this.isUp();
      }
      const now = await this.busy();
      if (now === before && now.startsWith('0 ') && !this.office.underWay) {
        const more = await this.behindAnswers();
        // What only waits for its time, like a phone that rings, is at rest as well.
        if (more <= this.atRest || patience-- === 0) {
          this.atRest = more;
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      before = now;
    }
  }

  /** How much a zk-server does just now that nobody waits for. It is so fast that
   *  it may not have begun with it when the answer is here. */
  private async behindAnswers(): Promise<number> {
    if (!this.program.env.RUST_AREAS) return 0;
    const { headers } = await this.send({ method: 'GET', path: '/health/rust', headers: {}, body: null });
    return Number(headers['x-under-way'] ?? 0);
  }

  private async busy(): Promise<string> {
    const [row] = await this.sql<[{ busy: string }]>`
      SELECT count(*) FILTER (WHERE state <> 'idle' AND wait_event_type IS DISTINCT FROM 'Lock') || ' ' || coalesce(max(query_start)::text, '') AS busy
      FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND application_name <> ${HOLDER}`;
    return `${row.busy} ${this.redis.heard.length} ${this.office.activity}`;
  }

  // ── What came of it ────────────────────────────────────────────────────

  /** Everything since the last time. */
  async takeEffects(): Promise<Effects> {
    const rows = await this.takeRows();
    const heard = this.redis.heard.slice(this.heardRead);
    this.heardRead = this.redis.heard.length;
    const events = heard
      .filter(([name, channel]) => name === 'PUBLISH' && channel === 'zekktris:gateway')
      .map(([, , message]) => parse(message!) as Record<string, Json>)
      .filter((event) => event.t !== HEARTBEAT)
      .map(({ t, d, a }) => ({ t, d, a }) as Json);
    const contents = this.redis.contents();
    const redis: Effects['redis'] = new Map();
    for (const key of new Set([...this.redisBefore.keys(), ...contents.keys()])) {
      if (HOUSEKEEPING.test(key)) continue;
      const [before, now] = [this.redisBefore.get(key), contents.get(key)];
      // Its time was up, on this side perhaps a request sooner than on the other.
      const ranOut = !now && before?.msLeft != null && Date.now() - this.redisReadAt >= before.msLeft;
      if (!ranOut && String(before?.value) !== String(now?.value)) redis.set(key, now ?? null);
    }
    this.redisBefore = contents;
    this.redisReadAt = Date.now();
    const files = await this.stored();
    const newFiles: string[] = [];
    for (const file of files) {
      if (this.filesBefore.has(file)) continue;
      const is = await inShort(join(this.uploads, file)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null; // what is stored for a moment only
        throw error;
      });
      if (is === null) files.delete(file);
      else newFiles.push(is);
    }
    for (const file of this.filesBefore) if (!files.has(file)) newFiles.push(`gone: ${this.placed.has(file) ? file : 'a new one'}`);
    this.filesBefore = files;
    // Many are written to at once, so by whom each one is for.
    const whom = ({ to, path, device }: PostOffice['letters'][number]) => `${to}${path}${device ?? ''}`;
    const letters = [...this.office.letters.slice(this.lettersRead), ...(await this.askedOfHost())].sort((a, b) => whom(a).localeCompare(whom(b)));
    this.lettersRead = this.office.letters.length;
    // "http" and "app error" only repeat an answer, and "aborted" says that
    // somebody has hung up.
    const lines = this.output.slice(this.outputRead);
    const complaints = lines.filter((line) => /"level":"error"|^\S*Error:/.test(line) && !/"msg":"(http|app error)"|"message":"aborted"/.test(line));
    this.outputRead = this.output.length;
    const telltales = this.unsaid.in(lines);
    return { events: byPerson(onTheSideLast(events)), rows, redis, files: newFiles.sort(), letters, complaints, telltales };
  }

  /** Every file and folder there is now. Some may go while we look, and those of
   *  an upload that was refused go right after the answer: they get a second. */
  private async stored(): Promise<Set<string>> {
    for (let tries = 1; ; tries++) {
      try {
        if (!(await stat(this.uploads).catch(() => null))?.isDirectory()) return new Set();
        const found = await readdir(this.uploads, { recursive: true, withFileTypes: true });
        const all = found.map((one) => ({ isFolder: one.isDirectory(), path: relative(this.uploads, join(one.parentPath, one.name)) }));
        const isGoing = all.some(({ path, isFolder }) => {
          if (this.filesBefore.has(path)) return false;
          return isFolder ? !all.some((other) => other.path.startsWith(`${path}/`)) : basename(path) === 'upload';
        });
        if (!isGoing || tries > 40) return new Set(all.map(({ path }) => path));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /** What the server wants done on the machine: scripts/agent.sh looks for it
   *  there once a minute. */
  private async askedOfHost(): Promise<PostOffice['letters']> {
    const folder = join(this.host, 'control/requests');
    const names = (await readdir(folder).catch(() => [])).filter((name) => !this.wanted.has(name)).sort();
    return Promise.all(names.map(async (name) => {
      this.wanted.add(name);
      const at = /^(\d{13})-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/.exec(name)?.[1];
      const isNow = Math.abs(Number(at) - Date.now()) < 5000;
      const { mode } = await stat(join(folder, name));
      return { to: 'the host', path: isNow ? 'now' : name, mode: mode.toString(8), body: json(await readFile(join(folder, name))) };
    }));
  }

  /** What the machine has put there, and when. Null: it is gone. A name that ends
   *  with a slash is that of a folder. */
  async hostHas(name: string, is: string | null, { at, mode, leadsTo }: { at: Date; mode?: number; leadsTo?: string }): Promise<void> {
    const isFolder = name.endsWith('/');
    const path = join(this.host, isFolder ? name.slice(0, -1) : name);
    await chmod(path, 0o700).catch(() => undefined);
    await rm(path, { recursive: true, force: true });
    if (is === null) return;
    await mkdir(isFolder ? path : dirname(path), { recursive: true });
    if (leadsTo) return symlink(leadsTo, path);
    if (!isFolder) await writeFile(path, is);
    await utimes(path, at, at);
    if (mode !== undefined) await chmod(path, mode);
    this.wanted.add(basename(name));
  }

  /** Puts something into the folder for uploads, as if it had always been there. */
  async store(now: number, files: Stored[]): Promise<void> {
    for (const { path, is, ago } of files) {
      const place = join(this.uploads, path);
      await mkdir(path.endsWith('/') ? place : dirname(place), { recursive: true });
      if (!path.endsWith('/')) await writeFile(place, is);
      const at = new Date(now - ago);
      await utimes(join(this.uploads, path.split('/')[0]!), at, at);
      for (let at = path; at !== '.'; at = dirname(at)) this.placed.add(at);
    }
    this.filesBefore = await this.stored();
  }

  /** No folder for uploads any more, or a file in its place. */
  async loseUploads(isFile: boolean): Promise<void> {
    await rm(this.uploads, { recursive: true });
    if (isFile) await writeFile(this.uploads, 'x');
    this.filesBefore = new Set();
  }

  /** Insert what a story needs, unseen by the log and without checks. What others
   *  have left on the disk is gone. */
  async insert({ tables, redis, files, now }: World): Promise<void> {
    this.unsaid.begin(tables);
    for (const folder of [this.uploads, this.host]) await rm(folder, { recursive: true, force: true });
    await mkdir(this.uploads);
    this.office.livekitPages.clear();
    for (const command of redis) this.redis.call(...command);
    this.redisBefore = this.redis.contents();
    this.redisReadAt = Date.now();
    await this.store(now, files);
    const guildOf = new Map(tables.get('channels')?.map((row) => [row.id, row.guild_id]));
    for (const { channel_id, user_id } of [...(tables.get('voice_states') ?? []), ...(tables.get('stage_participants') ?? [])]) {
      const guild = guildOf.get(channel_id);
      this.office.enter(guild ? `g${guild}-c${channel_id}` : `dm-c${channel_id}`, String(user_id));
    }
    await this.unseen(async (tx) => {
      for (const [table, rows] of tables) {
        // Whoever leaves a column out gets its default, so by columns.
        for (const group of Map.groupBy(rows, (row) => Object.keys(row).join()).values()) {
          const columns = Object.keys(group[0]!).map((column) => `"${column}"`).join();
          await tx.unsafe(
            `INSERT INTO "${table}" (${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::"${table}", $1::text::jsonb)`,
            [JSON.stringify(group, (_key, value) => (typeof value === 'bigint' ? String(value) : value))],
          );
        }
      }
    });
  }

  /** What Redis keeps under such names is gone: a limit begins anew. */
  forget(names: RegExp): void {
    for (const key of this.redis.contents().keys()) if (names.test(key)) this.redis.call('DEL', key);
    this.redisBefore = this.redis.contents();
    this.redisReadAt = Date.now();
  }

  /** What somebody else does there, and the answer. */
  inRedis(command: string[]): unknown {
    const answer = this.redis.call(...command);
    this.redisBefore = this.redis.contents();
    this.redisReadAt = Date.now();
    return answer;
  }

  /** From now on Redis has only an error for commands with such a name in them. */
  redisRefuses(names: RegExp | null): void {
    this.trouble(names, { error: 'ERR no, for a try' });
  }

  /** From now on it takes its time for them. */
  redisIsSlow(names: RegExp | null): void {
    this.trouble(names, { delayMs: 20 });
  }

  private trouble(names: RegExp | null, trouble: Trouble): void {
    this.redis.trouble = names && ((command) => (command.some((part) => names.test(part)) ? trouble : undefined));
  }

  /** Somebody else takes what `sql` says, and has it until what comes back is called. */
  async holds(sql: string): Promise<() => Promise<void>> {
    const other = postgres(this.databaseUrl, { max: 1, onnotice: () => undefined, connection: { application_name: HOLDER } });
    await other.unsafe(`BEGIN; ${sql}`);
    return async () => {
      await other.unsafe('ROLLBACK');
      await other.end();
      // Whoever has waited too long tries again a moment later.
      await new Promise((resolve) => setTimeout(resolve, 250));
      await this.settle(true);
    };
  }

  /** Until the server waits for something that somebody has. */
  async waits(): Promise<void> {
    const waiting = () => this.sql`SELECT FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    const until = Date.now() + 5000;
    while ((await waiting()).length === 0) {
      if (Date.now() > until) throw new Error(`${this.name} waits for nobody`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async unseen(change: (tx: postgres.TransactionSql) => Promise<unknown>): Promise<void> {
    await this.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await change(tx);
    });
  }

  private async keepLog(): Promise<void> {
    await this.sql.unsafe(`
      CREATE SCHEMA zk_twin;
      CREATE TABLE zk_twin.log (n bigserial, "table" text, old jsonb, new jsonb);
      CREATE FUNCTION zk_twin.note() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO zk_twin.log ("table", old, new) VALUES (
          TG_TABLE_NAME,
          CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD) END,
          CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW) END);
        RETURN NULL;
      END $$;`);
    const keys = await this.sql<Array<{ table: string; columns: string[] }>>`
      SELECT c.relname AS "table", array_agg(a.attname::text ORDER BY array_position(i.indkey::int2[], a.attnum)) AS columns
      FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY (i.indkey)
      WHERE i.indisprimary AND c.relnamespace = 'public'::regnamespace GROUP BY c.relname`;
    for (const { table, columns } of keys) {
      this.primaryKeys.set(table, columns);
      await this.sql.unsafe(`
        CREATE TRIGGER zk_twin AFTER INSERT OR UPDATE OR DELETE ON "${table}"
        FOR EACH ROW EXECUTE FUNCTION zk_twin.note()`);
    }
  }

  private async takeRows(): Promise<RowChange[]> {
    const log = await this.sql<Array<{ table: string; old: string | null; new: string | null }>>`
      WITH taken AS (DELETE FROM zk_twin.log RETURNING *)
      SELECT "table", old::text, new::text FROM taken ORDER BY n`;
    const rows = new Map<string, { table: string; key: string[]; before: Record<string, Json> | null; row: RowChange['row'] }>();
    for (const { table, ...entry } of log) {
      const [old, row] = [entry.old, entry.new].map((text) => text && (parse(text) as Record<string, Json>)) as [RowChange['row'], RowChange['row']];
      // Nobody ever reads this one, and Node writes it with every message.
      if (table === 'dm_streaks') for (const one of [old, row]) delete one?.updated_at;
      const key = this.primaryKeys.get(table)!.map((column) => String((row ?? old)![column]));
      const name = JSON.stringify([table, ...key]);
      rows.set(name, { table, key, before: rows.has(name) ? rows.get(name)!.before : old, row });
    }
    const same = (a: Json | undefined, b: Json | undefined) => JSON.stringify(a) === JSON.stringify(b);
    return [...rows.values()].flatMap(({ table, key, before, row }) => {
      if (!before && !row) return []; // Made and gone again.
      const changed = Object.keys(row ?? before!).filter((column) => !same(before?.[column], row?.[column]));
      return changed.length ? [{ table, key, row, changed, before }] : [];
    });
  }
}

/** As fast as it is taken. */
/** What a program like Prometheus reads: each line by what it begins with. */
function numbersIn(text: string): Json {
  const lines = text.split('\n').map((line) => /^((?:# \w+ )?\S*) ?(.*)$/.exec(line)!);
  return Object.fromEntries(lines.map(([, name, is]) => [name!, /^\d+$/.test(is!) ? Number(is) : is!]));
}

async function sendParts(request: ClientRequest, { parts, givesUp }: Upload): Promise<void> {
  let brokeOff = false;
  // Why is heard by whoever waits for the answer.
  const comes = (what: string) => once(request, what).catch(() => void (brokeOff = true));
  const over = comes('close');
  for await (const part of parts()) {
    if (brokeOff || request.destroyed) return;
    if (!request.write(part)) await Promise.race([comes('drain'), over]);
    // An answer that has come meanwhile is to be heard before the next part.
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (givesUp) request.destroy();
  else request.end();
}

async function inShort(file: string): Promise<string> {
  const bytes = await readFile(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EISDIR') return null;
    throw error;
  });
  return bytes ? `${bytes.length} bytes, ${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}` : 'a folder';
}

/** By itself, or because it was killed. */
const hasEnded = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;

const given = new Set<number>();

/** One, and the next one too: that is Node's when zk-server is in front. Two
 *  runs that begin at the same moment must not find the same: one of them would
 *  talk to the other's server. */
async function freePorts(): Promise<number> {
  for (let port = 20_000 + (process.pid % 2000) * 10; ; port += 2) {
    if (given.has(port)) continue;
    given.add(port);
    if ((await isFree(port)) && (await isFree(port + 1))) return port;
  }
}

async function isFree(port: number): Promise<boolean> {
  const server = createServer().listen(port, '127.0.0.1');
  const free = await once(server, 'listening').then(() => true, () => false);
  if (free) await once(server.close(), 'close');
  return free;
}
