/**
 * One of the two servers of a twin run, and everything it can touch: a database
 * of its own, a stand-in for Redis, a folder for files, the process itself.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { Agent, request as httpRequest, type ClientRequest } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';
import { FakeRedis } from '../test/helpers/fakeRedis';
import { parse, type Json } from './json';
import { authority, PostOffice, settings } from './post-office';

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
}

export interface RowChange {
  table: string;
  /** Values of the primary key, in its order. */
  key: string[];
  /** Null: it is gone. */
  row: Record<string, Json> | null;
  /** The columns that are not what they were. */
  changed: string[];
  /** It wasn't there before. */
  made: boolean;
}

export interface Effects {
  events: Json[];
  rows: RowChange[];
  redis: Map<string, { value: string | string[]; msLeft: number | null } | null>;
  /** What is in the new ones, in short. And which of a world's own are gone. */
  files: string[];
  /** Notifications, as Apple, Google and the browsers got them. */
  letters: PostOffice['letters'];
  complaints: string[];
}

/** Rows as they are inserted: bigints and dates as text. */
export type Row = Record<string, unknown>;

const HEARTBEAT = '_zk.internal.tick';
/** Leases and the like, which each process renews when it is time. */
const HOUSEKEEPING = /^zekktris:(cluster|gateway):/;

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

export class Side {
  private process: ChildProcess | null = null;
  private port = 0;
  private readonly agent = new Agent({ keepAlive: true });
  private readonly output: string[] = [];
  private outputRead = 0;
  private heardRead = 0;
  private lettersRead = 0;
  private redisBefore: ReturnType<FakeRedis['contents']> = new Map();
  private redisReadAt = 0;
  private filesBefore = new Set<string>();
  private readonly placed = new Set<string>();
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
    await side.keepLog();
    return side;
  }

  /** Who vouches for the post office. */
  private get trusted(): string {
    return `${this.uploads}.pem`;
  }

  // ── The process ────────────────────────────────────────────────────────

  /** `coverage`: a folder that gets, at the end, what was carried out. */
  async start(env: Record<string, string>, coverage?: string): Promise<void> {
    this.port ||= await freePorts();
    // Nobody leads, so no job writes in the middle of a story.
    this.redis.call('SET', 'zekktris:cluster:leader', 'the twin run');
    const astray = pathToFileURL(join(import.meta.dirname, 'lead-astray.ts')).href;
    const child = spawn(process.execPath, ['--import', '@zekktris/tsconfig/run', '--import', astray, 'src/index.ts'], {
      cwd: this.program.dir,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        HOST: '127.0.0.1',
        PORT: String(this.port),
        DATABASE_URL: this.databaseUrl,
        REDIS_URL: this.redis.url,
        UPLOAD_DIR: this.uploads,
        ZK_STAND_IN: this.office.address,
        LIVEKIT_HTTP_URL: this.office.livekitUrl,
        NODE_EXTRA_CA_CERTS: this.trusted,
        // Or an id made on one side could be, by chance, one of the other's.
        WORKER_ID: this.name === 'A' ? '1' : '2',
        // There is no limit for films by itself.
        MAX_VIDEO_UPLOAD_SIZE_MB: '2',
        ...settings,
        ...env,
        ...this.program.env,
        ...(coverage ? { NODE_V8_COVERAGE: coverage } : {}),
      },
    });
    this.process = child;
    for (const stream of [child.stdout, child.stderr]) {
      let rest = '';
      stream.setEncoding('utf8').on('data', (text: string) => {
        const lines = (rest + text).split('\n');
        rest = lines.pop()!;
        this.output.push(...lines);
      });
    }
    const until = Date.now() + 10_000;
    while (!(await this.isReady())) {
      if (child.exitCode !== null && this.output.some((line) => line.includes('EADDRINUSE'))) {
        // Another run took the port in between.
        this.port = this.output.length = 0;
        return this.start(env, coverage);
      }
      if (child.exitCode !== null || Date.now() > until) {
        throw new Error(`${this.name} did not start:\n${this.output.slice(-30).join('\n')}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await this.settle();
    await this.takeEffects();
  }

  async stop(): Promise<void> {
    const child = this.process;
    this.process = null;
    if (child && child.exitCode === null) {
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

  send({ method, path, headers, body }: Request): Promise<Answer> {
    const began = performance.now();
    return new Promise((resolve) => {
      const nothing = (error: NodeJS.ErrnoException) =>
        resolve({ status: 0, headers: {}, body: Buffer.from(error.code ?? error.message), json: undefined, ms: performance.now() - began });
      const request = httpRequest(
        { host: '127.0.0.1', port: this.port, agent: this.agent, method, path, headers },
        (response) => {
          const parts: Buffer[] = [];
          response.on('data', (part: Buffer) => parts.push(part));
          response.on('error', nothing);
          response.on('end', () => {
            // An answer can come before all is sent.
            if (!request.writableFinished) request.destroy();
            const bytes = Buffer.concat(parts);
            const type = response.headers['content-type'] ?? '';
            resolve({
              status: response.statusCode!,
              headers: Object.fromEntries(
                Object.entries(response.headers).map(([name, value]) => [name, [value].flat().join('\n')]),
              ),
              body: bytes,
              json: type.startsWith('application/json') && bytes.length ? parse(bytes.toString()) : undefined,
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
    for (let before = await this.busy(); ; ) {
      for (let turn = 0; turn < 3; turn++) {
        if (long) await new Promise((resolve) => setTimeout(resolve, 20));
        await this.isUp();
      }
      const now = await this.busy();
      if (now === before && now.startsWith('0 ') && !this.office.underWay) return;
      before = now;
    }
  }

  private async busy(): Promise<string> {
    const [row] = await this.sql<[{ busy: string }]>`
      SELECT count(*) FILTER (WHERE state <> 'idle') || ' ' || coalesce(max(query_start)::text, '') AS busy
      FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`;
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
    const letters = this.office.letters.slice(this.lettersRead).sort((a, b) => whom(a).localeCompare(whom(b)));
    this.lettersRead = this.office.letters.length;
    const complaints = this.output.slice(this.outputRead).filter((line) => /"level":"error"|^\S*Error:/.test(line));
    this.outputRead = this.output.length;
    return { events: byPerson(events), rows, redis, files: newFiles.sort(), letters, complaints };
  }

  /** Every file and folder there is now. Some may go while we look. */
  private async stored(): Promise<Set<string>> {
    for (;;) {
      try {
        return new Set(await readdir(this.uploads, { recursive: true }));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }

  /** Insert what a story needs, unseen by the log and without checks. */
  async insert({ tables, redis, files }: { tables: Map<string, Row[]>; redis: string[][]; files: string[] }): Promise<void> {
    for (const command of redis) this.redis.call(...command);
    this.redisBefore = this.redis.contents();
    this.redisReadAt = Date.now();
    for (const file of files) {
      await mkdir(dirname(join(this.uploads, file)), { recursive: true });
      await writeFile(join(this.uploads, file), file);
      for (let at = file; at !== '.'; at = dirname(at)) this.placed.add(at);
    }
    this.filesBefore = await this.stored();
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
      const key = this.primaryKeys.get(table)!.map((column) => String((row ?? old)![column]));
      const name = JSON.stringify([table, ...key]);
      rows.set(name, { table, key, before: rows.has(name) ? rows.get(name)!.before : old, row });
    }
    const same = (a: Json | undefined, b: Json | undefined) => JSON.stringify(a) === JSON.stringify(b);
    return [...rows.values()].flatMap(({ table, key, before, row }) => {
      if (!before && !row) return []; // Made and gone again.
      const changed = Object.keys(row ?? before!).filter((column) => !same(before?.[column], row?.[column]));
      return changed.length ? [{ table, key, row, changed, made: before === null }] : [];
    });
  }
}

/** As fast as it is taken. */
async function sendParts(request: ClientRequest, { parts, givesUp }: Upload): Promise<void> {
  const over = once(request, 'close');
  for await (const part of parts()) {
    if (request.destroyed) return;
    if (!request.write(part)) await Promise.race([once(request, 'drain'), over]);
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

const given = new Set<number>();

/** One, and the next one too: that is Node's when zk-server is in front. */
async function freePorts(): Promise<number> {
  for (;;) {
    const first = createServer().listen(0, '127.0.0.1');
    await once(first, 'listening');
    const { port } = first.address() as AddressInfo;
    const next = createServer().listen(port + 1, '127.0.0.1');
    const both = await once(next, 'listening').then(() => true, () => false);
    for (const server of both ? [first, next] : [first]) await once(server.close(), 'close');
    if (!both || given.has(port) || given.has(port + 1)) continue;
    given.add(port).add(port + 1);
    return port;
  }
}
