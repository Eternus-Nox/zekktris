/**
 * A Redis client with only what this app uses
 * -------------------------------------------
 * RESP2, which every Redis speaks ("Redis serialization protocol
 * specification" on redis.io), over TCP or TLS. The commands of a client go
 * out at once and in order over one connection, and the answers come back in
 * the same order. (The Rust gateway has its own: zk-gateway/src/redis.rs.)
 *
 * The app goes on without Redis. Each caller says how, and all of them count
 * on hearing soon that it isn't there:
 *  - Without a connection a command fails at once, but for those that come
 *    before the first try has ended: most clients are made for the command that
 *    follows. With enableOfflineQueue every command waits for a connection: that
 *    is for the listener of the event bus, whose one command nobody waits for.
 *  - With commandTimeout a command never takes longer than that.
 *  - One that is under way when the connection ends is sent again on the next,
 *    maxRetriesPerRequest times at most, so that a short break goes unnoticed.
 *    Redis may have carried it out the first time already. It isn't sent again
 *    once its caller has been told that it failed, and neither is the rest of
 *    a pipeline that was answered in part.
 *  - A new connection is tried for until there is one, every two seconds or
 *    sooner. It is "ready" when Redis has answered on it and has taken the
 *    subscriptions of the last one.
 *  - A line that is dead without a word (a host that froze, a firewall that
 *    forgot it) is noticed within ten seconds, because Redis is asked for a
 *    sign of life every five. TCP alone takes a quarter of an hour, and two
 *    hours on a connection that only listens.
 *
 * What it says about a failure names no keys or values, and a client that is
 * printed shows neither those nor its password.
 *
 * Left out, because nothing here uses it: Cluster and Sentinel, RESP3, scripts
 * by their hash, WATCH, commands that block, subscriptions to patterns, and
 * values that aren't text.
 */
import { EventEmitter } from 'node:events';
import { connect as connectTcp, isIP, type Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';

/** Until a new connection is ready, looking up the name included. */
const CONNECT_MS = 10_000;
/** How often to ask for a sign of life, and how long it may take to come. */
const PULSE_MS = 5_000;
/** A connection that ends sooner counts as a failed try. If Redis hung up on
    each one right away, there would be twenty a second otherwise. */
const LASTS_MS = 1_000;
/** How long quit() waits for the answers still to come. */
const QUIT_MS = 1_000;
/** The longest answers here (everyone who has just left, an event for everyone)
    stay far below this. What is longer isn't Redis talking. */
const MAX_REPLY = 64 * 1024 * 1024;
const MAX_LINE = 64 * 1024;
const MAX_DEPTH = 8;

const NOT_CONNECTED = 'Redis is not connected';
const LOST = 'the connection to Redis was lost';
const TOO_LATE = 'Redis did not answer in time';
const NOT_REDIS = 'this is not an answer from Redis';

// ── The protocol ─────────────────────────────────────────────────────────────

type Command = Array<string | number>;

/** In place of an answer: why there is none. It becomes an Error where someone
    awaits it, because only that one's stack says where in this app it was. */
export class Failure {
  readonly why: string;

  constructor(why: string) {
    this.why = why;
  }
}

export type Reply = string | number | null | Failure | Reply[];

export function encodeCommand(command: Command): string {
  let text = `*${command.length}\r\n`;
  for (const part of command) {
    const value = String(part);
    text += `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
  }
  return text;
}

/** Redis repeats a command it doesn't know, and a login code may be in it. */
const withoutArguments = (error: string): string =>
  error.replace(/, with args beginning with.*/s, '').slice(0, 200);

const CR = 0x0d;
const LF = 0x0a;

/**
 * Takes what comes in, in whatever pieces, and gives the answers that are
 * complete. Throws at anything that isn't RESP2: after that nobody can tell
 * which answer is whose.
 */
export class ReplyReader {
  /** What hasn't been read yet. It is joined when there is enough of it to go
      on: a long answer comes in a thousand pieces. */
  private pieces: Buffer[] = [];
  private held = 0;
  private needed = 0;
  /** The lists that have begun, the outermost first. */
  private readonly lists: Array<{ items: Reply[]; size: number }> = [];
  /** How much of the current answer has been read. */
  private length = 0;

  *read(piece: Buffer): Generator<Reply, void> {
    this.pieces.push(piece);
    this.held += piece.length;
    if (this.held < this.needed) return;
    this.needed = 0;
    const bytes = this.pieces.length === 1 ? piece : Buffer.concat(this.pieces);
    let at = 0;
    while (this.needed === 0) {
      const end = endOfLine(bytes, at);
      if (end < 0) break;
      const sign = String.fromCharCode(bytes[at]!);
      const line = bytes.toString('utf8', at + 1, end);
      let next = end + 2;
      const room = MAX_REPLY - this.length - (next - at);
      if (room < 0) throw new Error(NOT_REDIS);

      let value: Reply;
      let size = 0;
      switch (sign) {
        case '+':
          value = line;
          break;
        case '-':
          value = new Failure(withoutArguments(line));
          break;
        case ':':
          value = numberIn(line);
          break;
        case '$':
          size = sizeIn(line);
          if (size > room) throw new Error(NOT_REDIS);
          if (size < 0) {
            value = null;
            break;
          }
          next += size + 2;
          if (next > bytes.length) {
            this.needed = next - at;
            continue;
          }
          if (bytes[next - 2] !== CR || bytes[next - 1] !== LF) throw new Error(NOT_REDIS);
          value = bytes.toString('utf8', end + 2, next - 2);
          break;
        case '*':
          size = sizeIn(line);
          // No item is shorter than three bytes.
          if (size * 3 > room) throw new Error(NOT_REDIS);
          value = size < 0 ? null : [];
          break;
        default:
          throw new Error(NOT_REDIS);
      }
      this.length += next - at;
      at = next;

      if (Array.isArray(value) && size > 0) {
        if (this.lists.length === MAX_DEPTH) throw new Error(NOT_REDIS);
        this.lists.push({ items: value, size });
        continue;
      }
      // The last item completes its list, which may be the last of another.
      let list = this.lists.at(-1);
      while (list) {
        list.items.push(value);
        if (list.items.length < list.size) break;
        value = list.items;
        this.lists.pop();
        list = this.lists.at(-1);
      }
      if (list) continue;
      this.length = 0;
      yield value;
    }
    this.pieces = at < bytes.length ? [bytes.subarray(at)] : [];
    this.held = bytes.length - at;
  }
}

/** Where the line that begins at `at` ends; -1 when that isn't here yet. */
function endOfLine(bytes: Buffer, at: number): number {
  const end = bytes.indexOf(CR, at);
  if ((end < 0 ? bytes.length : end) - at > MAX_LINE) throw new Error(NOT_REDIS);
  if (end < 0 || end + 1 === bytes.length) return -1;
  if (bytes[end + 1] !== LF) throw new Error(NOT_REDIS);
  return end;
}

function numberIn(line: string): number {
  if (!/^[+-]?\d{1,19}$/.test(line)) throw new Error(NOT_REDIS);
  return Number(line);
}

/** How long a text or a list is. -1: there is none. */
function sizeIn(line: string): number {
  if (!/^(-1|\d{1,10})$/.test(line)) throw new Error(NOT_REDIS);
  return Number(line);
}

// ── Where it is ──────────────────────────────────────────────────────────────

interface Address {
  host: string;
  port: number;
  secure: boolean;
  /** What to say first on every connection. */
  greeting: Command[];
}

/** redis[s]://[[user]:password@]host[:port][/database]. What follows a question
    mark is ignored. */
function readAddress(text: string): Address {
  // Never says what the address is: it may hold a password.
  const wrong = (what: string) => new Error(`the address of Redis ${what}`);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw wrong('is not a URL');
  }
  const secure = url.protocol === 'rediss:';
  if (!secure && url.protocol !== 'redis:') throw wrong('does not begin with redis:// or rediss://');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw wrong('has no host in it');
  const database = /^\/?(\d*)\/?$/.exec(url.pathname);
  if (!database) throw wrong('has a database that is not a number');
  let user: string;
  let password: string;
  try {
    user = decodeURIComponent(url.username);
    password = decodeURIComponent(url.password);
  } catch {
    throw wrong('has a user name or a password that is not percent-encoded');
  }
  const greeting: Command[] = [];
  if (user) greeting.push(['AUTH', user, password]);
  else if (password) greeting.push(['AUTH', password]);
  if (Number(database[1]) > 0) greeting.push(['SELECT', Number(database[1])]);
  // Not PING: while it can't save its data (a full disk, say) Redis refuses
  // that along with every write, but goes on reading and passing on events.
  greeting.push(['EXISTS', 'zekktris:']);
  return { host, port: Number(url.port || 6379), secure, greeting };
}

/** A password given to a Redis that has none does no harm. Before version 6 it
    says the first, since then the second. (Not every "no password is set" is
    harmless: in protected mode it turns strangers away with "DENIED ...".) */
const NO_PASSWORD_NEEDED = /^ERR .*(no password is set|without any password configured)/;

// ── The client ───────────────────────────────────────────────────────────────

export interface RedisOptions {
  /** How often a command is sent again when the connection ends before its
      answer. null: as often as it takes. */
  maxRetriesPerRequest: number | null;
  /** false: a command fails at once while there is no connection. Otherwise it
      waits for one, and every try that fails counts as one of its retries. */
  enableOfflineQueue?: boolean;
  /** How long a command may take, in ms. Without it: as long as it takes. */
  commandTimeout?: number;
  /** How long it may take until a connection is ready, in ms. */
  connectTimeout?: number;
  /** Not to connect before connect() is called. */
  lazyConnect?: boolean;
  /** How long to wait after so many failed tries in a row, in ms. null: not to
      try again. */
  retryStrategy?: (failed: number) => number | null;
}

const backOff = (failed: number): number => Math.min(failed * 50, 2_000);

interface Events {
  /** From here on commands can be sent, until 'close'. */
  ready: [];
  /** Why a connection ended that wasn't meant to, or a try for one. Nobody has
      to listen for it. */
  error: [Error];
  close: [];
  message: [channel: string, message: string];
}

/** Commands that go out in one piece. */
interface Batch {
  text: string;
  size: number;
  /** How many answers are still to come. */
  missing: number;
  replies: Reply[];
  /** How often it may still be sent again. */
  retries: number;
  timer?: NodeJS.Timeout;
  /** Hears once, with an answer or a Failure for each command. null: it has. */
  done: ((replies: Reply[]) => void) | null;
}

function makeBatch(commands: Command[], retries: number, done: (replies: Reply[]) => void): Batch {
  const text = commands.map(encodeCommand).join('');
  return { text, size: commands.length, missing: commands.length, replies: [], retries, done };
}

function limitTime(batch: Batch, ms: number): void {
  // Reads what has come in first. When this process was busy all the while,
  // the answer is here and only nobody has looked.
  batch.timer = setTimeout(() => setImmediate(settle, batch, TOO_LATE), ms);
}

/** Tells the batch's caller. `why` stands in for the answers that are missing. */
function settle(batch: Batch, why = LOST): void {
  const { done, replies, size } = batch;
  if (!done) return;
  batch.done = null;
  clearTimeout(batch.timer);
  while (replies.length < size) replies.push(new Failure(why));
  done(replies);
}

/** Array.shift() moves all the others up, every time. With a hundred thousand
    commands under way that takes half a minute. */
class Queue<T> {
  private items: T[] = [];
  private dropped = 0;
  get first(): T | undefined {
    return this.items[this.dropped];
  }
  push(item: T): void {
    this.items.push(item);
  }
  drop(): void {
    this.dropped++;
    if (this.dropped * 2 > this.items.length) this.items = this.takeAll();
  }
  takeAll(): T[] {
    const left = this.items.slice(this.dropped);
    this.items = [];
    this.dropped = 0;
    return left;
  }
}

export class Redis extends EventEmitter<Events> {
  status: 'wait' | 'connecting' | 'ready' | 'reconnecting' | 'end' = 'wait';

  // Really private: these hold the password, keys and values, and whoever
  // prints a client would print them.
  readonly #address: Address;
  readonly #options: RedisOptions;
  /** The connection, or the try for one. */
  #socket: Socket | null = null;
  /** Sent, and not answered yet. */
  readonly #underWay = new Queue<Batch>();
  /** To be sent when there is a connection. */
  #waiting: Batch[] = [];
  readonly #channels = new Set<string>();
  /** Tries in a row. */
  #failed = 0;
  #readyAt = 0;
  #nextTry: NodeJS.Timeout | undefined;
  #closing = false;
  /** Made a moment ago, and the first try for a connection hasn't ended yet. */
  #starting = false;
  /** Hears what comes of connect(): null, or why it failed. */
  #caller: ((why: string | null) => void) | null = null;

  constructor(url: string, options: RedisOptions) {
    super();
    this.#address = readAddress(url);
    this.#options = options;
    if (options.lazyConnect) return;
    this.#starting = true;
    this.#open();
  }

  // ── Commands ───────────────────────────────────────────────────────────────

  ping(): Promise<string> {
    return this.#call('PING');
  }
  get(key: string): Promise<string | null> {
    return this.#call('GET', key);
  }
  /** From Redis 6.2 on. */
  getdel(key: string): Promise<string | null> {
    return this.#call('GETDEL', key);
  }
  /** Nothing is kept here for good. With NX: null if the key exists. */
  set(key: string, value: string, unit: 'EX' | 'PX', time: number, onlyNew?: 'NX'): Promise<'OK' | null> {
    return this.#call('SET', key, value, unit, time, ...(onlyNew ? [onlyNew] : []));
  }
  /** The same, and says what was there. From Redis 6.2 on. */
  swap(key: string, value: string, unit: 'EX' | 'PX', time: number): Promise<string | null> {
    return this.#call('SET', key, value, unit, time, 'GET');
  }
  del(...keys: string[]): Promise<number> {
    return this.#call('DEL', ...keys);
  }
  exists(key: string): Promise<number> {
    return this.#call('EXISTS', key);
  }
  pexpire(key: string, ms: number): Promise<number> {
    return this.#call('PEXPIRE', key, ms);
  }
  hget(key: string, field: string): Promise<string | null> {
    return this.#call('HGET', key, field);
  }
  hgetall(key: string): Promise<Record<string, string>> {
    return this.#call('HGETALL', key);
  }
  hset(key: string, field: string, value: string): Promise<number> {
    return this.#call('HSET', key, field, value);
  }
  hdel(key: string, field: string): Promise<number> {
    return this.#call('HDEL', key, field);
  }
  spop(key: string, count: number): Promise<string[]> {
    return this.#call('SPOP', key, count);
  }
  eval(script: string, numKeys: number, ...keysAndArgs: Array<string | number>): Promise<unknown> {
    return this.#call('EVAL', script, numKeys, ...keysAndArgs);
  }
  publish(channel: string, message: string): Promise<number> {
    return this.#call('PUBLISH', channel, message);
  }

  /** On this connection and every later one. From here on the client can only
      listen. */
  subscribe(channel: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#send([['SUBSCRIBE', channel]], ([reply]) => {
        if (reply instanceof Failure) return reject(new Error(reply.why));
        // Now, and not when the caller goes on: the next to come in may be a
        // message already.
        this.#channels.add(channel);
        resolve();
      });
    });
  }

  /** Commands that go out together. exec() never rejects. */
  pipeline(): Pipeline {
    return new Pipeline(async (commands) => {
      if (commands.length === 0) return [];
      return results(commands, await this.#ask(commands));
    });
  }

  /** Commands that Redis carries out together, with nothing in between, or not
      at all. In that case exec() rejects. */
  multi(): Pipeline {
    return new Pipeline(async (commands) => {
      const replies = await this.#ask([['MULTI'], ...commands, ['EXEC']]);
      const failure = replies.find((reply) => reply instanceof Failure);
      if (failure) throw new Error(failure.why);
      const all = replies.at(-1);
      return Array.isArray(all) ? results(commands, all) : null;
    });
  }

  async #call<T>(...command: Command): Promise<T> {
    const [reply] = await this.#ask([command]);
    if (reply instanceof Failure) throw new Error(reply.why);
    return decode(command, reply!) as T;
  }

  #ask(commands: Command[]): Promise<Reply[]> {
    return new Promise((resolve) => this.#send(commands, resolve));
  }

  #send(commands: Command[], done: (replies: Reply[]) => void): void {
    const { maxRetriesPerRequest, enableOfflineQueue, commandTimeout } = this.#options;
    const batch = makeBatch(commands, maxRetriesPerRequest ?? Infinity, done);
    if (this.#closing || this.status === 'end') return settle(batch, NOT_CONNECTED);
    if (this.status === 'ready') this.#write(batch);
    else if (enableOfflineQueue === false && !this.#starting) return settle(batch, NOT_CONNECTED);
    else this.#waiting.push(batch);
    if (commandTimeout !== undefined) limitTime(batch, commandTimeout);
  }

  #write(batch: Batch): void {
    this.#underWay.push(batch);
    this.#socket!.write(batch.text);
  }

  #take(reply: Reply): void {
    if (this.#channels.size > 0 && Array.isArray(reply) && reply[0] === 'message') {
      this.#tell('message', String(reply[1]), String(reply[2]));
      return;
    }
    const batch = this.#underWay.first;
    if (!batch) throw new Error(NOT_REDIS);
    if (batch.done) batch.replies.push(reply);
    if (--batch.missing > 0) return;
    this.#underWay.drop();
    settle(batch);
  }

  // ── The connection ─────────────────────────────────────────────────────────

  /** Resolves when it is ready. Rejects when this try comes to nothing, and
      says why; whether there is another is up to retryStrategy. */
  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.status !== 'wait' && this.status !== 'end') {
        return reject(new Error('Redis is connected already, or about to be'));
      }
      this.#closing = false;
      this.#failed = 0;
      this.#caller = (why) => (why === null ? resolve() : reject(new Error(why)));
      this.#open();
    });
  }

  /** Lets what is under way be answered, for a second at most, and ends the
      connection. Never rejects. */
  async quit(): Promise<void> {
    if (this.status === 'ready' && !this.#closing) {
      this.#closing = true;
      await new Promise((resolve) => {
        const batch = makeBatch([['QUIT']], 0, resolve);
        this.#write(batch);
        limitTime(batch, QUIT_MS);
      });
    }
    this.disconnect();
  }

  /** Ends the connection now. What is under way fails. */
  disconnect(): void {
    if (this.status === 'end') return;
    this.#closing = true;
    clearTimeout(this.#nextTry);
    this.#ended(this.#socket, NOT_CONNECTED);
  }

  #open(): void {
    const { host, port, secure, greeting } = this.#address;
    this.status = 'connecting';
    const socket = secure
      ? connectTls({ host, port, servername: isIP(host) ? undefined : host })
      : connectTcp({ host, port });
    this.#socket = socket;
    socket.setNoDelay(true);
    const deadline = setTimeout(
      () => this.#ended(socket, TOO_LATE),
      this.#options.connectTimeout ?? CONNECT_MS,
    );

    const reader = new ReplyReader();
    let heard = true;
    socket.on('data', (bytes: Buffer) => {
      heard = true;
      try {
        for (const reply of reader.read(bytes)) {
          // What an old connection still says must never answer a question on
          // the new one.
          if (socket !== this.#socket) return;
          this.#take(reply);
        }
      } catch (err) {
        this.#ended(socket, (err as Error).message);
      }
    });

    let pulse: NodeJS.Timeout | undefined;
    const askForSign = (): void => {
      if (socket !== this.#socket) return;
      if (!heard) return this.#ended(socket, TOO_LATE);
      heard = false;
      this.#write(makeBatch([['PING']], 0, () => undefined));
    };

    socket.once(secure ? 'secureConnect' : 'connect', () => {
      // The subscriptions belong to it: a listener that hears nothing must
      // never look ready.
      const commands = [...greeting, ...[...this.#channels].map((c): Command => ['SUBSCRIBE', c])];
      const batch = makeBatch(commands, 0, (replies) => {
        const failure = replies.find(
          (r): r is Failure => r instanceof Failure && !NO_PASSWORD_NEEDED.test(r.why),
        );
        if (failure) return this.#ended(socket, failure.why);
        // A port of this machine that nobody listens on may connect to itself,
        // and repeats what it is told.
        if (typeof replies[greeting.length - 1] !== 'number') return this.#ended(socket, NOT_REDIS);
        clearTimeout(deadline);
        // After what has come in is read, as in limitTime().
        pulse = setInterval(() => setImmediate(askForSign), PULSE_MS);
        this.#ready();
      });
      this.#write(batch);
    });

    // The message is empty when the name has several addresses and none answers.
    socket.on('error', (err: NodeJS.ErrnoException) => this.#ended(socket, err.message || String(err.code)));
    socket.on('close', () => {
      clearTimeout(deadline);
      clearInterval(pulse);
      this.#ended(socket, 'Redis closed the connection');
    });
  }

  #ready(): void {
    this.status = 'ready';
    this.#readyAt = performance.now();
    for (const batch of this.#waiting.splice(0)) if (batch.done) this.#write(batch);
    this.#caller?.(null);
    this.#caller = null;
    this.#tell('ready');
  }

  /** Of a connection, or of a try for one. */
  #ended(socket: Socket | null, why: string): void {
    // A socket says so several times, and maybe when there is a new one already.
    if (socket !== this.#socket) return;
    this.#socket = null;
    this.#starting = false;
    socket?.destroy();
    if (this.status === 'ready' && performance.now() - this.#readyAt > LASTS_MS) this.#failed = 0;
    const wait = this.#closing ? null : (this.#options.retryStrategy ?? backOff)(++this.#failed);
    this.status = wait === null ? 'end' : 'reconnecting';
    for (const batch of [...this.#underWay.takeAll(), ...this.#waiting.splice(0)]) {
      const inPart = batch.missing < batch.size;
      if (wait === null || inPart || batch.retries-- <= 0) settle(batch);
      else if (batch.done) this.#waiting.push(batch);
    }
    this.#caller?.(why);
    this.#caller = null;
    if (!this.#closing) this.#tell('error', new Error(why));
    this.#tell('close');
    if (wait !== null) this.#nextTry = setTimeout(() => this.#open(), wait);
  }

  /** On a stack of its own: a listener that throws must not keep the answers
      behind a message from being read. */
  #tell<E extends keyof Events>(event: E, ...args: Events[E]): void {
    process.nextTick(() => {
      // An 'error' that nobody listens for would be thrown.
      if (event === 'error' && this.listenerCount('error') === 0) return;
      (this as EventEmitter).emit(event, ...args);
    });
  }
}

/** What came of a command: [null, answer] or [error]. */
type Result = [error: Error | null, reply?: unknown];

/** The commands that gateway/presence.ts sends together. */
export class Pipeline {
  private readonly commands: Command[] = [];
  private readonly run: (commands: Command[]) => Promise<Result[] | null>;

  constructor(run: (commands: Command[]) => Promise<Result[] | null>) {
    this.run = run;
  }

  hget(key: string, field: string): this {
    return this.add('HGET', key, field);
  }
  hgetall(key: string): this {
    return this.add('HGETALL', key);
  }
  hset(key: string, field: string, value: string): this {
    return this.add('HSET', key, field, value);
  }
  hdel(key: string, field: string): this {
    return this.add('HDEL', key, field);
  }
  pexpire(key: string, ms: number): this {
    return this.add('PEXPIRE', key, ms);
  }
  private add(...command: Command): this {
    this.commands.push(command);
    return this;
  }

  /** What came of each command, in order. */
  exec(): Promise<Result[] | null> {
    return this.run(this.commands);
  }
}

function results(commands: Command[], replies: Reply[]): Result[] {
  return commands.map((command, i) => {
    const reply = replies[i]!;
    return reply instanceof Failure ? [new Error(reply.why)] : [null, decode(command, reply)];
  });
}

/** Redis gives a hash as a list: field, value, field, value. */
function decode([name]: Command, reply: Reply): unknown {
  if (name !== 'HGETALL' || !Array.isArray(reply)) return reply;
  const pairs: Array<[string, Reply]> = [];
  for (let i = 0; i < reply.length; i += 2) pairs.push([String(reply[i]), reply[i + 1]!]);
  return Object.fromEntries(pairs);
}
