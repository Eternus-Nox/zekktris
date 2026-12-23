/**
 * The rude client: raw TCP and its own framing, so it can send what no library
 * would, stop reading, or fall silent. It answers neither close frames nor
 * pings by itself, and sends no heartbeats.
 */
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { BaseClient } from './base-client';
import { type ClientOptions, requestHeaders } from './client';

export interface RawOptions extends ClientOptions {
  method?: string;
  path?: string;
  /** Sent as it is, instead of a request made from the other options. */
  request?: string;
}

export interface HttpAnswer {
  status: number;
  /** By lower-case name. */
  headers: Record<string, string>;
  body: string;
}

export interface WireFrame {
  opcode: number;
  payload: Buffer;
  /** Header and payload as they arrived. */
  bytes: Buffer;
}

export interface FrameOptions {
  fin?: boolean;
  masked?: boolean;
  /** The three reserved bits, 0 to 7. */
  rsv?: number;
  /** The length the header claims, if not the true one. */
  claims?: number;
}

export const OPCODE = { continuation: 0, text: 1, binary: 2, close: 8, ping: 9, pong: 10 };

export class RawClient extends BaseClient {
  /** The answer to the upgrade request; null if the line was cut without one. */
  http: HttpAnswer | null = null;
  /** Every WebSocket frame that came in, control frames too. */
  readonly wire: WireFrame[] = [];

  private readonly socket: net.Socket;
  private unread = Buffer.alloc(0);

  private constructor(port: number, options: RawOptions) {
    super(options.device ?? 'web');
    this.socket = net.connect(port, '127.0.0.1');
    this.socket.setNoDelay(true);
    this.socket.write(options.request ?? upgradeRequest(port, options));
    this.socket.on('data', (chunk) => {
      this.unread = Buffer.concat([this.unread, chunk]);
      if (!this.http) this.readAnswer();
      while (this.http?.status === 101 && this.readFrame());
      this.changed();
    });
    this.socket.on('error', ({ message }) => (this.trouble = message)); // 'close' follows
    this.socket.on('end', () => this.finish());
    this.socket.on('close', () => this.finish());
  }

  /** Connects and waits for the first frame, a refusal, or the end. */
  static async open(port: number, options: RawOptions = {}): Promise<RawClient> {
    const client = new RawClient(port, options);
    await client.until('an answer to the upgrade', () => {
      const refused = client.http !== null && client.http.status !== 101;
      return client.wire.length > 0 || refused || client.ended;
    });
    return client;
  }

  /** A text message, in one frame unless `options` say otherwise. */
  send(message: unknown, options?: FrameOptions): void {
    const text = typeof message === 'string' ? message : JSON.stringify(message);
    this.sendFrame(OPCODE.text, text, options);
  }

  sendFrame(opcode: number, payload: string | Buffer = '', options?: FrameOptions): void {
    this.write(encodeFrame(opcode, Buffer.from(payload), options));
  }

  sendClose(code: number, reason = ''): void {
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code);
    this.sendFrame(OPCODE.close, Buffer.concat([payload, Buffer.from(reason)]));
  }

  /** Any bytes at all. */
  write(bytes: string | Buffer): void {
    this.socket.write(bytes);
  }

  /** Everything `work` sends leaves in one piece. */
  atOnce(work: () => void): void {
    this.socket.cork();
    work();
    this.socket.uncork();
  }

  stopReading(): void {
    this.socket.pause();
  }

  startReading(): void {
    this.socket.resume();
  }

  drop(): void {
    this.socket.destroy();
  }

  private readAnswer(): void {
    const end = this.unread.indexOf('\r\n\r\n');
    if (end < 0) return;
    const [statusLine = '', ...lines] = this.unread.toString('latin1', 0, end).split('\r\n');
    const headers = Object.fromEntries(
      lines.map((line) => {
        const colon = line.indexOf(':');
        return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()];
      }),
    );
    const body = this.unread.subarray(end + 4);
    const status = Number(statusLine.split(' ')[1]);
    if (status !== 101 && body.length < Number(headers['content-length'] ?? 0)) return;
    this.http = { status, headers, body: status === 101 ? '' : body.toString() };
    this.unread = body;
  }

  /** Takes one frame off the front of what came in, if it is all there. */
  private readFrame(): boolean {
    if (this.unread.length < 2) return false;
    const [first, second] = [this.unread[0]!, this.unread[1]!];
    const short = second & 127;
    const start = short === 126 ? 4 : short === 127 ? 10 : 2;
    if (this.unread.length < start) return false;
    const length =
      short === 126
        ? this.unread.readUInt16BE(2)
        : short === 127
          ? Number(this.unread.readBigUInt64BE(2))
          : short;
    if (this.unread.length < start + length) return false;
    const bytes = this.unread.subarray(0, start + length);
    this.unread = this.unread.subarray(start + length);

    const opcode = first & 15;
    const payload = bytes.subarray(start);
    this.wire.push({ opcode, payload, bytes });
    // FIN set, nothing reserved, not masked; messages are text in one piece.
    if ((first & 0xf0) !== 0x80 || second > 127 || opcode === OPCODE.binary) {
      this.violations.push(`a frame that starts with ${bytes.toString('hex', 0, 2)}`);
    }
    if (opcode === OPCODE.text) this.receive(payload.toString());
    if (opcode === OPCODE.close) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      this.closed = { code, reason: payload.toString('utf8', 2) };
    }
    return true;
  }
}

function upgradeRequest(port: number, options: RawOptions): string {
  const headers = requestHeaders({
    ...options,
    headers: {
      Host: `127.0.0.1:${port}`,
      Upgrade: 'websocket',
      Connection: 'Upgrade',
      'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      'Sec-WebSocket-Version': '13',
      ...options.headers,
    },
  });
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`);
  const { method = 'GET', path = '/gateway' } = options;
  return `${method} ${path} HTTP/1.1\r\n${lines.join('')}\r\n`;
}

function encodeFrame(
  opcode: number,
  payload: Buffer,
  { fin = true, masked = true, rsv = 0, claims = payload.length }: FrameOptions = {},
): Buffer {
  const extra = claims > 65_535 ? 8 : claims > 125 ? 2 : 0;
  const header = Buffer.alloc(2 + extra);
  header[0] = (fin ? 0x80 : 0) | (rsv << 4) | opcode;
  header[1] = (masked ? 0x80 : 0) | (extra === 8 ? 127 : extra === 2 ? 126 : claims);
  if (extra === 2) header.writeUInt16BE(claims, 2);
  if (extra === 8) header.writeBigUInt64BE(BigInt(claims), 2);
  if (!masked) return Buffer.concat([header, payload]);
  const mask = randomBytes(4);
  return Buffer.concat([header, mask, payload.map((byte, i) => byte ^ mask[i % 4]!)]);
}
