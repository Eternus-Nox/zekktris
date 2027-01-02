/** The two servers as a story sees them: one, that is asked once. */
import { createHash } from 'node:crypto';
import { chmod } from 'node:fs/promises';
import { join } from 'node:path';
import type { Comparison } from './compare';
import type { Json } from './json';
import type { Page, PostOffice } from './post-office';
import { shake } from './shake';
import type { Answer, ByHand, Request, Side, Upload } from './side';
import type { Person, Stored, Town, World } from './world';

export interface Story {
  name: string;
  /** Of the servers, where the usual ones won't do. With an SMTP_FROM they can
   *  send mails. */
  settings?: Record<string, string>;
  /** Why it can't be told mixed: what Rust and the Node behind it remember, each
   *  for itself. */
  alone?: string;
  /** What else there is, for this one alone. */
  more?(world: World, town: Town): void;
  tell(twin: Twin): Promise<void>;
}

/** A story ends here when the first difference is all that was asked for. */
export class Enough extends Error {}

export interface Options {
  headers?: Record<string, string | string[]>;
  /** Try the request with something wrong in it before it is made. */
  shaken?: boolean;
  /** Limits that begin anew each time while it is. */
  fresh?: string[];
  /** Puts something new into each of them, or of those at one instant, in place of
   *  what is good only once. */
  anew?: (body: string) => string;
  /** Sent in place of a body. */
  upload?: Upload;
  /** The same, for one that is there already: see form.ts. */
  raw?: Buffer;
  /** B's body, where A's can't be translated: something worked out from a
   *  secret of its own. Or each of them gets what the other has made. */
  bodyForB?: Json;
  /** B may send its answer before it knows how long it gets. */
  inPieces?: boolean;
}

/** A word where a number belongs, half a letter: Node looks into some of these, and
 *  refuses them all the same. Rust alone says that there is no such address. */
function leadsNowhere(path: string, a: Answer, b: Answer): boolean {
  const error = (b.json as { error?: { code: string; message: string } } | undefined)?.error;
  if (b.status !== 404 || error?.message !== 'Not found' || error.code !== 'NOT_FOUND') return false;
  try {
    decodeURIComponent(path);
    return a.status >= 400;
  } catch {
    return true;
  }
}

export class Twin {
  requests = 0;
  readonly found: string[] = [];
  /** How often a kind of request got which answer. A story that is only refused shows little. */
  readonly tally = new Map<string, number>();
  readonly world: World;
  readonly town: Town;
  private readonly first: boolean;
  private readonly mixed: string | undefined;
  /** No Node behind B. */
  readonly alone: boolean;
  private readonly sides: { a: Side; b: Side };
  private readonly comparison: Comparison;

  constructor(
    sides: { a: Side; b: Side },
    comparison: Comparison,
    world: World,
    town: Town,
    { first = false, mixed, alone = false }: { first?: boolean; mixed?: string; alone?: boolean } = {},
  ) {
    this.sides = sides;
    this.comparison = comparison;
    this.world = world;
    this.town = town;
    this.first = first;
    this.mixed = mixed;
    this.alone = alone;
  }

  get = (who: Person | null, path: string, options?: Options) => this.call(who, 'GET', path, undefined, options);
  post = (who: Person | null, path: string, body?: Json, options?: Options) => this.call(who, 'POST', path, body, options);
  put = (who: Person | null, path: string, body?: Json, options?: Options) => this.call(who, 'PUT', path, body, options);
  patch = (who: Person | null, path: string, body?: Json, options?: Options) => this.call(who, 'PATCH', path, body, options);
  delete = (who: Person | null, path: string, body?: Json, options?: Options) => this.call(who, 'DELETE', path, body, options);

  /** As if the time of these limits were over. */
  again = (...limits: string[]): void => this.forget(new RegExp(`^zekktris:ratelimit:(${limits.join('|')}):`));

  /** What Redis keeps under such names is gone. */
  forget = (names: RegExp): void => {
    for (const side of Object.values(this.sides)) side.forget(names);
  };

  /** What somebody else does there, the gateway for example. Both have to give
   *  the same answer. */
  inRedis = (...command: string[]): void => {
    const [a, b] = [this.sides.a, this.sides.b].map((side) => JSON.stringify(side.inRedis(command)));
    if (a !== b) this.found.push(`${command.join(' ')}, after request ${this.requests}\n    A ${a}, B ${b}`);
  };

  /** From now on Redis has only an error for commands with such a name in them. */
  redisRefuses = (names: RegExp | null): void => {
    for (const side of Object.values(this.sides)) side.redisRefuses(names);
  };

  /** From now on it takes its time for them: requests at one instant are then
   *  all at the same point. */
  redisIsSlow = (names: RegExp | null): void => {
    for (const side of Object.values(this.sides)) side.redisIsSlow(names);
  };

  /** From now on the database refuses such a change: `INSERT ON sessions`. For
   *  ever, or for a reason that passes: 53100, its disk is full. At once, or
   *  only when it is to be saved. */
  databaseRefuses = async (what: string | null, why = 'P0001', whenSaved = false): Promise<void> => {
    await this.change('DROP FUNCTION IF EXISTS refuse CASCADE');
    if (what) {
      await this.change(`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no, for a try' USING ERRCODE = '${why}'; END $$;
        CREATE ${whenSaved ? `CONSTRAINT TRIGGER refuse AFTER ${what} DEFERRABLE INITIALLY DEFERRED` : `TRIGGER refuse BEFORE ${what}`} FOR EACH ROW EXECUTE FUNCTION refuse()`);
    }
  };

  /** While `ask` runs, this happens right before every such change. */
  meanwhile = async (before: string, sql: string, ask: () => Promise<unknown>): Promise<void> => {
    await this.change(`CREATE FUNCTION meanwhile() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${sql}; END $$;
      CREATE TRIGGER meanwhile BEFORE ${before} FOR EACH ROW EXECUTE FUNCTION meanwhile()`);
    await ask();
    await this.change('DROP FUNCTION meanwhile CASCADE');
  };

  /** Changes what both have stored, as if time had gone by. */
  change = async (sql: string): Promise<void> => {
    const { a, b } = this.sides;
    await Promise.all([a.unseen((tx) => tx.unsafe(sql)), b.unseen((tx) => tx.unsafe(this.forB(sql)))]);
  };

  /** From now on somebody else has this: `LOCK TABLE …`, or an advisory lock. Whoever
   *  wants it waits, until what comes back is called. */
  holds = async (sql: string): Promise<() => Promise<void>> => {
    const ends = await Promise.all(Object.values(this.sides).map((side) => side.holds(sql)));
    return async () => void (await Promise.all(ends.map((end) => end())));
  };

  /** Until both wait for it. */
  waits = async (): Promise<void> => void (await Promise.all(Object.values(this.sides).map((side) => side.waits())));

  /** Lies in the folder for uploads from now on. */
  stores = async (...files: Stored[]): Promise<void> => {
    for (const side of Object.values(this.sides)) await side.store(this.world.now, files);
  };

  /** Meanwhile nothing can be taken out of this folder, which is one of those for
   *  uploads. Or, with no rights at all, it can't even be read. */
  whileLocked = async (path: string, tell: () => Promise<unknown>, rights = 0o555): Promise<void> => {
    const become = (mode: number) => Promise.all(Object.values(this.sides).map((side) => chmod(join(side.uploads, path), mode)));
    await become(rights);
    await tell().finally(() => become(0o755));
  };

  /** From now on there is no folder for uploads, or a file where it was. */
  loseUploads = async ({ isFile = false } = {}): Promise<void> => {
    for (const side of Object.values(this.sides)) await side.loseUploads(isFile);
  };

  /** What the machine has put there for the server to read, so long ago, below
   *  `control/` or `backups/`. Null: it is gone. Or it only leads to another
   *  place. */
  hostHas = async (name: string, is: string | null, { ago = 0, ...more }: { ago?: number; mode?: number; leadsTo?: string } = {}): Promise<void> => {
    const at = new Date(Date.now() - ago);
    for (const side of Object.values(this.sides)) await side.hostHas(name, is, { at, ...more });
  };

  /** What B has in place of something that A said. */
  forB = (text: string): string => this.comparison.forB(text);

  /** What LiveKit says from now on. */
  livekitSays = (what: PostOffice['livekitSays']): void => {
    for (const { office } of Object.values(this.sides)) office.livekitSays = what;
  };

  /** What it says from now on when it is asked that, in this story:
   *  `ListRooms`, or `ListParticipants g1-c2`. */
  livekitAnswers = (what: string, page: Page): void => {
    for (const { office } of Object.values(this.sides)) office.livekitPages.set(what, page);
  };

  /** What there is at an address from now on. */
  page = (address: string, page: Page): void => {
    for (const { office } of Object.values(this.sides)) office.pages.set(address.replace(/^https?:\/\//, ''), page);
  };

  /** The secret in the link of the last mail to an address. */
  mailed = (to: string): string => {
    const mail = this.sides.a.office.letters.findLast((letter) => letter.to === 'mail' && letter.path === to);
    if (!mail?.token) throw new Error(`no mail with a link for ${to}`);
    return mail.token as string;
  };

  /** What the last ring brought along to decline with. */
  rang = (): string => {
    const all = this.sides.a.office.letters.map((letter) => /v1(\.\d+){5}\.[\w-]{43}/.exec(JSON.stringify(letter.body))?.[0]);
    const token = all.findLast((one) => one !== undefined);
    if (!token) throw new Error('nobody was rung');
    return token;
  };

  /** Asks both, compares all that comes of it, and returns what A said. */
  async call(who: Person | null, method: string, path: string, body?: Json, options: Options = {}): Promise<Answer> {
    const request = this.request(who, method, path, body, options);
    const name = `${who?.name ?? 'nobody'}: ${method} ${path}`;
    if (options.shaken) {
      for (const wrong of shake(request)) {
        if (options.fresh) this.again(...options.fresh);
        await this.send([this.renewed(wrong.request, options)], `${name} (${wrong.what})`);
      }
      if (options.fresh) this.again(...options.fresh);
    }
    const [answer] = await this.send([request], name, options.bodyForB, options.inPieces);
    return answer!;
  }

  /** Has both do what the server does by itself when it is time (src/jobs.ts),
   *  and compares all that comes of it. What is due a story puts into the past,
   *  with `change`. Whether it fails has to be said: one that both of them fail
   *  with would look all right. */
  job = async (name: string, { fails = false } = {}): Promise<void> => {
    const { a, b } = this.sides;
    this.requests++;
    const behind = this.goesBehind();
    const [as, bs] = await Promise.all([a.job(name), b.job(name, behind)]);
    this.count(`job ${name} ${as ? 'done' : 'failed'}`);
    await this.compare(`job ${name}, step ${this.requests}${behind ? ' (Node)' : ''}`, as !== fails && bs !== fails ? [] : [`worked: A ${as}, B ${bs}`], { wrote: true, refused: !as });
  };

  /** Has both do what whoever runs the server can ask of it in its container
   *  (scripts/), and compares what they say and all that comes of it. Each line
   *  stands in `said` or `complained`. */
  command = async (words: string[], more: ByHand = {}): Promise<Answer> => {
    const { a, b } = this.sides;
    this.requests++;
    const behind = this.goesBehind();
    const now = Date.now();
    const [as, bs] = await Promise.all([a.command(words, more), b.command(words.map(this.forB), more, behind)]);
    this.count(`zekktris ${words[0]} ${as.status} ${as.body.toString().trim().split('\n')[0]!.slice(0, 100)}`);
    await this.compare(`zekktris ${words.join(' ')}, step ${this.requests}${behind ? ' (Node)' : ''}`, this.comparison.answers(as, bs, { a: now, b: now }), { wrote: true, refused: as.status !== 0 });
    return as;
  };

  /** The same `times` over, all at one instant. Which of them is the first to
   *  get something, nobody can tell: the answers are in the order of their
   *  status, and whoever is told more comes first. */
  atOnce = (times: number, who: Person | null, method: string, path: string, body?: Json, options: Options = {}): Promise<Answer[]> => {
    const request = this.request(who, method, path, body, options);
    const all = Array.from({ length: times }, () => this.renewed(request, options));
    return this.send(all, `${who?.name ?? 'nobody'}: ${times} x ${method} ${path}`);
  };

  private renewed(request: Request, { anew }: Options): Request {
    return anew && Buffer.isBuffer(request.body) ? { ...request, body: Buffer.from(anew(request.body.toString('latin1')), 'latin1') } : request;
  }

  private request(who: Person | null, method: string, path: string, body: Json | undefined, options: Options): Request {
    return {
      method,
      path: /^\/(cdn|api|health|metrics)\b/.test(path) ? path : `/api/v1${path}`,
      headers: {
        // Each world its own address, so that limits start anew.
        'x-forwarded-for': `10.9.${this.world.number >> 8}.${this.world.number & 255}`,
        ...(who ? { authorization: who.token } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...options.headers,
      },
      body: options.upload ?? options.raw ?? (body === undefined ? null : Buffer.from(JSON.stringify(body))),
    };
  }

  /** What A gets, as B has to get it. */
  private translated(request: Request, body?: Json): Request {
    return {
      method: request.method,
      path: this.forB(request.path),
      headers: Object.fromEntries(
        Object.entries(request.headers).map(([key, value]) => [key, Array.isArray(value) ? value.map(this.forB) : this.forB(value)]),
      ),
      // Byte for byte: some bodies are no text on purpose.
      body: body !== undefined
        ? Buffer.from(JSON.stringify(body))
        : Buffer.isBuffer(request.body) ? Buffer.from(this.forB(request.body.toString('latin1')), 'latin1') : request.body,
    };
  }

  private async send(requests: Request[], name: string, bodyForB?: Json, inPieces = false): Promise<Answer[]> {
    const { a: sideA, b: sideB } = this.sides;
    const now = Date.now();
    const asked = requests.map((request) => {
      this.requests++;
      return { request, forB: this.translated(request, bodyForB), behind: this.goesBehind() };
    });
    const inOrder = async (answers: Array<Promise<Answer>>) => (await Promise.all(answers)).sort((x, y) => x.status - y.status || y.body.length - x.body.length);
    const [as, bs] = await Promise.all([
      inOrder(asked.map(({ request }) => sideA.send(request))),
      inOrder(asked.map(({ forB, behind }) => sideB.send(forB, behind))),
    ]);
    const { method, path } = requests[0]!;
    const differences = as.flatMap((a, i) => {
      const b = bs[i]!;
      const why = (a.json as { error?: { message: string } } | undefined)?.error?.message ?? '';
      this.count(`${method} ${path.replace(/\?.*/, '').replace(/\d{15,20}/g, ':id')} ${a.status} ${why.slice(0, 100)}${b.headers['x-answered-here'] ? ' (Rust)' : ''}`);
      a.other = b;
      return this.alone && leadsNowhere(path, a, b) ? [] : this.comparison.answers(a, b, { a: now, b: now }, inPieces);
    });
    const whose = asked.some(({ behind }) => behind) ? ` (${asked.map(({ behind }) => (behind ? 'Node' : 'Rust')).join(', ')})` : '';
    await this.compare(`${name}, request ${this.requests}${whose}`, differences, {
      wrote: method !== 'GET' && as[0]!.status < 300,
      refused: as.every(({ status }) => status >= 400),
    });
    return as;
  }

  /** What came of it beside the answers, and then all that was different. */
  private async compare(name: string, differences: string[], { wrote, refused }: { wrote: boolean; refused: boolean }): Promise<void> {
    const { a, b } = this.sides;
    await Promise.all([a.settle(wrote), b.settle(wrote)]);
    const [effectsA, effectsB] = await Promise.all([a.takeEffects(), b.takeEffects()]);
    for (const { to, path } of effectsA.letters) this.count(`a letter to ${to}${to === 'livekit' ? `: ${String(path).split('/').at(-1)}` : ''}`);
    differences.push(...this.comparison.effects(effectsA, effectsB, refused));
    for (const difference of differences) this.found.push(`${name}\n    ${difference}`);
    if (this.first && differences.length) throw new Enough();
  }

  /** By chance, but with the same seed the same ones every time. */
  private goesBehind(): boolean {
    if (this.mixed === undefined) return false;
    return createHash('sha256').update(`${this.mixed} ${this.world.number} ${this.requests}`).digest()[0]! % 2 === 1;
  }

  private count(kind: string): void {
    this.tally.set(kind, (this.tally.get(kind) ?? 0) + 1);
  }
}
