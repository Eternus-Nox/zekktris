/**
 * A stand-in for Redis: real TCP, RESP2, one keyspace, and exactly the commands
 * and scripts Zekktris sends. Anything else is an error and noted in `unknown`,
 * and a world that ends with something in there fails.
 */
import net from 'node:net';
import { closeServer, listen } from './ports';
import { BUS_CHANNEL } from './settings';

type Reply = string | Buffer | number | null | { status: string } | { error: string } | Reply[];
type Value = string | Map<string, string> | Set<string>;

interface Connection {
  socket: net.Socket;
  unread: Buffer;
  channels: Set<string>;
  /** The commands since MULTI. */
  queued: string[][] | null;
}

export interface Published {
  channel: string;
  message: string;
  /** Date.now() when it came in. */
  at: number;
  /** Whether a server published it, and not the harness. */
  fromServer: boolean;
}

const OK = { status: 'OK' };

export class FakeRedis {
  port = 0;
  /** The commands that came in and how often each did. */
  readonly counts = new Map<string, number>();
  /** Every message published, by the servers or by the harness. */
  readonly published: Published[] = [];
  readonly unknown: string[] = [];
  /** Loses the messages it says yes to. The publisher doesn't notice. */
  dropPublish: ((message: string) => boolean) | null = null;

  private server: net.Server | null = null;
  private readonly connections = new Set<Connection>();
  private readonly data = new Map<string, { value: Value; expiresAt: number | null }>();
  /** What came in since pause(). */
  private waiting: Array<() => void> | null = null;
  private hadFault = false;

  get url(): string {
    return `redis://127.0.0.1:${this.port}`;
  }

  /** Listens, after stop() on the same port as before. */
  async start(): Promise<void> {
    this.server = net.createServer((socket) => this.accept(socket));
    this.port = await listen(this.server, this.port || undefined);
  }

  /** Redis is gone: no new connections, the open ones are cut. Its data stays;
   *  add flush() for a restart, since production runs without persistence. */
  async stop(): Promise<void> {
    if (!this.server) return;
    const closed = closeServer(this.server);
    this.server = null;
    this.cut();
    await closed;
  }

  /** Cuts every open connection. New ones are welcome at once. */
  cut(): void {
    this.hadFault = true;
    for (const { socket } of this.connections) socket.destroy();
  }

  /** Redis hangs: it takes everything in and answers nothing. */
  pause(): void {
    this.hadFault = true;
    this.waiting ??= [];
  }

  /** Answers what piled up, in order, and goes on. */
  resume(): void {
    const waiting = this.waiting ?? [];
    this.waiting = null;
    for (const work of waiting) work();
  }

  flush(): void {
    this.data.clear();
  }

  /** Ends every fault, and says whether the connections had suffered any. */
  async restore(): Promise<boolean> {
    const { hadFault } = this;
    this.hadFault = false;
    this.dropPublish = null;
    this.resume();
    if (!this.server) await this.start();
    return hadFault;
  }

  /** Publishes any text or bytes. For proper events there is `world.bus`. */
  publish(message: string | Buffer, channel = BUS_CHANNEL): void {
    this.whenAnswering(() => this.deliver(channel, message, false));
  }

  /** How often a command has come in. */
  count(command: string): number {
    return this.counts.get(command) ?? 0;
  }

  subscribers(channel = BUS_CHANNEL): number {
    return [...this.connections].filter((c) => c.channels.has(channel)).length;
  }

  /** Runs one command, as a client would: `call('HGETALL', key)`. */
  call(...args: string[]): Reply {
    return this.execute(args);
  }

  /** A hash as an object, empty if there is none. */
  hash(key: string): Record<string, string> {
    return Object.fromEntries(this.read(key, isHash) ?? []);
  }

  private accept(socket: net.Socket): void {
    const connection: Connection = {
      socket,
      unread: Buffer.alloc(0),
      channels: new Set(),
      queued: null,
    };
    this.connections.add(connection);
    socket.setNoDelay(true);
    socket.on('error', () => {});
    socket.on('close', () => this.connections.delete(connection));
    socket.on('data', (chunk) => {
      connection.unread = Buffer.concat([connection.unread, chunk]);
      for (;;) {
        const command = readCommand(connection.unread);
        if (!command) return;
        connection.unread = connection.unread.subarray(command.length);
        this.whenAnswering(() => this.answer(connection, command.args));
      }
    });
  }

  private whenAnswering(work: () => void): void {
    if (this.waiting) this.waiting.push(work);
    else work();
  }

  private answer(connection: Connection, args: string[]): void {
    const { socket, channels } = connection;
    if (socket.destroyed) return;
    const name = args[0]!.toUpperCase();
    this.counts.set(name, this.count(name) + 1);
    const reply = (r: Reply) => socket.write(encode(r));

    if (name === 'SUBSCRIBE') {
      for (const channel of args.slice(1)) {
        channels.add(channel);
        reply(['subscribe', channel, channels.size]);
      }
    } else if (channels.size > 0 && name === 'PING') {
      reply(['pong', args[1] ?? '']);
    } else if (channels.size > 0 && name !== 'QUIT') {
      reply({ error: `ERR Can't execute '${name.toLowerCase()}': this connection is subscribed` });
    } else if (name === 'MULTI') {
      connection.queued = [];
      reply(OK);
    } else if (name === 'EXEC') {
      const queued = connection.queued ?? [];
      connection.queued = null;
      reply(queued.map((command) => this.run(command)));
    } else if (connection.queued) {
      connection.queued.push(args);
      reply({ status: 'QUEUED' });
    } else {
      reply(this.run(args));
      if (name === 'QUIT') socket.end();
    }
  }

  private deliver(channel: string, message: string | Buffer, fromServer: boolean): number {
    const text = message.toString();
    this.published.push({ channel, message: text, at: Date.now(), fromServer });
    if (this.dropPublish?.(text)) return 0;
    const subscribed = [...this.connections].filter((c) => c.channels.has(channel));
    for (const { socket } of subscribed) socket.write(encode(['message', channel, message]));
    return subscribed.length;
  }

  private run(args: string[]): Reply {
    try {
      return this.execute(args);
    } catch (error) {
      return { error: (error as Error).message };
    }
  }

  private execute([command = '', ...args]: string[]): Reply {
    const [key = '', first = '', second = ''] = args;
    const name = command.toUpperCase();
    switch (name) {
      case 'PING':
        return { status: 'PONG' };
      case 'INFO': // ioredis waits for loading:0 before it sends anything else
        return '# Server\r\nredis_version:7.2.0\r\n# Persistence\r\nloading:0\r\n';
      case 'AUTH':
      case 'CLIENT':
      case 'SELECT':
      case 'QUIT':
        return OK;
      case 'PUBLISH':
        return this.deliver(key, first, true);

      case 'GET':
        return this.read(key, isString);
      case 'GETDEL': {
        const value = this.read(key, isString);
        this.data.delete(key);
        return value;
      }
      case 'SET':
        return this.set(key, first, args.slice(2));
      case 'INCR': {
        const value = String(BigInt(this.read(key, isString) ?? '0') + 1n);
        this.data.set(key, { value, expiresAt: this.data.get(key)?.expiresAt ?? null });
        return Number(value);
      }
      case 'DEL':
        return args.filter((k) => this.exists(k) && this.data.delete(k)).length;
      case 'EXISTS':
        return args.filter((k) => this.exists(k)).length;
      case 'EXPIRE':
        return this.expire(key, Number(first) * 1000);
      case 'PEXPIRE':
        return this.expire(key, Number(first));
      case 'TTL': {
        const ms = this.expiresIn(key);
        return ms < 0 ? ms : Math.ceil(ms / 1000);
      }
      case 'PTTL':
        return this.expiresIn(key);

      case 'HGET':
        return this.read(key, isHash)?.get(first) ?? null;
      case 'HEXISTS':
        return this.read(key, isHash)?.has(first) ? 1 : 0;
      case 'HGETALL':
        return [...(this.read(key, isHash) ?? [])].flat();
      case 'HSET': {
        const hash = this.readOrMake(key, isHash, () => new Map<string, string>());
        const before = hash.size;
        for (let i = 1; i < args.length; i += 2) hash.set(args[i]!, args[i + 1]!);
        return hash.size - before; // how many are new: the heartbeat goes by it
      }
      case 'HDEL': {
        const hash = this.read(key, isHash);
        if (!hash) return 0;
        const gone = args.slice(1).filter((field) => hash.delete(field)).length;
        if (hash.size === 0) this.data.delete(key);
        return gone;
      }
      case 'HINCRBY': {
        const hash = this.readOrMake(key, isHash, () => new Map<string, string>());
        const value = BigInt(hash.get(first) ?? '0') + BigInt(second);
        hash.set(first, String(value));
        return Number(value);
      }

      case 'SADD': {
        const members = this.readOrMake(key, isSet, () => new Set<string>());
        const before = members.size;
        for (const member of args.slice(1)) members.add(member);
        return members.size - before;
      }
      case 'SCARD':
        return this.read(key, isSet)?.size ?? 0;
      case 'SPOP': {
        if (first === '') return this.neverSeen('SPOP without a count');
        const members = this.read(key, isSet) ?? new Set<string>();
        const taken = [...members].slice(0, Number(first));
        for (const member of taken) members.delete(member);
        if (members.size === 0) this.data.delete(key);
        return taken;
      }

      case 'EVAL': {
        const script = SCRIPTS.get(fold(key));
        if (!script) return this.neverSeen(`EVAL ${fold(key).slice(0, 80)}`);
        return script((...a) => this.execute(a.map(String)), second, args.slice(3));
      }
      default:
        return this.neverSeen([name, ...args.slice(0, 2)].join(' '));
    }
  }

  private neverSeen(what: string): never {
    this.unknown.push(what);
    throw new Error(`ERR the stand-in doesn't know: ${what}`);
  }

  private set(key: string, value: string, options: string[]): Reply {
    let expiresAt: number | null = null;
    let onlyNew = false;
    for (let i = 0; i < options.length; i++) {
      const option = options[i]!.toUpperCase();
      if (option === 'NX') onlyNew = true;
      else if (option === 'EX') expiresAt = Date.now() + Number(options[++i]) * 1000;
      else if (option === 'PX') expiresAt = Date.now() + Number(options[++i]);
      else this.neverSeen(`SET … ${option}`);
    }
    if (onlyNew && this.exists(key)) return null;
    this.data.set(key, { value, expiresAt });
    return OK;
  }

  private expire(key: string, ms: number): number {
    if (!this.exists(key)) return 0;
    this.data.get(key)!.expiresAt = Date.now() + ms;
    return 1;
  }

  /** As PTTL: -2 without the key, -1 without an expiry. */
  private expiresIn(key: string): number {
    if (!this.exists(key)) return -2;
    const { expiresAt } = this.data.get(key)!;
    return expiresAt === null ? -1 : expiresAt - Date.now();
  }

  private exists(key: string): boolean {
    const entry = this.data.get(key);
    if (entry && entry.expiresAt !== null && entry.expiresAt <= Date.now()) this.data.delete(key);
    return this.data.has(key);
  }

  private read<T extends Value>(key: string, isKind: (v: Value) => v is T): T | null {
    if (!this.exists(key)) return null;
    const { value } = this.data.get(key)!;
    if (isKind(value)) return value;
    throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
  }

  private readOrMake<T extends Value>(key: string, isKind: (v: Value) => v is T, make: () => T): T {
    const existing = this.read(key, isKind);
    if (existing !== null) return existing;
    const value = make();
    this.data.set(key, { value, expiresAt: null });
    return value;
  }
}

const isString = (v: Value): v is string => typeof v === 'string';
const isHash = (v: Value): v is Map<string, string> => v instanceof Map;
const isSet = (v: Value): v is Set<string> => v instanceof Set;

type Script = (
  call: (...args: Array<string | number>) => Reply,
  key: string,
  args: string[],
) => Reply;

const fold = (script: string) => script.replace(/\s+/g, ' ').trim();

/** The scripts Zekktris sends, by their text. Each has one key. */
const SCRIPTS = new Map<string, Script>([
  // lib/rateLimit.ts and the Rust gateway: a fixed window
  [
    fold(`local c = redis.call('INCR', KEYS[1])
          if c == 1 then
            redis.call('PEXPIRE', KEYS[1], ARGV[1])
          end
          return {c, redis.call('PTTL', KEYS[1])}`),
    (call, key, [windowMs = '']) => {
      const count = call('INCR', key);
      if (count === 1) call('PEXPIRE', key, windowMs);
      return [count, call('PTTL', key)];
    },
  ],
  // cluster.ts: keep the leader lease, give it back
  [
    fold(`if redis.call("get", KEYS[1]) == ARGV[1] then
            return redis.call("pexpire", KEYS[1], ARGV[2])
          else return 0 end`),
    (call, key, [holder = '', ms = '']) =>
      call('GET', key) === holder ? call('PEXPIRE', key, ms) : 0,
  ],
  [
    fold(`if redis.call("get", KEYS[1]) == ARGV[1] then
            return redis.call("del", KEYS[1])
          else return 0 end`),
    (call, key, [holder = '']) => (call('GET', key) === holder ? call('DEL', key) : 0),
  ],
  // auth/refresh-replay.ts: put, spend, note
  [
    fold(`redis.call('HSET', KEYS[1], 'v', ARGV[1], 'n', 0)
          redis.call('EXPIRE', KEYS[1], ARGV[2])
          return 1`),
    (call, key, [value = '', seconds = '']) => {
      call('HSET', key, 'v', value, 'n', 0);
      call('EXPIRE', key, seconds);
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
    (call, key, [member = '', seconds = '', cap]) => {
      if (Number(call('SCARD', key)) >= Number(cap)) return Number(cap);
      call('SADD', key, member);
      if (Number(call('TTL', key)) < 0) call('EXPIRE', key, seconds);
      return call('SCARD', key);
    },
  ],
]);

/** The command at the front of `bytes`, or null while part of it is missing. */
function readCommand(bytes: Buffer): { args: string[]; length: number } | null {
  let at = 0;
  const count = (mark: string): number | null => {
    const end = bytes.indexOf('\r\n', at);
    if (end < 0) return null;
    const line = bytes.toString('latin1', at, end);
    if (line[0] !== mark) throw new Error(`not a RESP array of bulk strings: ${line}`);
    at = end + 2;
    return Number(line.slice(1));
  };
  const size = count('*');
  if (size === null) return null;
  const args: string[] = [];
  while (args.length < size) {
    const length = count('$');
    if (length === null || bytes.length < at + length + 2) return null;
    args.push(bytes.toString('utf8', at, at + length));
    at += length + 2;
  }
  return { args, length: at };
}

function encode(reply: Reply): Buffer {
  if (reply === null) return Buffer.from('$-1\r\n');
  if (typeof reply === 'number') return Buffer.from(`:${reply}\r\n`);
  if (Array.isArray(reply)) {
    return Buffer.concat([Buffer.from(`*${reply.length}\r\n`), ...reply.map(encode)]);
  }
  if (typeof reply === 'string' || Buffer.isBuffer(reply)) {
    const bytes = Buffer.from(reply);
    return Buffer.concat([Buffer.from(`$${bytes.length}\r\n`), bytes, Buffer.from('\r\n')]);
  }
  return Buffer.from('error' in reply ? `-${reply.error}\r\n` : `+${reply.status}\r\n`);
}
