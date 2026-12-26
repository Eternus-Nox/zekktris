/**
 * Whether two servers did the same. Not everything can be equal: each makes up
 * ids, tokens and times of its own. Such a value must be of the same kind on
 * both sides, and from then on the one of A always stands where B has its own.
 */
import { SNOWFLAKE_EPOCH_MS, TIMESTAMP_SHIFT } from '@zekktris/shared/snowflake';
import { decryptField, isEncrypted } from '../src/lib/fieldCrypto';
import { parse, type Json } from './json';
import type { Answer, Effects, RowChange } from './side';

/** Values nobody can foresee, by the name they stand under. */
const RANDOM: Record<string, RegExp> = {
  'the key of a file': /^[\w-]{22}$/,
  accessToken: /^eyJ/,
  refreshToken: /^eyJ/,
  requestId: /^[\w-]{8,}$/,
  /** Of an invite. */
  code: /^[a-hjkmnp-zA-HJKMNP-Z2-9]{8}$/,
  /** Of a bot, of a webhook. */
  token: /^(zkbot_[\w-]{43}|[\w-]{32})$/,
  bot_token_hash: /^[0-9a-f]{64}$/,
};
/** Numbers that depend on when a request came in, and by how much. */
const RUNNING: Record<string, number> = { iat: 3, nbf: 3, exp: 3, uptimeSeconds: 60, retryAfterMs: 3000, retryAfterSeconds: 3, 'retry-after': 3, timestamp: 3 };
/** Lists whose order means nothing, and which the servers don't put in any. */
const SETS = /\.viewableChannelIds$|^events\[\d+\]\.a\.(guildIds|userIds)$/;
/** Headers that say something about the connection, or the moment. */
const NOT_COMPARED = new Set(['date', 'connection', 'keep-alive', 'content-length', 'transfer-encoding', 'x-request-id', 'x-answered-here']);
/** Whether there is one has to be the same. */
const FRAMING = ['content-length', 'transfer-encoding', 'x-request-id'];

const ID = /^\d{15,20}$/;
const FILE = /^\/cdn\/(\d+)\/([\w-]{22})\/([^/]+)$/;
const TIME = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d(:?\d\d)?)$/;
const SLOW_MS = 3000;

export class Comparison {
  private readonly toB = new Map<string, string>();
  private readonly toA = new Map<string, string>();
  private differences: string[] = [];
  private sentAt = { a: 0, b: 0 };
  /** For each place with a time: how often it had no more than milliseconds in
   *  one of them alone, and how often it had more in both. */
  private readonly coarse = new Map<string, { a: number; b: number; neither: number }>();
  /** The rows of one statement have one time between them, which counts once. */
  private readonly timed = new Set<string>();

  /** Ids and times from here on were made by the servers. */
  private readonly since: number;

  constructor(since: number) {
    this.since = since;
  }

  /** A text for A as B has to get it. */
  forB(text: string): string {
    let translated = text.replace(/\d{15,20}/g, (id) => this.toB.get(id) ?? id);
    for (const [a, b] of this.toB) if (!ID.test(a) && translated.includes(a)) translated = translated.replaceAll(a, b);
    return translated;
  }

  answers(a: Answer, b: Answer, sentAt: { a: number; b: number }): string[] {
    this.sentAt = sentAt;
    this.differences = [];
    this.leaf(a.status, b.status, 'status');
    const names = new Set([...Object.keys(a.headers), ...Object.keys(b.headers)]);
    for (const name of names) if (!NOT_COMPARED.has(name)) this.compare(a.headers[name], b.headers[name], `header ${name}`);
    for (const name of FRAMING) this.leaf(name in a.headers, name in b.headers, `has a header ${name}`);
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
    const slack = RUNNING[key];
    if (slack !== undefined && a !== undefined && b !== undefined && Math.abs(Number(a) - Number(b)) <= slack) return;
    this.differ(path, a, b);
  }

  private sameText(a: string, b: string, key: string, path: string): boolean {
    if (ID.test(a) && ID.test(b)) return this.isNew(a) && this.isNew(b) ? this.bind(a, b) : a === b;
    if (TIME.test(a) && TIME.test(b)) return this.sameTime(a, b, path);
    if (a === b) return true;
    if (this.toB.get(a) === b || this.forB(a) === b) return true;
    if (isEncrypted(a) && isEncrypted(b)) return this.sameText(decryptField(a), decryptField(b), key, path);
    const [fileA, fileB] = [FILE.exec(a), FILE.exec(b)];
    if (fileA && fileB) {
      const parts = ['id', 'the key of a file', 'name'];
      return parts.every((part, i) => this.sameText(fileA[i + 1]!, fileB[i + 1]!, part, path));
    }
    const kind = RANDOM[key];
    if (!kind?.test(a) || !kind.test(b) || a.length !== b.length) return false;
    if (a.startsWith('eyJ') && !this.sameClaims(a, b, path)) return false;
    return this.bind(a, b);
  }

  private sameClaims(a: string, b: string, path: string): boolean {
    const before = this.differences.length;
    const part = (token: string, i: number) => parse(Buffer.from(token.split('.')[i]!, 'base64url').toString());
    for (const i of [0, 1]) this.compare(part(a, i), part(b, i), `${path} (${i ? 'claims' : 'head'})`);
    return this.differences.length === before;
  }

  private sameTime(a: string, b: string, path: string): boolean {
    const [ta, tb] = [Date.parse(a), Date.parse(b)];
    if (ta < this.since && tb < this.since) return a === b;
    const place = path.replace(/\[\d+\]/g, '');
    const times = this.coarse.get(place) ?? { a: 0, b: 0, neither: 0 };
    this.coarse.set(place, times);
    const both = `${place} ${a} ${b}`;
    if (this.timed.has(both)) {
      // Counted already.
    } else if (!isCoarse(a) && !isCoarse(b)) times.neither++;
    else if (!isCoarse(b)) times.a++;
    else if (!isCoarse(a)) times.b++;
    this.timed.add(both);
    return Math.abs(ta - this.sentAt.a - (tb - this.sentAt.b)) < SLOW_MS;
  }

  /** Made since the run began. (From later than now is none of theirs: a
   *  number that stands for something else.) */
  private isNew(id: string): boolean {
    const at = Number(BigInt(id) >> TIMESTAMP_SHIFT) + SNOWFLAKE_EPOCH_MS;
    return at >= this.since && at < Date.now() + SLOW_MS;
  }

  private bind(a: string, b: string): boolean {
    if (this.toB.has(a) || this.toA.has(b)) return this.toB.get(a) === b;
    this.toB.set(a, b);
    this.toA.set(b, a);
    return true;
  }

  private rows(a: RowChange[], b: RowChange[]): void {
    const name = ({ table, key }: RowChange) => `${table} ${key.join(' ')}`;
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
      if (i < 0) this.differ(`row ${name(change)}`, whatChanged(change), undefined);
      else this.row(change, others.splice(i, 1)[0]!);
    }
    for (const change of others) this.differ(`row ${name(change)}`, undefined, whatChanged(change));
  }

  private row(a: RowChange, b: RowChange): void {
    // By themselves, because of the clocks: the times in a new row are often
    // those of the database, on both sides.
    this.compare(a.row, b.row, a.made ? a.table : `changed ${a.table}`);
  }

  private redis(a: Effects['redis'], b: Effects['redis']): void {
    const left = new Map(b);
    for (const [key, now] of a) {
      const inB = this.forB(key);
      const other = left.get(inB);
      left.delete(inB);
      if (other === undefined) this.differ(`redis ${key}`, now, undefined);
      else {
        this.compare(now?.value, other?.value, `redis ${key}`);
        if ((now?.msLeft == null) !== (other?.msLeft == null) || Math.abs((now?.msLeft ?? 0) - (other?.msLeft ?? 0)) > SLOW_MS) {
          this.differ(`redis ${key}, time left`, now?.msLeft, other?.msLeft);
        }
      }
    }
    for (const [key, now] of left) this.differ(`redis ${key}`, undefined, now);
  }
}

function isObject(value: Json | undefined): value is Record<string, Json> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const whatChanged = ({ row, changed }: RowChange) => row && Object.fromEntries(changed.map((column) => [column, row[column]]));

function isCoarse(time: string): boolean {
  return (/\.(\d+)/.exec(time)?.[1] ?? '').length <= 3;
}
