/**
 * A relay between the target and Postgres. It can cut the connections, let the
 * database hang, keep back an answer, and it notes every statement that is
 * executed. The database itself is shared with other work and never restarted.
 */
import net from 'node:net';
import { closeServer, listen } from './ports';
import { eventually } from './wait';

export class PostgresRelay {
  port = 0;
  /** The text of every statement executed, in order. The driver's own look-ups
   *  on a new connection are in here too; they read pg_catalog. */
  readonly statements: string[] = [];

  private server: net.Server | null = null;
  private readonly sockets = new Set<net.Socket>();
  private paused = false;
  private hadFault = false;
  private answers: HeldAnswer[] = [];

  constructor(private readonly postgres: { host: string; port: number }) {}

  /** Listens, after stop() on the same port as before. */
  async start(): Promise<void> {
    this.server = net.createServer((client) => this.connect(client));
    this.port = await listen(this.server, this.port || undefined);
  }

  /** The database is gone: no new connections, the open ones are cut. */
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
    for (const socket of this.sockets) socket.destroy();
  }

  /** The database hangs: nothing gets through, either way. */
  pause(): void {
    this.hadFault = true;
    this.paused = true;
    for (const socket of this.sockets) socket.pause();
  }

  /** What piled up goes through, in order. */
  resume(): void {
    this.paused = false;
    for (const socket of this.sockets) socket.resume();
  }

  /** Keeps back what the database answers to the next statement that has this
   *  word in it. By then it has read its tables: a change made now comes too late
   *  for that answer. A gate stops the statement before it reads. */
  holdAnswer(word: string): HeldAnswer {
    const answer = new HeldAnswer(word);
    this.answers.push(answer);
    return answer;
  }

  /** Ends every fault, and says whether the connections had suffered any. */
  async restore(): Promise<boolean> {
    const { hadFault } = this;
    this.hadFault = false;
    this.resume();
    for (const answer of this.answers.splice(0)) answer.release();
    if (!this.server) await this.start();
    return hadFault;
  }

  private connect(client: net.Socket): void {
    const database = net.connect(this.postgres);
    let held: HeldAnswer | undefined;
    const statements = new StatementReader((text) => {
      this.statements.push(text);
      held = this.answers.find((answer) => answer.isTo(text, client)) ?? held;
    });
    client.on('data', (chunk) => statements.read(chunk));
    for (const [from, to] of [
      [client, database],
      [database, client],
    ] as const) {
      this.sockets.add(from);
      from.setNoDelay(true);
      from.on('data', (chunk) => {
        if (from === client || !held?.keeps(chunk)) to.write(chunk);
      });
      from.on('end', () => to.end());
      from.on('error', () => {});
      from.on('close', () => {
        this.sockets.delete(from);
        to.destroy();
      });
      if (this.paused) from.pause();
    }
  }
}

/** See PostgresRelay.holdAnswer. */
export class HeldAnswer {
  private readonly chunks: Buffer[] = [];
  /** Who asked, once somebody has. */
  private client: net.Socket | null = null;
  private released = false;

  constructor(private readonly word: string) {}

  /** Resolves when the database has answered. Like Gate.reached, no expectation. */
  async given(ms?: number): Promise<void> {
    await eventually(`an answer about ${this.word}`, () => this.chunks.length, ms).catch(
      (error) => {
        throw new Error(error.message);
      },
    );
  }

  /** Lets it through. A second time does nothing. */
  release(): void {
    this.released = true;
    for (const chunk of this.chunks.splice(0)) this.client?.write(chunk);
  }

  /** For the relay: whether this is the statement to wait for. */
  isTo(statement: string, client: net.Socket): boolean {
    if (this.client || this.released || !statement.includes(this.word)) return false;
    this.client = client;
    return true;
  }

  keeps(chunk: Buffer): boolean {
    if (!this.released) this.chunks.push(chunk);
    return !this.released;
  }
}

const SSL_REQUEST = 80877103;

/** Picks the statements out of what a client sends: Query, or Parse, Bind and
 *  Execute with their names. */
class StatementReader {
  private unread = Buffer.alloc(0);
  private started = false;
  private readonly prepared = new Map<string, string>();
  private readonly portals = new Map<string, string>();

  constructor(private readonly onExecute: (text: string) => void) {}

  read(chunk: Buffer): void {
    this.unread = Buffer.concat([this.unread, chunk]);
    for (;;) {
      // Only the messages before the start of the session have no type byte.
      const typed = this.started ? 1 : 0;
      if (this.unread.length < typed + 4) return;
      const length = typed + this.unread.readInt32BE(typed);
      if (this.unread.length < length) return;
      const message = this.unread.subarray(0, length);
      this.unread = this.unread.subarray(length);
      if (this.started) this.note(String.fromCharCode(message[0]!), message.subarray(5));
      else this.started = message.readInt32BE(4) !== SSL_REQUEST;
    }
  }

  private note(type: string, body: Buffer): void {
    if (type === 'Q') return this.onExecute(textAt(body, 0));
    const first = textAt(body, 0);
    const second = () => textAt(body, Buffer.byteLength(first) + 1);
    if (type === 'P') this.prepared.set(first, second());
    if (type === 'B') this.portals.set(first, this.prepared.get(second()) ?? '');
    if (type === 'E') this.onExecute(this.portals.get(first) ?? '');
  }
}

/** The zero-terminated text that starts at `from`. */
function textAt(body: Buffer, from: number): string {
  return body.toString('utf8', from, body.indexOf(0, from));
}
