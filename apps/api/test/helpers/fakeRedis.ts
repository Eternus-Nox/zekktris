/**
 * A stand-in for Redis
 * --------------------
 * Real sockets, RESP2, sixteen databases with expiry, pub/sub, MULTI, and just
 * the commands and scripts that the tests send. Everything else is refused in
 * the words of the real one, never guessed. Its use is what it can do wrong on
 * request: see `trouble` and the switches below it.
 */
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { createServer as createTlsServer, type TlsOptions } from 'node:tls';

export type FakeReply = string | number | null | { status: string } | { error: string } | FakeReply[];

/** What comes of a command instead of its answer. */
export type Trouble =
  /** Hang up without having carried it out, or after. */
  | 'cut'
  | 'cut after'
  | { error: string }
  /** Any bytes at all in place of the answer. */
  | { raw: string | Buffer }
  /** Everyone behind it waits too, as with the real one. */
  | { delayMs: number };

interface Connection {
  socket: Socket;
  unread: Buffer;
  /** What it is still to be sent; null: hang up. */
  unsent: Array<Buffer | null>;
  sending: boolean;
  database: number;
  allowed: boolean;
  channels: Set<string>;
  /** The commands since MULTI. */
  queued: string[][] | null;
  /** One of those was refused, so EXEC will be. */
  spoiled: boolean;
  over: boolean;
}

type Value = string | Map<string, string> | Set<string>;
interface Entry {
  value: Value;
  expiresAt: number | null;
}

const OK = { status: 'OK' };

export class FakeRedis {
  /** Every command that came in, in order, its name in capitals. */
  readonly heard: string[][] = [];
  /** How many connections there have been. */
  accepted = 0;
  /** Asked about every command, with its number, from 1 on. */
  trouble: ((command: string[], n: number) => Trouble | undefined) | null = null;
  /** Send in pieces of this many bytes, each in a packet of its own. */
  pieces = Infinity;

  private server: Server | null = null;
  private port = 0;
  private readonly sockets = new Set<Socket>();
  private readonly connections = new Set<Connection>();
  private readonly databases = new Map<number, Map<string, Entry>>();
  /** What came in while it hangs, or while a delayed command holds it up. */
  private readonly waiting: Array<() => void> = [];
  private paused = false;

  private readonly options: { user?: string; password?: string; tls?: TlsOptions; host?: string };

  private constructor(options: { user?: string; password?: string; tls?: TlsOptions; host?: string }) {
    this.options = options;
  }

  static async start(options: { user?: string; password?: string; tls?: TlsOptions; host?: string } = {}): Promise<FakeRedis> {
    const redis = new FakeRedis(options);
    await redis.listen();
    return redis;
  }

  get url(): string {
    const { user = '', password, tls, host = '127.0.0.1' } = this.options;
    const login = password === undefined ? '' : `${encodeURIComponent(user)}:${encodeURIComponent(password)}@`;
    return `${tls ? 'rediss' : 'redis'}://${login}${host.includes(':') ? `[${host}]` : host}:${this.port}`;
  }

  // ── The switches ───────────────────────────────────────────────────────

  /** Take connections, after stop() on the same port as before. */
  async listen(): Promise<void> {
    const accept = (socket: Socket) => this.accept(socket);
    const server = this.options.tls ? createTlsServer(this.options.tls, accept) : createServer(accept);
    server.on('tlsClientError', () => undefined);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject).listen(this.port, this.options.host ?? '127.0.0.1', resolve);
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
  }

  /** Redis is gone: the open connections end, new ones are refused. */
  async stop(): Promise<void> {
    const { server } = this;
    if (!server) return;
    this.server = null;
    const closed = new Promise((resolve) => server.close(resolve));
    this.cut();
    // Whoever doesn't hang up in turn. Not at once: to destroy a socket with
    // something unread in it sends one RST, and when that gets lost the other
    // side never hears of the end.
    const rest = setTimeout(() => this.sockets.forEach((socket) => socket.destroy()), 500);
    await closed;
    clearTimeout(rest);
  }

  /** Hang up on everyone. They may connect again at once. */
  cut(): void {
    for (const connection of this.connections) this.hangUp(connection);
  }

  /** Take everything in and answer nothing, as a machine that froze or a line
      that died without a word. */
  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
    this.goOn();
  }

  get open(): number {
    return this.connections.size;
  }

  listening(channel: string): number {
    return [...this.connections].filter((c) => c.channels.has(channel)).length;
  }

  /** The commands that came in under this name, without it. */
  calls(name: string): string[][] {
    return this.heard.filter((command) => command[0] === name).map((command) => command.slice(1));
  }

  /** What database 0 holds, and how long each key still has. */
  contents(): Map<string, { value: string | string[]; msLeft: number | null }> {
    const data = this.databases.get(0) ?? new Map<string, Entry>();
    const keys = new Keys(data);
    const contents = new Map<string, { value: string | string[]; msLeft: number | null }>();
    for (const key of [...data.keys()].sort()) {
      const entry = keys.entry(key);
      if (!entry) continue;
      const { value, expiresAt } = entry;
      contents.set(key, {
        value: isText(value) ? value : [...value].map((one) => [one].flat().join('=')).sort(),
        msLeft: expiresAt === null ? null : expiresAt - Date.now(),
      });
    }
    return contents;
  }

  /** Carry out a command as if a client had sent it. */
  call(...command: string[]): FakeReply {
    return this.carryOut(null, command);
  }

  // ── Connections ────────────────────────────────────────────────────────

  private accept(socket: Socket): void {
    this.accepted++;
    const connection: Connection = {
      socket,
      unread: Buffer.alloc(0),
      unsent: [],
      sending: false,
      database: 0,
      allowed: this.options.password === undefined,
      channels: new Set(),
      queued: null,
      spoiled: false,
      over: false,
    };
    this.connections.add(connection);
    this.sockets.add(socket);
    socket.setNoDelay(true);
    socket.on('error', () => undefined);
    socket.on('close', () => {
      connection.over = true;
      this.connections.delete(connection);
      this.sockets.delete(socket);
    });
    socket.on('data', (bytes: Buffer) => {
      connection.unread = Buffer.concat([connection.unread, bytes]);
      for (;;) {
        const read = readCommand(connection.unread);
        if (!read) return;
        connection.unread = connection.unread.subarray(read.length);
        this.waiting.push(() => this.answer(connection, read.command));
        this.goOn();
      }
    });
  }

  private goOn(): void {
    while (!this.paused) {
      const next = this.waiting.shift();
      if (!next) return;
      next();
    }
  }

  private hangUp(connection: Connection): void {
    if (connection.over) return;
    connection.over = true;
    this.connections.delete(connection);
    void this.send(connection, null);
  }

  private answer(connection: Connection, command: string[]): void {
    if (connection.over) return;
    command[0] = command[0]!.toUpperCase();
    this.heard.push(command);
    const trouble = this.trouble?.(command, this.heard.length);
    if (trouble === 'cut') return this.hangUp(connection);
    if (typeof trouble === 'object' && 'delayMs' in trouble) {
      this.paused = true;
      setTimeout(() => {
        this.reply(connection, this.talk(connection, command));
        this.resume();
      }, trouble.delayMs);
      return;
    }
    if (typeof trouble === 'object' && 'raw' in trouble) return void this.send(connection, Buffer.from(trouble.raw));
    if (typeof trouble === 'object') {
      connection.spoiled = true;
      return this.reply(connection, trouble);
    }
    const reply = this.talk(connection, command);
    if (trouble === 'cut after') return this.hangUp(connection);
    this.reply(connection, reply);
    if (command[0] === 'QUIT') this.hangUp(connection);
  }

  private reply(connection: Connection, reply: FakeReply): void {
    if (!connection.over) void this.send(connection, encodeReply(reply));
  }

  private async send(connection: Connection, bytes: Buffer | null): Promise<void> {
    const { socket, unsent } = connection;
    if (bytes === null) unsent.push(null);
    else if (bytes.length <= this.pieces) unsent.push(bytes);
    else for (let at = 0; at < bytes.length; at += this.pieces) unsent.push(bytes.subarray(at, at + this.pieces));
    if (connection.sending) return;
    connection.sending = true;
    while (unsent.length > 0) {
      const next = unsent.shift()!;
      // end() and not destroy(), which may take along what was sent before.
      if (next === null) socket.end();
      else socket.write(next);
      // Written in one turn they would arrive as one.
      if (this.pieces !== Infinity) await new Promise((resolve) => setImmediate(resolve));
    }
    connection.sending = false;
  }

  /** What only makes sense on a connection. */
  private talk(connection: Connection, command: string[]): FakeReply {
    const [name = '', ...args] = command;
    const { channels } = connection;
    if (name === 'AUTH') {
      const password = args.at(-1);
      const user = args.length > 1 ? args[0] : '';
      if (this.options.password === undefined) {
        return { error: 'ERR AUTH <password> called without any password configured for the default user. Are you sure your configuration is correct?' };
      }
      if (password !== this.options.password || user !== (this.options.user ?? '')) {
        return { error: 'WRONGPASS invalid username-password pair or user is disabled.' };
      }
      connection.allowed = true;
      return OK;
    }
    if (!connection.allowed && name !== 'QUIT') return { error: 'NOAUTH Authentication required.' };
    if (channels.size > 0) {
      if (name === 'PING') return ['pong', args[0] ?? ''];
      if (name !== 'SUBSCRIBE' && name !== 'QUIT') {
        return { error: `ERR Can't execute '${name.toLowerCase()}': only (P|S)SUBSCRIBE / (P|S)UNSUBSCRIBE / PING / QUIT / RESET are allowed in this context` };
      }
    }
    if (name === 'SUBSCRIBE') {
      channels.add(args[0]!);
      return ['subscribe', args[0]!, channels.size];
    }
    if (name === 'SELECT') {
      const database = Number(args[0]);
      if (!(database < 16)) return { error: 'ERR DB index is out of range' };
      connection.database = database;
      return OK;
    }
    if (name === 'QUIT') return OK;
    if (name === 'MULTI') {
      connection.queued = [];
      connection.spoiled = false;
      return OK;
    }
    if (name === 'EXEC') {
      const queued = connection.queued ?? [];
      connection.queued = null;
      if (connection.spoiled) return { error: 'EXECABORT Transaction discarded because of previous errors.' };
      return queued.map((each) => this.carryOut(connection, each));
    }
    if (connection.queued) {
      if (!COMMANDS.has(name)) {
        connection.spoiled = true;
        return unknown(command);
      }
      connection.queued.push(command);
      return { status: 'QUEUED' };
    }
    return this.carryOut(connection, command);
  }

  // ── The keyspace ───────────────────────────────────────────────────────

  private carryOut(connection: Connection | null, command: string[]): FakeReply {
    const number = connection?.database ?? 0;
    let data = this.databases.get(number);
    if (!data) this.databases.set(number, (data = new Map()));
    const [name = '', ...args] = command;
    const carry = COMMANDS.get(name);
    if (!carry) return unknown(command);
    const call = (...parts: Array<string | number>): FakeReply => {
      const [inner = '', ...rest] = parts.map(String);
      return COMMANDS.get(inner)!(new Keys(data), rest, call);
    };
    try {
      if (name === 'PUBLISH') return this.publish(args[0]!, args[1]!);
      return carry(new Keys(data), args, call);
    } catch (err) {
      return { error: (err as Error).message };
    }
  }

  private publish(channel: string, message: string): number {
    const listening = [...this.connections].filter((c) => c.channels.has(channel));
    for (const connection of listening) this.reply(connection, ['message', channel, message]);
    return listening.length;
  }
}

const isText = (v: Value): v is string => typeof v === 'string';
const isHash = (v: Value): v is Map<string, string> => v instanceof Map;
const isSet = (v: Value): v is Set<string> => v instanceof Set;

/** One database, as the commands see it. */
class Keys {
  private readonly data: Map<string, Entry>;
  constructor(data: Map<string, Entry>) {
    this.data = data;
  }
  entry(key: string): Entry | null {
    const entry = this.data.get(key);
    if (entry && entry.expiresAt !== null && entry.expiresAt <= Date.now()) this.data.delete(key);
    return this.data.get(key) ?? null;
  }
  read<T extends Value>(key: string, isKind: (v: Value) => v is T): T | null {
    const value = this.entry(key)?.value;
    if (value === undefined) return null;
    if (isKind(value)) return value;
    throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
  }
  write(key: string, value: Value, expiresAt: number | null = this.entry(key)?.expiresAt ?? null): void {
    this.data.set(key, { value, expiresAt });
  }
  delete(key: string): boolean {
    return this.entry(key) !== null && this.data.delete(key);
  }
  expire(key: string, ms: number): number {
    const entry = this.entry(key);
    if (entry) entry.expiresAt = Date.now() + ms;
    return entry ? 1 : 0;
  }
  /** As PTTL: -2 without the key, -1 without an expiry. */
  left(key: string): number {
    const entry = this.entry(key);
    if (!entry) return -2;
    return entry.expiresAt === null ? -1 : entry.expiresAt - Date.now();
  }
}

type Carry = (keys: Keys, args: string[], call: (...parts: Array<string | number>) => FakeReply) => FakeReply;

function count(keys: Keys, key: string, by: 1 | -1): number {
  const value = Number(keys.read(key, isText) ?? '0') + by;
  if (!Number.isInteger(value)) throw new Error('ERR value is not an integer or out of range');
  keys.write(key, String(value));
  return value;
}

const COMMANDS = new Map<string, Carry>(Object.entries<Carry>({
  PING: (_keys, [text]) => text ?? { status: 'PONG' },
  PUBLISH: () => 0, // see FakeRedis.publish
  GET: (keys, [key]) => keys.read(key!, isText),
  GETDEL: (keys, [key]) => {
    const value = keys.read(key!, isText);
    keys.delete(key!);
    return value;
  },
  SET: (keys, [key, value, ...options]) => {
    let expiresAt: number | null = null;
    let onlyNew = false;
    let saysWhatWas = false;
    while (options.length > 0) {
      const option = options.shift();
      if (option === 'NX') onlyNew = true;
      else if (option === 'GET') saysWhatWas = true;
      else if (option === 'EX' || option === 'PX') {
        const time = options.shift() ?? '';
        if (!/^\d+$/.test(time)) throw new Error('ERR value is not an integer or out of range');
        expiresAt = Date.now() + Number(time) * (option === 'EX' ? 1000 : 1);
      } else throw new Error('ERR syntax error');
    }
    const was = saysWhatWas ? keys.read(key!, isText) : null;
    if (onlyNew && keys.entry(key!)) return was;
    keys.write(key!, value!, expiresAt);
    return saysWhatWas ? was : OK;
  },
  DEL: (keys, args) => args.filter((key) => keys.delete(key)).length,
  EXISTS: (keys, args) => args.filter((key) => keys.entry(key)).length,
  EXPIRE: (keys, [key, seconds]) => keys.expire(key!, Number(seconds) * 1000),
  PEXPIRE: (keys, [key, ms]) => keys.expire(key!, Number(ms)),
  PTTL: (keys, [key]) => keys.left(key!),
  TTL: (keys, [key]) => {
    const left = keys.left(key!);
    return left < 0 ? left : Math.round(left / 1000);
  },
  INCR: (keys, [key]) => count(keys, key!, 1),
  DECR: (keys, [key]) => count(keys, key!, -1),
  HGET: (keys, [key, field]) => keys.read(key!, isHash)?.get(field!) ?? null,
  HGETALL: (keys, [key]) => [...(keys.read(key!, isHash) ?? [])].flat(),
  HSET: (keys, [key, ...pairs]) => {
    const hash = keys.read(key!, isHash) ?? new Map<string, string>();
    const before = hash.size;
    for (let i = 0; i < pairs.length; i += 2) hash.set(pairs[i]!, pairs[i + 1]!);
    keys.write(key!, hash);
    return hash.size - before;
  },
  HDEL: (keys, [key, ...fields]) => {
    const hash = keys.read(key!, isHash);
    const gone = fields.filter((field) => hash?.delete(field)).length;
    if (hash?.size === 0) keys.delete(key!);
    return gone;
  },
  HINCRBY: (keys, [key, field, by]) => {
    const hash = keys.read(key!, isHash) ?? new Map<string, string>();
    const value = Number(hash.get(field!) ?? '0') + Number(by);
    hash.set(field!, String(value));
    keys.write(key!, hash);
    return value;
  },
  SADD: (keys, [key, ...members]) => {
    const set = keys.read(key!, isSet) ?? new Set<string>();
    const before = set.size;
    for (const member of members) set.add(member);
    keys.write(key!, set);
    return set.size - before;
  },
  SCARD: (keys, [key]) => keys.read(key!, isSet)?.size ?? 0,
  SPOP: (keys, [key, count]) => {
    const set = keys.read(key!, isSet);
    const taken = [...(set ?? [])].slice(0, Number(count));
    for (const member of taken) set!.delete(member);
    if (set?.size === 0) keys.delete(key!);
    return taken;
  },
  EVAL: (_keys, [script, count, ...args], call) => {
    const run = SCRIPTS.get(fold(script!));
    if (!run || count !== '1') throw new Error('ERR Error compiling script (the stand-in does not know it)');
    return run(call, args[0]!, args.slice(1));
  },
}));

function unknown([name, ...args]: string[]): FakeReply {
  return { error: `ERR unknown command '${name}', with args beginning with: ${args.map((a) => `'${a}' `).join('')}` };
}

type Script = (call: (...parts: Array<string | number>) => FakeReply, key: string, args: string[]) => FakeReply;
const fold = (script: string): string => script.replace(/\s+/g, ' ').trim();

/** Scripts that this app sends, by their text. Each has one key. */
const SCRIPTS = new Map<string, Script>([
  // lib/rateLimit.ts: count, for as long as the window lasts
  [
    fold(`local c = redis.call('INCR', KEYS[1])
          if c == 1 then
            redis.call('PEXPIRE', KEYS[1], ARGV[1])
          end
          return {c, redis.call('PTTL', KEYS[1])}`),
    (call, key, [windowMs]) => {
      const count = call('INCR', key);
      if (count === 1) call('PEXPIRE', key, windowMs!);
      return [count, call('PTTL', key)];
    },
  ],
  // auth/refresh-replay.ts: put, spend, note
  [
    fold(`redis.call('HSET', KEYS[1], 'v', ARGV[1], 'n', 0)
          redis.call('EXPIRE', KEYS[1], ARGV[2])
          return 1`),
    (call, key, [value, seconds]) => {
      call('HSET', key, 'v', value!, 'n', 0);
      call('EXPIRE', key, seconds!);
      return 1;
    },
  ],
  [
    fold(`if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
          local n = redis.call('HINCRBY', KEYS[1], 'n', 1)
          local cap = tonumber(ARGV[1])
          if n >= cap then redis.call('DEL', KEYS[1]) end
          if n > cap then return 0 end
          return 1`),
    (call, key, [cap]) => {
      if (call('EXISTS', key) === 0) return 0;
      const spent = Number(call('HINCRBY', key, 'n', 1));
      if (spent >= Number(cap)) call('DEL', key);
      return spent > Number(cap) ? 0 : 1;
    },
  ],
  [
    fold(`local cap = tonumber(ARGV[3])
          if redis.call('SCARD', KEYS[1]) >= cap then return cap end
          redis.call('SADD', KEYS[1], ARGV[1])
          if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
          return redis.call('SCARD', KEYS[1])`),
    (call, key, [member, seconds, cap]) => {
      if (Number(call('SCARD', key)) >= Number(cap)) return Number(cap);
      call('SADD', key, member!);
      if (Number(call('TTL', key)) < 0) call('EXPIRE', key, seconds!);
      return call('SCARD', key);
    },
  ],
  // rust/crates/zk-core/src/limits.rs: Node is asked instead, and counts it too
  [
    fold(`if redis.call('EXISTS', KEYS[1]) == 1 then
            redis.call('DECR', KEYS[1])
          end`),
    (call, key) => {
      if (call('EXISTS', key) === 1) call('DECR', key);
      return null;
    },
  ],
  // rust/crates/zk-app/src/lease.rs: keep it, if it is still ours, and give it back
  [
    fold(`if redis.call('get', KEYS[1]) == ARGV[1] then
            return redis.call('pexpire', KEYS[1], ARGV[2])
          end
          return 0`),
    (call, key, [mine, ms]) => (call('GET', key) === mine ? call('PEXPIRE', key, ms!) : 0),
  ],
  [
    fold(`if redis.call('get', KEYS[1]) == ARGV[1] then
            return redis.call('del', KEYS[1])
          end
          return 0`),
    (call, key, [mine]) => (call('GET', key) === mine ? call('DEL', key) : 0),
  ],
]);

/** The command at the front of `bytes`, or null while part of it is missing. */
function readCommand(bytes: Buffer): { command: string[]; length: number } | null {
  let at = 0;
  const count = (mark: string): number | null => {
    const end = bytes.indexOf('\r\n', at);
    if (end < 0) return null;
    const line = bytes.toString('latin1', at, end);
    if (!/^[*$]\d+$/.test(line) || line[0] !== mark) throw new Error(`not a command: ${JSON.stringify(line)}`);
    at = end + 2;
    return Number(line.slice(1));
  };
  const size = count('*');
  if (size === null) return null;
  const command: string[] = [];
  while (command.length < size) {
    const length = count('$');
    if (length === null || bytes.length < at + length + 2) return null;
    if (bytes.toString('latin1', at + length, at + length + 2) !== '\r\n') throw new Error('not a command: wrong length');
    command.push(bytes.toString('utf8', at, at + length));
    at += length + 2;
  }
  return { command, length: at };
}

export function encodeReply(reply: FakeReply): Buffer {
  if (reply === null) return Buffer.from('$-1\r\n');
  if (typeof reply === 'number') return Buffer.from(`:${reply}\r\n`);
  if (Array.isArray(reply)) return Buffer.concat([Buffer.from(`*${reply.length}\r\n`), ...reply.map(encodeReply)]);
  if (typeof reply === 'string') return Buffer.from(`$${Buffer.byteLength(reply)}\r\n${reply}\r\n`);
  return Buffer.from('error' in reply ? `-${reply.error}\r\n` : `+${reply.status}\r\n`);
}
