/**
 * What every test client can do, whatever carries it: speak the protocol, keep
 * all that came back in order, and wait for more.
 */
import { toJson } from './bus';
import { GaveUp, PATIENCE_MS } from './wait';

export interface Frame {
  /** The message as it came over the wire. */
  text: string;
  /** Date.now() on arrival. */
  at: number;
  op: number;
  t?: string;
  s?: number;
  d?: any;
}

/** The frames that always read the same. */
export const HELLO = '{"op":7,"d":{"heartbeat_interval":30000}}';
export const ACK = '{"op":8}';
export const INVALID_SESSION = '{"op":6,"d":{"resumable":false}}';

const MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko)';

/** How each app introduces itself: in the upgrade request and in IDENTIFY. */
export const DEVICES = {
  web: {
    userAgent: `${MAC} Chrome/130.0.0.0 Safari/537.36`,
    properties: { os: 'mac', browser: 'chrome', device: 'web' },
  },
  desktop: {
    userAgent: `${MAC} zekktris/1.0.0 Chrome/130.0.0.0 Electron/44.0.0 Safari/537.36`,
    properties: { os: 'mac', browser: 'chrome', device: 'web' },
  },
  ios: {
    userAgent: 'Zekktris/14 CFNetwork/3860.700.1 Darwin/25.6.0',
    properties: { os: 'iOS', browser: 'Zekktris-iOS', device: 'ios' },
  },
  android: {
    userAgent: 'ktor-client',
    properties: { os: 'Android', browser: 'Zekktris-Android', device: 'android' },
  },
};

/** Fields the payload must have (ids may be bigints), or a question to ask it. */
export type Match = Record<string, unknown> | ((d: any) => boolean);

export abstract class BaseClient {
  /** Everything that came in, HELLO first. */
  readonly frames: Frame[] = [];
  /** The close code and reason the gateway sent; 1005 if it sent no code. */
  closed: { code: number; reason: string } | null = null;
  /** The connection is over, with a close frame or without. */
  ended = false;
  /** Who it is, once READY said so. */
  user: bigint | null = null;
  token = '';
  sessionId = '';
  /** The last sequence number it saw. */
  seq = 0;
  /** What the system said went wrong with the connection, for messages. */
  protected trouble = '';
  /** What the gateway must never do, whatever the scenario, and did. The world
   *  fails a scenario that leaves something here. */
  readonly violations: string[] = [];

  private live = false;
  private replaying = false;
  private readonly watchers = new Set<() => void>();

  constructor(readonly device: keyof typeof DEVICES) {}

  /** Sends an object as JSON, or a text as it is. */
  abstract send(message: unknown): void;
  /** Cuts the line without a close frame. */
  abstract drop(): void;

  /** `active: null` leaves the activity out, like an app from before devices
   *  reported it. */
  identify(token: string, active: InUse = true): void {
    this.token = token;
    this.replaying = false;
    const { properties } = DEVICES[this.device];
    this.send({ op: 2, d: { token, properties, ...presence(active) } });
  }

  resume(token: string, sessionId: string, seq: number, active: InUse = true): void {
    this.token = token;
    this.seq = seq;
    this.replaying = true;
    this.send({ op: 4, d: { token, session_id: sessionId, seq, ...presence(active) } });
  }

  heartbeat(): void {
    this.send({ op: 1, d: { seq: this.seq || null } });
  }

  /** The events so far: all, or those with this name and payload. */
  events(name?: string, match?: Match): Frame[] {
    return this.frames.filter(
      (f) => f.op === 0 && (!name || f.t === name) && (!match || matches(f.d, match)),
    );
  }

  /** The first such event, waiting for it if it isn't there yet. */
  event(name: string, match?: Match, ms?: number): Promise<Frame> {
    const what = typeof match === 'object' ? `${name} ${toJson(match)}` : name;
    return this.until(what, () => this.events(name, match)[0], ms);
  }

  /** Waits until `probe` finds something. It is asked again whenever a frame
   *  arrives; once the connection has ended nothing more can come. */
  until<T>(what: string, probe: () => T, ms = PATIENCE_MS): Promise<NonNullable<T>> {
    const failure = new GaveUp(what);
    return new Promise((resolve, reject) => {
      const stop = () => {
        clearTimeout(timer);
        this.watchers.delete(ask);
      };
      const giveUp = (when: string) => {
        stop();
        reject(failure.because(`${when}\n${this.summary()}`));
      };
      const ask = () => {
        const found = probe();
        if (found) {
          stop();
          resolve(found);
        } else if (this.ended) giveUp('when the connection ended');
      };
      const timer = setTimeout(() => giveUp(`after ${ms} ms`), ms);
      this.watchers.add(ask);
      ask();
    });
  }

  /** Waits for the end and tells how the gateway closed: null if it only cut
   *  the line. */
  async end(ms?: number): Promise<{ code: number; reason: string } | null> {
    await this.until('the end of the connection', () => this.ended, ms);
    return this.closed;
  }

  protected receive(text: string): void {
    let content: Omit<Frame, 'text' | 'at'>;
    try {
      content = JSON.parse(text);
    } catch {
      this.violations.push(`not JSON: ${text.slice(0, 200)}`);
      return;
    }
    const frame = { text, at: Date.now(), ...content };
    this.checkSequence(frame);
    if (frame.t === 'READY') this.user = BigInt(frame.d.user.id);
    if (frame.t === 'READY' || frame.t === 'RESUMED') {
      this.sessionId = frame.d.session_id;
      this.live = true;
    }
    this.frames.push(frame);
    this.changed();
  }

  protected finish(): void {
    this.ended = true;
    this.changed();
  }

  protected changed(): void {
    for (const ask of [...this.watchers]) ask();
  }

  /** Only events are numbered. The first is READY, or RESUMED after the replay,
   *  and from there each number is one more than the last. A replay may skip
   *  numbers: status dots needn't be kept for it. */
  private checkSequence({ op, t, s, text }: Frame): void {
    const wrong = (why: string) => void this.violations.push(`${why}: ${text.slice(0, 200)}`);
    if (op !== 0) return s === undefined ? undefined : wrong('a number on what is no event');
    if (typeof s !== 'number') return wrong('an event without a number');
    const expected = this.live ? s === this.seq + 1 : t === 'READY' ? s === 1 : s > this.seq;
    if (!expected) wrong(`out of sequence after ${this.seq}`);
    if (!this.live && !this.replaying && t !== 'READY') wrong('an event before READY');
    this.seq = s;
  }

  private summary(): string {
    const names = this.frames.map((f) => f.t ?? `op ${f.op}`);
    const closed = this.closed && `, then ${this.closed.code} ${this.closed.reason}`;
    const trouble = this.trouble && ` (${this.trouble})`;
    return `it got ${names.slice(-30).join(', ') || 'nothing'}${closed ?? ''}${trouble}`;
  }
}

/** Whether a device is in use. 'away' is on the screen, but untouched for some
 *  minutes; false is not there at all, in a pocket; null says nothing. */
export type InUse = boolean | 'away' | null;

/** As an app says it. */
export const activity = (active: InUse) =>
  active === 'away' ? { active: false, away: true } : { active };

const presence = (active: InUse) => (active === null ? {} : { presence: activity(active) });

function matches(d: any, match: Match): boolean {
  if (typeof match === 'function') return match(d);
  return Object.entries(match).every(
    ([key, value]) => d?.[key] === (typeof value === 'bigint' ? String(value) : value),
  );
}
