/** The polite client: the ordinary ws library, as well-behaved as the apps. */
import { WebSocket } from 'ws';
import { BaseClient, DEVICES } from './base-client';

export interface ClientOptions {
  /** Decides the User-Agent and what IDENTIFY says about the app. Default web. */
  device?: keyof typeof DEVICES;
  /** The address the gateway sees. Default: one nobody else in this file has,
   *  so that every client has its own connect budget. */
  ip?: string;
  /** More request headers; null leaves out one that is sent otherwise. */
  headers?: Record<string, string | null>;
  /** false: never sends a heartbeat by itself. */
  heartbeat?: boolean;
}

/** As HELLO asks for it. The apps do the same. */
const HEARTBEAT_MS = 30_000;

export class Client extends BaseClient {
  private readonly socket: WebSocket;
  private readonly beat: ReturnType<typeof setInterval> | undefined;

  private constructor(port: number, options: ClientOptions) {
    super(options.device ?? 'web');
    this.socket = new WebSocket(`ws://127.0.0.1:${port}/gateway`, {
      headers: requestHeaders(options),
    });
    this.socket.on('message', (data, isBinary) => {
      // Android drops anything but text (Gateway.kt).
      if (isBinary) this.violations.push('a binary message');
      this.receive(data.toString());
    });
    this.socket.on('error', ({ message }) => (this.trouble = message)); // 'close' follows
    this.socket.on('close', (code, reason) => {
      clearInterval(this.beat);
      // ws says 1006 when no close frame came.
      if (code !== 1006) this.closed = { code, reason: reason.toString() };
      this.finish();
    });
    if (options.heartbeat !== false) this.beat = setInterval(() => this.heartbeat(), HEARTBEAT_MS);
  }

  /** Connects and waits for HELLO. */
  static async open(port: number, options: ClientOptions = {}): Promise<Client> {
    const client = new Client(port, options);
    await client.until('HELLO', () => client.frames[0]);
    return client;
  }

  send(message: unknown): void {
    this.socket.send(typeof message === 'string' ? message : JSON.stringify(message));
  }

  /** Closes as a client does; the gateway answers with the same code. */
  close(code = 1000, reason = ''): void {
    this.socket.close(code, reason);
  }

  drop(): void {
    this.socket.terminate();
  }
}

/** The headers an app sends and those Caddy adds. */
export function requestHeaders({ device, ip, headers }: ClientOptions): Record<string, string> {
  const all: Record<string, string | null> = {
    'User-Agent': DEVICES[device ?? 'web'].userAgent,
    'X-Real-IP': ip ?? freshAddress(),
    ...headers,
  };
  return Object.fromEntries(
    Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== null),
  );
}

let addresses = 0;

export function freshAddress(): string {
  const n = ++addresses;
  return `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`;
}
