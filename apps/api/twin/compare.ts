/**
 * Whether two servers did the same. Not everything can be equal: each makes up
 * ids, tokens and times of its own. Such a value must be of the same kind on
 * both sides, and from then on the one of A always stands where B has its own.
 */
import { createHash, createHmac } from 'node:crypto';
import { SNOWFLAKE_EPOCH_MS, TIMESTAMP_SHIFT } from '@zekktris/shared/snowflake';
import { hashRefreshToken } from '../src/auth/tokens';
import { decryptField, isEncrypted } from '../src/lib/fieldCrypto';
import { parse, type Json } from './json';
import { settings } from './post-office';
import type { Answer, Effects, RowChange } from './side';

/** Values nobody can foresee, by the name they stand under. `same` is the part
 *  that can be. */
const RANDOM: Record<string, RegExp> = {
  /** Of a deleted account. */
  email: /^(?<same>deleted-\d+)-[0-9a-f]{24}@deleted\.invalid$/,
  'the key of a file': /^[\w-]{22}$/,
  accessToken: /^eyJ/,
  refreshToken: /^eyJ/,
  requestId: /^[\w-]{8,}$/,
  /** Of an invite, of a device that signs in. */
  code: /^([a-hjkmnp-zA-HJKMNP-Z2-9]{8}|\d{16})$/,
  /** Of a bot, of a webhook, in the link of a mail, of the iPhone's widgets. And
   *  a pass for a call. */
  token: /^((zkbot_)?[\w-]{43}|[\w-]{32}|eyJ[\w-]+\.[\w-]+\.[\w-]+)$/,
  /** Whoever is rung can decline with it. */
  declineToken: /^v1(\.\d+){5}\.[\w-]{43}$/,
  /** Of somebody in a call. */
  sessionId: /^vc-[0-9a-z]{12}$/,
  session_id: /^vc-[0-9a-z]{12}$/,
  token_hash: /^[0-9a-f]{64}$/,
  bot_token_hash: /^[0-9a-f]{64}$/,
  password_hash: /^scrypt-v1\$[0-9a-f]{32}\$[0-9a-f]{128}$/,
  /** In the cookie that keeps somebody signed in. */
  refresh_token: /^[\w-]{43}$/,
  /** If nobody has got the token: with the cookie it is known already. */
  refresh_token_hash: /^[0-9a-f]{64}$/,
  deviceCode: /^[\w-]{43}$/,
  userCode: /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/,
  /** Of the second factor, and by which a bot sees that an event is from here. */
  secret: /^([A-Z2-7]{32}|zkbsec_[0-9a-f]{48})$/,
  recoveryCodes: /^([A-Z2-7]{4}-){3}[A-Z2-7]{4}$/,
  /** What a passkey signs, and where it waits until then. */
  challenge: /^[\w-]{43}$/,
  challengeId: /^[\w-]{24}$/,
};
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
/** What the servers keep of such a value, and look for. */
const KEPT: Record<string, (value: string) => string[]> = {
  refresh_token: (token) => [hashRefreshToken(token), hashRefreshToken(token).slice(0, 16)],
  deviceCode: (code) => [sha256(code)],
  userCode: (code) => [code.replace('-', '')],
  recoveryCodes: (code) => [sha256(code.replaceAll('-', ''))],
};
/** Numbers that depend on when a request came in, and by how much. */
const RUNNING: Record<string, number> = {
  iat: 3, nbf: 3, exp: 3, uptimeSeconds: 60, retryAfterMs: 3000, retryAfterSeconds: 3, 'retry-after': 3, timestamp: 3, expiresIn: 1, createdAt: 3000, expiresAt: 3000, remainingMs: 3000,
  total_seconds: 3, durationMs: 3000, 'apns-expiration': 3, ageSec: 3, tookMs: 500, mtimeMs: 3000,
  // Which of the programs it was, and how long something took it.
  workerId: 1023, latencyMs: 1000, elapsedMs: 5000, zekktris_uptime_seconds: 60, zekktris_db_latency_ms: 1000,
};
/** The pass that goes with a letter: each program makes one when it needs the
 *  first, and keeps it. */
const PASS = /\.authorization\.claims\.(iat|exp)$/;
/** Lists whose order means nothing, and which the servers don't put in any. */
const SETS = /\.viewableChannelIds$|^events\[\d+\]\.a\.(guildIds|userIds|dmChannelIds)$/;
/** Headers that say something about the connection, or the moment. */
const NOT_COMPARED = new Set(['date', 'connection', 'keep-alive', 'content-length', 'transfer-encoding', 'x-request-id', 'x-answered-here']);
/** Whether there is one has to be the same. */
const FRAMING = ['content-length', 'transfer-encoding', 'x-request-id'];

const ID = /^\d{15,20}$/;
const FILE = /^\/cdn\/(\d+)\/([\w-]{22})\/([^/]+)$/;
const TIME = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d(:?\d\d)?)$/;
/** The same, somewhere in a text. */
const MOMENT = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/;
const COOKIE = /^zekktris_refresh=([^;]+)(;.*)$/;
/** In Redis: a refresh token under seal, and when a device may ask again. */
const SEALED = /^v=[A-Za-z0-9+/]+=*$/;
const NOT_BEFORE = /^(\d{13}):(\d+)$/;
const SLOW_MS = 3000;

export class Comparison {
  private readonly toB = new Map<string, string>();
  private readonly toA = new Map<string, string>();
  private differences: string[] = [];
  private sentAt = { a: 0, b: 0 };
  /** One of them took so much longer: what it did last it did later. */
  private longer = 0;
  /** For each place with a time: how often it had no more than milliseconds in
   *  one of them alone, and how often it had more in both. */
  private readonly coarse = new Map<string, { a: number; b: number; neither: number }>();
  /** The rows of one transaction have one time between them, which counts once,
   *  also where the other one writes each by itself. */
  private readonly timed = new Set<string>();

  /** Ids and times from here on were made by the servers. */
  private readonly since: number;

  constructor(since: number) {
    this.since = since;
  }

  /** A text for A as B has to get it. (A checksum can begin with digits alone.) */
  forB(text: string): string {
    let translated = text.replace(/\d{15,20}(?![\da-f])/g, (id) => this.toB.get(id) ?? id);
    for (const [a, b] of this.toB) if (!ID.test(a) && translated.includes(a)) translated = translated.replaceAll(a, b);
    return translated;
  }

  /** `inPieces`: B may send it before it knows how long it gets. */
  answers(a: Answer, b: Answer, sentAt: { a: number; b: number }, inPieces = false): string[] {
    this.sentAt = sentAt;
    this.longer = Math.abs(a.ms - b.ms);
    this.differences = [];
    this.leaf(a.status, b.status, 'status');
    const names = new Set([...Object.keys(a.headers), ...Object.keys(b.headers)]);
    for (const name of names) if (!NOT_COMPARED.has(name)) this.header(name, a.headers[name], b.headers[name]);
    // Nothing can be sent as no bytes, or as no pieces.
    const framing = !inPieces && (a.body.length || b.body.length) ? FRAMING : ['x-request-id'];
    for (const name of framing) this.leaf(name in a.headers, name in b.headers, `has a header ${name}`);
    if (b.ms > a.ms + 500) this.differ('time', `${Math.round(a.ms)} ms`, `${Math.round(b.ms)} ms`);
    if (a.json !== undefined && b.json !== undefined) this.compare(a.json, b.json, 'body');
    else if (!a.body.equals(b.body)) this.differ('body', a.body.toString().slice(0, 300), b.body.toString().slice(0, 300));
    return this.differences;
  }

  effects(a: Effects, b: Effects, refused: boolean): string[] {
    this.differences = [];
    this.compare(a.events, b.events, 'events');
    this.rows(a.rows, b.rows);
    this.redis(a.redis, b.redis);
    // For a request that is refused in the end, A may leave a file for the sweep.
    if (!(refused && b.files.length === 0)) this.compare(a.files, b.files, 'files');
    this.compare(a.letters, b.letters, 'letters');
    if (a.complaints.length !== b.complaints.length) {
      this.differ('errors in the log', a.complaints.join('\n'), b.complaints.join('\n'));
    }
    if (a.telltales.length + b.telltales.length > 0) this.differ('what no log may say', a.telltales.join('\n'), b.telltales.join('\n'));
    return this.differences;
  }

  /** Columns that one server fills with its own clock (milliseconds) and the
   *  other with the database's (microseconds): equal to the eye, but not to an
   *  "is it still what I read" in SQL. */
  clocks(): string[] {
    // One in a thousand of the database's looks like the others.
    return [...this.coarse]
      .filter(([, { a, b, neither }]) => Math.max(a, b) > 2 + neither / 200)
      .map(([place, { a, b, neither }]) => `${place}: milliseconds only in A ${a} times, only in B ${b} times, in neither ${neither} times`);
  }

  private differ(path: string, a: unknown, b: unknown): void {
    const show = (value: unknown) => (value === undefined ? 'nothing' : JSON.stringify(value));
    this.differences.push(`${path}\n      A ${show(a)}\n      B ${show(b)}`);
  }

  private header(name: string, a: string | undefined, b: string | undefined): void {
    const [cookieA, cookieB] = [COOKIE.exec(a ?? ''), COOKIE.exec(b ?? '')];
    if (name !== 'set-cookie' || !cookieA || !cookieB) return this.compare(a, b, `header ${name}`);
    this.leaf(cookieA[2], cookieB[2], `header ${name}`);
    this.leaf(cookieA[1], cookieB[1], `header ${name}: refresh_token`);
  }

  private compare(a: Json | undefined, b: Json | undefined, path: string): void {
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return this.differ(path, a, b);
      const [these, those] = SETS.test(path) ? [a.toSorted(), b.toSorted()] : [a, b];
      these.forEach((value, i) => this.compare(value, those[i], `${path}[${i}]`));
    } else if (isObject(a) && isObject(b)) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) this.compare(a[key], b[key], `${path}.${key}`);
    } else this.leaf(a, b, path);
  }

  private leaf(a: Json | undefined, b: Json | undefined, path: string): void {
    const key = /(\w[\w-]*)(\[\d+\])?$/.exec(path)?.[1] ?? '';
    if (typeof a === 'string' && typeof b === 'string') {
      if (this.sameText(a, b, key, path)) return;
    } else if (a === b) return;
    const slack = PASS.test(path) ? RUNNING[key]! + (Date.now() - this.since) / 1000 : RUNNING[key];
    if (slack !== undefined && a != null && b != null && Math.abs(Number(a) - Number(b)) <= slack) return;
    this.differ(path, a, b);
  }

  private sameText(a: string, b: string, key: string, path: string): boolean {
    if (ID.test(a) && ID.test(b) && this.isNew(a) && this.isNew(b)) return this.bind(a, b);
    // How far something is done, which is some time before now.
    if (ID.test(a) && ID.test(b) && path.endsWith('instance_settings.value')) return Math.abs(madeAt(a) - madeAt(b)) < SLOW_MS;
    if (TIME.test(a) && TIME.test(b)) return this.sameTime(a, b, path);
    if (a === b) return true;
    if (this.toB.get(a) === b || this.forB(a) === b) return true;
    if (isEncrypted(a) && isEncrypted(b)) return this.sameText(decryptField(a), decryptField(b), key, path);
    if (SEALED.test(a) && SEALED.test(b)) return a.length === b.length;
    const [waitA, waitB] = [NOT_BEFORE.exec(a), NOT_BEFORE.exec(b)];
    if (waitA && waitB) return waitA[2] === waitB[2] && Math.abs(Number(waitA[1]) - Number(waitB[1])) < SLOW_MS;
    if (a.startsWith('{') && b.startsWith('{')) return this.sameParts(parse(a), parse(b), path);
    const [fileA, fileB] = [FILE.exec(a), FILE.exec(b)];
    if (fileA && fileB) {
      const parts = ['id', 'the key of a file', 'name'];
      return parts.every((part, i) => this.sameText(fileA[i + 1]!, fileB[i + 1]!, part, path));
    }
    const [momentA, momentB] = [MOMENT.exec(a)?.[0], MOMENT.exec(b)?.[0]];
    if (momentA && momentB) return a.replace(momentA, '') === b.replace(momentB, '') && this.sameTime(momentA, momentB, path);
    const kind = RANDOM[key];
    if (!kind?.test(a) || !kind.test(b) || a.length !== b.length || kind.exec(a)!.groups?.same !== kind.exec(b)!.groups?.same) return false;
    // What is only random can begin like a token, too.
    if (/^eyJ.*\./.test(a) || key === 'declineToken') {
      // Two of the same second are one text, for which the other may have two.
      this.toB.set(a, b);
      // Nobody here goes into a call, where a wrong one would be noticed.
      return key === 'declineToken' ? isSameCall(a, b) : this.sameClaims(a, b, path) && isForLivekit(a) === isForLivekit(b);
    }
    const kept = KEPT[key] ?? (() => []);
    return this.bind(a, b) && kept(a).every((trace, i) => this.bind(trace, kept(b)[i]!));
  }

  private sameClaims(a: string, b: string, path: string): boolean {
    const part = (token: string, i: number) => parse(Buffer.from(token.split('.')[i]!, 'base64url').toString());
    return [0, 1].every((i) => this.sameParts(part(a, i), part(b, i), `${path} (${i ? 'claims' : 'head'})`));
  }

  /** What stands in a text. */
  private sameParts(a: Json, b: Json, path: string): boolean {
    const before = this.differences.length;
    this.compare(a, b, path);
    return this.differences.length === before;
  }

  private sameTime(a: string, b: string, path: string): boolean {
    const [ta, tb] = [Date.parse(a), Date.parse(b)];
    if (ta < this.since && tb < this.since) return a === b;
    const place = path.replace(/\[\d+\]/g, '');
    const times = this.coarse.get(place) ?? { a: 0, b: 0, neither: 0 };
    this.coarse.set(place, times);
    const [inA, inB] = [`${place} A ${a}`, `${place} B ${b}`];
    if (!isCoarse(a) && !isCoarse(b)) times.neither += this.timed.has(inA) && this.timed.has(inB) ? 0 : 1;
    else if (!isCoarse(b)) times.a += this.timed.has(inA) ? 0 : 1;
    else if (!isCoarse(a)) times.b += this.timed.has(inB) ? 0 : 1;
    this.timed.add(inA).add(inB);
    return Math.abs(ta - this.sentAt.a - (tb - this.sentAt.b)) < SLOW_MS + this.longer;
  }

  /** Made since the run began. (From later than now is none of theirs: a
   *  number that stands for something else.) */
  private isNew(id: string): boolean {
    return madeAt(id) >= this.since && madeAt(id) < Date.now() + SLOW_MS;
  }

  /** From now on the one is where the other is. False: one of them had another
   *  partner already. */
  bind(a: string, b: string): boolean {
    if (this.toB.has(a) || this.toA.has(b)) return this.toB.get(a) === b;
    this.toB.set(a, b);
    this.toA.set(b, a);
    return true;
  }

  private rows(a: RowChange[], b: RowChange[]): void {
    const name = ({ table, key }: RowChange) => `${table} ${key.map(opened).join(' ')}`;
    const left = new Map(b.map((change) => [name(change), change]));
    const unknown: RowChange[] = [];
    for (const change of a) {
      const inB = this.forB(name(change));
      const other = left.get(inB);
      if (!other) unknown.push(change);
      else {
        left.delete(inB);
        this.row(change, other);
      }
    }
    // Rows whose ids no answer has mentioned: in the order they were made.
    const order = (x: RowChange, y: RowChange) =>
      x.table.localeCompare(y.table) || (name(x).length - name(y).length || name(x).localeCompare(name(y)));
    const others = [...left.values()].sort(order);
    for (const change of unknown.sort(order)) {
      const i = others.findIndex((other) => other.table === change.table);
      if (i >= 0) this.row(change, others.splice(i, 1)[0]!);
      else if (!hasOnlyRunOn(change)) this.differ(`row ${name(change)}`, whatChanged(change), undefined);
    }
    for (const change of others) if (!hasOnlyRunOn(change)) this.differ(`row ${name(change)}`, undefined, whatChanged(change));
  }

  private row(a: RowChange, b: RowChange): void {
    // By themselves, because of the clocks: the times in a new row are often
    // those of the database, on both sides.
    this.compare(a.row, b.row, a.before ? `changed ${a.table}` : a.table);
  }

  private redis(a: Effects['redis'], b: Effects['redis']): void {
    const left = new Map(b);
    for (const [key, now] of a) {
      const inB = this.forB(key);
      const other = left.get(inB);
      left.delete(inB);
      if (other === undefined) this.differ(`redis ${key}`, now, undefined);
      else {
        const value = Array.isArray(now?.value) ? now.value.toSorted((x, y) => (this.forB(x) < this.forB(y) ? -1 : 1)) : now?.value;
        this.compare(value, other?.value, `redis ${key}`);
        if ((now?.msLeft == null) !== (other?.msLeft == null) || Math.abs((now?.msLeft ?? 0) - (other?.msLeft ?? 0)) > SLOW_MS) {
          this.differ(`redis ${key}, time left`, now?.msLeft, other?.msLeft);
        }
      }
    }
    for (const [key, now] of left) this.differ(`redis ${key}`, undefined, now);
  }
}

const madeAt = (id: string) => Number(BigInt(id) >> TIMESTAMP_SHIFT) + SNOWFLAKE_EPOCH_MS;

function isForLivekit(pass: string): boolean {
  const end = pass.lastIndexOf('.');
  return pass.slice(end + 1) === createHmac('sha256', settings.LIVEKIT_API_SECRET!).update(pass.slice(0, end)).digest('base64url');
}

/** `v1.<who is rung>.<channel>.<who calls>.<since when, ms>.<until, s>.<signature>` */
function isSameCall(a: string, b: string): boolean {
  const slack = [0, 0, 0, 0, SLOW_MS, SLOW_MS / 1000, Infinity];
  const those = b.split('.');
  return a.split('.').every((part, i) => part === those[i] || slack[i] === Infinity || Math.abs(Number(part) - Number(those[i])) < slack[i]!);
}

function isObject(value: Json | undefined): value is Record<string, Json> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Nothing but time that was counted, and so little of it that for the other one
 *  it may not have been a whole second. */
function hasOnlyRunOn({ before, row, changed }: RowChange): boolean {
  const counted = changed.filter((column) => column !== 'updated_at');
  return !!before && !!row && counted.length > 0 && counted.every((column) => column in RUNNING && Math.abs(Number(row[column]) - Number(before[column])) <= RUNNING[column]!);
}

const whatChanged = ({ row, changed }: RowChange) => row && Object.fromEntries(changed.map((column) => [column, row[column]]));

/** What is under a seal, unless its key is lost. */
function opened(text: string): string {
  try {
    return decryptField(text);
  } catch {
    return text;
  }
}

function isCoarse(time: string): boolean {
  return (/\.(\d+)/.exec(time)?.[1] ?? '').length <= 3;
}
