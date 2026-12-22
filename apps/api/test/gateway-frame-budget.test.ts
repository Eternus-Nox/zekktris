import { describe, it, expect, vi } from 'vitest';
import type { WebSocket } from 'ws';
import { GatewayOp } from '@zekktris/shared/events';
import { Connection } from '../src/gateway/connection';
import {
  FrameBudget,
  FRAME_BUDGET_BURST,
  FRAME_BUDGET_PER_SECOND,
  OUTBOUND_BUFFER_CAP_BYTES,
  rawFrameBytes,
} from '../src/gateway/frameBudget';

// A stub socket whose write backlog the test sets by hand. ws runs a send's
// callback once the frame is handed to the OS; here the test runs it.
function fakeSocket() {
  const sent: string[] = [];
  const callbacks: Array<() => void> = [];
  const pongs: Buffer[] = [];
  const ws = {
    readyState: 1,
    OPEN: 1,
    bufferedAmount: 0,
    send: vi.fn((data: string, cb?: () => void) => {
      sent.push(data);
      if (cb) callbacks.push(cb);
    }),
    pong: vi.fn((data: Buffer, _mask: boolean, cb?: () => void) => {
      pongs.push(data);
      if (cb) callbacks.push(cb);
    }),
    close: vi.fn(),
    terminate: vi.fn(),
  };
  const flush = () => {
    for (const cb of callbacks.splice(0)) cb();
  };
  return { ws, sent, pongs, flush };
}

function connFor(ws: ReturnType<typeof fakeSocket>['ws']): Connection {
  return new Connection(ws as unknown as WebSocket);
}

function dispatchFrame(t: string, d: unknown) {
  return { op: GatewayOp.DISPATCH, t, d } as Parameters<Connection['send']>[0];
}

describe('FrameBudget', () => {
  it('allows a full burst, then refuses until tokens come back', () => {
    const b = new FrameBudget(10, 20, 0);
    for (let i = 0; i < 20; i++) expect(b.take(10, 0)).toBe(true);
    expect(b.take(10, 0)).toBe(false);
    // 100 ms at 10/s earns one frame.
    expect(b.take(10, 100)).toBe(true);
    expect(b.take(10, 100)).toBe(false);
  });

  it('never banks more than the burst', () => {
    const b = new FrameBudget(10, 5, 0);
    let ok = 0;
    while (b.take(1, 60_000)) ok++;
    expect(ok).toBe(5);
  });

  it('charges large frames more', () => {
    const b = new FrameBudget(10, 10, 0);
    // 1 + 4 tokens each for a 4 KiB frame.
    expect(b.take(4 * 1024, 0)).toBe(true);
    expect(b.take(4 * 1024, 0)).toBe(true);
    expect(b.take(1, 0)).toBe(false);
  });

  it('earns nothing from a clock that steps backwards', () => {
    const b = new FrameBudget(10, 2, 1_000);
    expect(b.take(1, 1_000)).toBe(true);
    expect(b.take(1, 1_000)).toBe(true);
    expect(b.take(1, 500)).toBe(false);
  });

  it('carries the busiest real client with room to spare', () => {
    // Desktop app on an idle machine in a call: up to 20 presence updates a
    // second, plus a heartbeat every 30 s, for a minute.
    const b = new FrameBudget(FRAME_BUDGET_PER_SECOND, FRAME_BUDGET_BURST, 0);
    for (let ms = 0; ms < 60_000; ms += 50) {
      expect(b.take(60, ms)).toBe(true);
      if (ms % 30_000 === 0) expect(b.take(20, ms)).toBe(true);
    }
  });

  it('stops a flood within the first seconds', () => {
    const b = new FrameBudget(FRAME_BUDGET_PER_SECOND, FRAME_BUDGET_BURST, 0);
    let ms = 0;
    let taken = 0;
    // One small frame every millisecond.
    while (b.take(12, ms)) {
      taken++;
      ms++;
    }
    expect(taken).toBeLessThan(FRAME_BUDGET_BURST * 2);
    expect(ms).toBeLessThan(3_000);
  });

  it('measures every ws message shape', () => {
    expect(rawFrameBytes(Buffer.alloc(7))).toBe(7);
    expect(rawFrameBytes(new ArrayBuffer(5))).toBe(5);
    expect(rawFrameBytes([Buffer.alloc(3), Buffer.alloc(4)])).toBe(7);
  });
});

describe('Connection handshake guard', () => {
  it('lets one IDENTIFY/RESUME run at a time and none after success', () => {
    const { ws } = fakeSocket();
    const conn = connFor(ws);
    expect(conn.beginHandshake()).toBe(true);
    // A second handshake while the first still awaits the database.
    expect(conn.beginHandshake()).toBe(false);
    conn.endHandshake();
    // A refused RESUME leaves the socket free for the app's IDENTIFY.
    expect(conn.beginHandshake()).toBe(true);
    conn.markAuthenticated(1n, [], [], []);
    conn.endHandshake();
    expect(conn.beginHandshake()).toBe(false);
  });

  it('refuses to take a second identity', () => {
    const { ws } = fakeSocket();
    const conn = connFor(ws);
    conn.markAuthenticated(1n, [], [], []);
    expect(() => conn.markAuthenticated(2n, [], [], [])).toThrow(/already authenticated/);
    expect(conn.userId).toBe(1n);
    const other = connFor(fakeSocket().ws);
    other.markAuthenticated(3n, [], [], []);
    expect(() => conn.adoptResumedSession(other)).toThrow(/already authenticated/);
  });
});

describe('Connection heartbeat acks', () => {
  it('sends one ack while it waits to go out, then acks again', () => {
    const { ws, sent, flush } = fakeSocket();
    const conn = connFor(ws);
    conn.ackHeartbeat();
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!)).toEqual({ op: GatewayOp.HEARTBEAT_ACK });

    // The peer isn't reading: the ack is still queued, so later heartbeats
    // share it.
    ws.bufferedAmount = 500;
    conn.ackHeartbeat();
    conn.ackHeartbeat();
    expect(sent).toHaveLength(1);

    // Handed to the OS: the next heartbeat gets its own ack.
    flush();
    conn.ackHeartbeat();
    expect(sent).toHaveLength(2);
  });

  it('acks again once the write buffer is empty, callback or not', () => {
    const { ws, sent } = fakeSocket();
    const conn = connFor(ws);
    conn.ackHeartbeat();
    ws.bufferedAmount = 0;
    conn.ackHeartbeat();
    expect(sent).toHaveLength(2);
  });

  it('shares a queued pong between pings the same way', () => {
    const { ws, pongs, flush } = fakeSocket();
    const conn = connFor(ws);
    conn.pong(Buffer.from('a'));
    ws.bufferedAmount = 10;
    conn.pong(Buffer.from('b'));
    expect(pongs.map((p) => p.toString())).toEqual(['a']);
    flush();
    conn.pong(Buffer.from('c'));
    expect(pongs.map((p) => p.toString())).toEqual(['a', 'c']);
  });
});

describe('Connection outbound cap', () => {
  it('drops a socket that stopped reading instead of queueing more', () => {
    const { ws, sent } = fakeSocket();
    const conn = connFor(ws);
    const cleanup = vi.fn();
    conn.onCleanup = cleanup;
    conn.markAuthenticated(1n, [], [], []);

    ws.bufferedAmount = OUTBOUND_BUFFER_CAP_BYTES + 1;
    conn.send(dispatchFrame('MESSAGE_CREATE', { id: '1' }));
    expect(sent).toHaveLength(0);
    expect(ws.terminate).toHaveBeenCalledTimes(1);
    expect(conn.isClosed()).toBe(true);
    expect(cleanup).toHaveBeenCalledTimes(1);

    // Nothing more goes to it.
    conn.ackHeartbeat();
    conn.send(dispatchFrame('MESSAGE_CREATE', { id: '2' }));
    expect(sent).toHaveLength(0);
    expect(ws.terminate).toHaveBeenCalledTimes(1);
  });

  it('keeps sending while the backlog is under the cap', () => {
    const { ws, sent } = fakeSocket();
    const conn = connFor(ws);
    ws.bufferedAmount = OUTBOUND_BUFFER_CAP_BYTES;
    conn.send(dispatchFrame('MESSAGE_CREATE', { id: '1' }));
    expect(sent).toHaveLength(1);
    expect(ws.terminate).not.toHaveBeenCalled();
  });

  it('allows a big READY on top of the cap while a slow link drains it', () => {
    const { ws, sent } = fakeSocket();
    const conn = connFor(ws);
    const big = 'x'.repeat(OUTBOUND_BUFFER_CAP_BYTES);
    // READY goes out whatever its size: the backlog before it is empty.
    conn.send(dispatchFrame('READY', { blob: big }));
    expect(sent).toHaveLength(1);
    const readyBytes = Buffer.byteLength(sent[0]!);

    // The READY plus up to a cap's worth of later frames may wait.
    ws.bufferedAmount = readyBytes + OUTBOUND_BUFFER_CAP_BYTES - 1;
    conn.send(dispatchFrame('MESSAGE_CREATE', { id: '1' }));
    expect(sent).toHaveLength(2);
    expect(ws.terminate).not.toHaveBeenCalled();

    ws.bufferedAmount = readyBytes + OUTBOUND_BUFFER_CAP_BYTES + 1;
    conn.send(dispatchFrame('MESSAGE_CREATE', { id: '2' }));
    expect(sent).toHaveLength(2);
    expect(ws.terminate).toHaveBeenCalledTimes(1);
  });

  it('never trips on a socket double without a backlog count', () => {
    const sent: string[] = [];
    const ws = { readyState: 1, OPEN: 1, send: (s: string) => sent.push(s), close: () => undefined };
    const conn = new Connection(ws as unknown as WebSocket);
    conn.ackHeartbeat();
    conn.ackHeartbeat();
    conn.send(dispatchFrame('MESSAGE_CREATE', { id: '1' }));
    expect(sent).toHaveLength(3);
  });
});
