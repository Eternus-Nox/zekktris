/** The two servers as a story sees them: one, that is asked once. */
import type { Comparison } from './compare';
import type { Json } from './json';
import type { PostOffice } from './post-office';
import { shake } from './shake';
import type { Answer, Request, Side, Upload } from './side';
import type { Person, Town, World } from './world';

export interface Story {
  name: string;
  /** What else there is, for this one alone. */
  more?(world: World, town: Town): void;
  tell(twin: Twin): Promise<void>;
}

/** A story ends here when the first difference is all that was asked for. */
export class Enough extends Error {}

export interface Options {
  headers?: Record<string, string>;
  /** Try the request with something wrong in it before it is made. */
  shaken?: boolean;
  /** Limits that begin anew each time while it is. */
  fresh?: string[];
  /** Sent in place of a body. */
  upload?: Upload;
  /** The same, for one that is there already: see form.ts. */
  raw?: Buffer;
}

export class Twin {
  requests = 0;
  readonly found: string[] = [];
  /** How often a kind of request got which answer. A story that is only refused shows little. */
  readonly tally = new Map<string, number>();
  readonly world: World;
  readonly town: Town;
  private readonly first: boolean;
  private readonly sides: { a: Side; b: Side };
  private readonly comparison: Comparison;

  constructor(sides: { a: Side; b: Side }, comparison: Comparison, world: World, town: Town, first = false) {
    this.sides = sides;
    this.comparison = comparison;
    this.world = world;
    this.town = town;
    this.first = first;
  }

  get = (who: Person | null, path: string, options?: Options) => this.call(who, 'GET', path, undefined, options);
  post = (who: Person | null, path: string, body?: Json, options?: Options) => this.call(who, 'POST', path, body, options);
  put = (who: Person | null, path: string, body?: Json, options?: Options) => this.call(who, 'PUT', path, body, options);
  patch = (who: Person | null, path: string, body?: Json, options?: Options) => this.call(who, 'PATCH', path, body, options);
  delete = (who: Person | null, path: string, body?: Json, options?: Options) => this.call(who, 'DELETE', path, body, options);

  /** As if the time of these limits were over. */
  again = (...limits: string[]): void => {
    for (const side of Object.values(this.sides)) side.forget(new RegExp(`^zekktris:ratelimit:(${limits.join('|')}):`));
  };

  /** What LiveKit says from now on. */
  livekitSays = (what: PostOffice['livekitSays']): void => {
    for (const { office } of Object.values(this.sides)) office.livekitSays = what;
  };

  /** Asks both, compares all that comes of it, and returns what A said. */
  async call(who: Person | null, method: string, path: string, body?: Json, options: Options = {}): Promise<Answer> {
    const request: Request = {
      method,
      path: path.startsWith('/cdn/') ? path : `/api/v1${path}`,
      headers: {
        // Each world its own address, so that limits start anew.
        'x-forwarded-for': `10.9.${this.world.number >> 8}.${this.world.number & 255}`,
        ...(who ? { authorization: who.token } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...options.headers,
      },
      body: options.upload ?? options.raw ?? (body === undefined ? null : Buffer.from(JSON.stringify(body))),
    };
    const name = `${who?.name ?? 'nobody'}: ${method} ${path}`;
    if (options.shaken) {
      for (const wrong of shake(request)) {
        if (options.fresh) this.again(...options.fresh);
        await this.send(wrong.request, `${name} (${wrong.what})`);
      }
      if (options.fresh) this.again(...options.fresh);
    }
    return this.send(request, name);
  }

  private async send(request: Request, name: string): Promise<Answer> {
    this.requests++;
    const forB: Request = {
      method: request.method,
      path: this.comparison.forB(request.path),
      headers: Object.fromEntries(
        Object.entries(request.headers).map(([key, value]) => [
          key,
          Array.isArray(value) ? value.map((one) => this.comparison.forB(one)) : this.comparison.forB(value),
        ]),
      ),
      // Byte for byte: some bodies are no text on purpose.
      body: Buffer.isBuffer(request.body)
        ? Buffer.from(this.comparison.forB(request.body.toString('latin1')), 'latin1')
        : request.body,
    };
    const { a: sideA, b: sideB } = this.sides;
    const now = Date.now();
    const [a, b] = await Promise.all([sideA.send(request), sideB.send(forB)]);
    const why = (a.json as { error?: { message: string } } | undefined)?.error?.message ?? '';
    const kind = `${request.method} ${request.path.replace(/\?.*/, '').replace(/\d{15,20}/g, ':id')} ${a.status} ${why.slice(0, 100)}${b.headers['x-answered-here'] ? ' (Rust)' : ''}`;
    this.count(kind);
    const differences = this.comparison.answers(a, b, { a: now, b: now });
    const wrote = request.method !== 'GET' && a.status < 300;
    await Promise.all([sideA.settle(wrote), sideB.settle(wrote)]);
    const [effectsA, effectsB] = await Promise.all([sideA.takeEffects(), sideB.takeEffects()]);
    for (const { to } of effectsA.letters) this.count(`a letter to ${to}`);
    differences.push(...this.comparison.effects(effectsA, effectsB, a.status >= 400));
    for (const difference of differences) this.found.push(`${name}, request ${this.requests}\n    ${difference}`);
    if (this.first && differences.length) throw new Enough();
    return a;
  }

  private count(kind: string): void {
    this.tally.set(kind, (this.tally.get(kind) ?? 0) + 1);
  }
}
