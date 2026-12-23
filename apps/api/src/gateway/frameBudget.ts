/**
 * Gateway traffic limits per socket
 * ---------------------------------
 * Frame SIZE was already capped (maxPayload in server.ts); frame COUNT and
 * the outbound backlog were not. A client looping {"op":1} cost a JSON.parse
 * and a HEARTBEAT_ACK per frame on the one API event loop, and a client that
 * never read its socket left every queued frame in server memory. Two limits:
 *
 *   - Inbound: a token bucket per socket (FrameBudget). Going over closes the
 *     socket with 4008 RATE_LIMITED, which every app treats like any drop: it
 *     reconnects through its backoff.
 *   - Outbound: a cap on what may sit unsent in a socket's write buffer
 *     (Connection drops the socket past OUTBOUND_BUFFER_CAP_BYTES).
 *
 * The inbound budget is sized from the busiest real client: the web or
 * desktop app on a machine the OS reports idle while its user talks in a
 * call. Each flip of the local voice meter (sampled every 50 ms) flips the
 * device's activity, and each flip goes out as an op 3 PRESENCE_UPDATE: up
 * to 20 frames a second for as long as the call lasts. On top of that come a
 * heartbeat every 30 s, one more on each window focus or network change
 * (web and desktop probe the socket that way), and two or three frames at
 * connect. 60 a second with a burst of 120 is three times that worst case;
 * the iOS and Android apps send far less.
 */

/** Tokens a socket earns per second. */
export const FRAME_BUDGET_PER_SECOND = 60;

/** Most tokens a socket can bank (also what a new socket starts with). */
export const FRAME_BUDGET_BURST = 120;

/** A frame costs one token plus one per whole KiB, so the 64 KiB frame cap
 *  can't buy 60 full-size JSON.parse runs a second. Real frames are well
 *  under 1 KiB (IDENTIFY with its token is the largest). */
const BYTES_PER_EXTRA_TOKEN = 1024;

/**
 * Most bytes a socket may have waiting to be written before the server gives
 * up on it. Checked before each send against the backlog already queued, with
 * the socket's READY added on top (Connection.outboundStalled): READY grows
 * with the account (about 90 bytes per channel read state, 30 per guild and
 * per DM, so even a very heavy account's is a couple of MB) and a slow link
 * is still draining it when the next frames go out.
 *
 * Past READY, a client that is still reading never comes close. Every app
 * drops its socket when a HEARTBEAT_ACK takes more than 10 s to arrive, and
 * acks queue behind whatever is pending, so a live client's backlog stays
 * under about 10 s of its download speed; event bursts (a role change that
 * reveals a few hundred channels, a RESUME replay capped at 256 KB) are far
 * smaller than this.
 */
export const OUTBOUND_BUFFER_CAP_BYTES = 4 * 1024 * 1024;

/** Byte size of a ws 'message' payload (a Buffer unless binaryType changes). */
export function rawFrameBytes(raw: Buffer | ArrayBuffer | Buffer[]): number {
  if (Array.isArray(raw)) return raw.reduce((n, b) => n + b.length, 0);
  return raw.byteLength;
}

export class FrameBudget {
  private tokens: number;
  private refilledAt: number;

  private readonly perSecond: number;
  private readonly burst: number;

  constructor(
    perSecond = FRAME_BUDGET_PER_SECOND,
    burst = FRAME_BUDGET_BURST,
    now = Date.now(),
  ) {
    this.perSecond = perSecond;
    this.burst = burst;
    this.tokens = burst;
    this.refilledAt = now;
  }

  /** Charge one inbound frame of `bytes`. False once the socket is over its
   *  budget; the caller closes it. */
  take(bytes: number, now = Date.now()): boolean {
    // A clock step backwards just earns nothing until it catches up.
    const elapsed = Math.max(0, now - this.refilledAt);
    this.tokens = Math.min(this.burst, this.tokens + (elapsed * this.perSecond) / 1000);
    this.refilledAt = now;
    const cost = 1 + Math.floor(bytes / BYTES_PER_EXTRA_TOKEN);
    if (this.tokens < cost) return false;
    this.tokens -= cost;
    return true;
  }
}
