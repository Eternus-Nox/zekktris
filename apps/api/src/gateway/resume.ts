/**
 * Gateway RESUME support
 * ----------------------
 * Per-session replay buffer + the bounds that make it safe.
 *
 * The buffer holds the JSON of DISPATCH frames we sent (or would have sent) to
 * one connection, each tagged with its sequence number. An event that went to
 * many is held once: every buffer points to the same text, without the number,
 * which is put in again on replay. (A copy each made a thousand people cost
 * half a gigabyte after ten minutes of chat.) Because we
 * buffer what was ALREADY permission-filtered for that connection at fan-out
 * time, replay is inherently visibility-correct — we never re-filter, we just
 * re-send the same bytes in order.
 *
 * Lifecycle: a connection appends to its buffer on every DISPATCH. When the
 * socket drops, the connection becomes "detached" but stays in the registry's
 * fan-out indexes for a short window, so events that occur DURING the gap keep
 * being buffered (this is what RESUME actually recovers). On RESUME within the
 * window we replay the suffix the client missed; otherwise the client falls
 * back to a fresh IDENTIFY.
 *
 * Bounds (memory + correctness):
 *   - MAX_FRAMES   cap per buffer (ring — oldest dropped first)
 *   - MAX_AGE_MS   frames older than this are pruned (a long-idle resume can't
 *                  replay ancient state)
 *   - RESUME_WINDOW_MS  how long a detached session is retained for resume
 *                  before the registry evicts it
 */

/** Max buffered frames per session. A ring — appending past this drops the
 *  oldest, which makes that prefix un-resumable (client falls back). */
export const RESUME_MAX_FRAMES = 1024;

/** Frames older than this are pruned on append. Keeps a stale detached
 *  session from replaying minutes-old events. */
export const RESUME_MAX_AGE_MS = 3 * 60 * 1000;

/** Per-buffer byte budget. The frame-count cap alone leaves worst-case
 *  memory unbudgeted — an entry can be multi-KB (long messages, embeds), and
 *  events for one person alone are held by nobody else, so under a mass
 *  disconnect 20k retained sessions × 1024 frames had no byte ceiling.
 *  Exceeding the budget drops oldest-first, exactly like the count overflow
 *  (that prefix simply becomes un-resumable). */
export const RESUME_MAX_BYTES = 256 * 1024;

/** How long the registry keeps a detached session around for a possible
 *  RESUME before evicting it (full cleanup). Comfortably covers a mobile
 *  network handoff / tab refocus; bounded so memory can't grow without end. */
export const RESUME_WINDOW_MS = 60 * 1000;

/** Global safety cap on retained detached sessions. Under a mass disconnect
 *  (LB drain, client deploy) this bounds total buffer memory; the oldest
 *  detached session is evicted when the cap is exceeded. */
export const RESUME_MAX_DETACHED_SESSIONS = 20_000;

interface BufferedFrame {
  seq: number;
  /** The whole frame, or with `shared` the frame without its number. */
  json: string;
  shared: boolean;
  at: number;
}

/** The frame that carries `partialJson` as number `seq`. `partialJson` is a
 *  DISPATCH frame without its `s`, so it ends with the frame's `}`. */
export function withSeq(partialJson: string, seq: number): string {
  return partialJson.slice(0, -1) + ',"s":' + seq + '}';
}

export class ResumeBuffer {
  private frames: BufferedFrame[] = [];
  /** Cumulative json.length across retained frames (chars ≈ bytes for the
   *  ASCII-dominated frames we emit; close enough for a budget). */
  private bytes = 0;

  private readonly maxFrames: number;
  private readonly maxAgeMs: number;
  private readonly maxBytes: number;

  constructor(
    maxFrames = RESUME_MAX_FRAMES,
    maxAgeMs = RESUME_MAX_AGE_MS,
    maxBytes = RESUME_MAX_BYTES,
  ) {
    this.maxFrames = maxFrames;
    this.maxAgeMs = maxAgeMs;
    this.maxBytes = maxBytes;
  }

  /** Record a frame we sent (or buffered while detached). `now` is injected
   *  so tests are deterministic. Prunes by age, count, and bytes. */
  append(seq: number, json: string, now: number): void {
    this.push({ seq, json, shared: false, at: now }, now);
  }

  /** The same for a frame many got, as one text without a number (`withSeq`). */
  appendShared(seq: number, partialJson: string, now: number): void {
    this.push({ seq, json: partialJson, shared: true, at: now }, now);
  }

  private push(frame: BufferedFrame, now: number): void {
    this.frames.push(frame);
    this.bytes += frame.json.length;
    // Prune by age from the front (frames are append-only ascending in time).
    const cutoff = now - this.maxAgeMs;
    let drop = 0;
    let droppedBytes = 0;
    while (drop < this.frames.length && this.frames[drop]!.at < cutoff) {
      droppedBytes += this.frames[drop]!.json.length;
      drop++;
    }
    // Prune by count.
    let overflow = this.frames.length - drop - this.maxFrames;
    while (overflow > 0) {
      droppedBytes += this.frames[drop]!.json.length;
      drop++;
      overflow--;
    }
    // Prune by bytes.
    while (this.bytes - droppedBytes > this.maxBytes && drop < this.frames.length - 1) {
      droppedBytes += this.frames[drop]!.json.length;
      drop++;
    }
    if (drop > 0) {
      this.frames.splice(0, drop);
      this.bytes -= droppedBytes;
    }
  }

  /** Lowest seq still retained, or null if empty. */
  get firstSeq(): number | null {
    return this.frames.length ? this.frames[0]!.seq : null;
  }

  /** Highest seq retained, or null if empty. */
  get lastSeq(): number | null {
    return this.frames.length ? this.frames[this.frames.length - 1]!.seq : null;
  }

  get size(): number {
    return this.frames.length;
  }

  /**
   * Whether a client that last saw `afterSeq` can be resumed, given the
   * connection's current seq (`connSeq`). Rules:
   *   - client ahead of us (afterSeq > connSeq)               → no (bogus)
   *   - client fully caught up (afterSeq === connSeq)         → yes (0 replay)
   *   - buffer rolled past what they need (afterSeq < first-1) → no (gap too large)
   *   - otherwise                                              → yes
   */
  canResume(afterSeq: number, connSeq: number): boolean {
    if (afterSeq > connSeq) return false;
    if (afterSeq === connSeq) return true;
    // Client is behind; we need frames after `afterSeq` to exist contiguously.
    const first = this.firstSeq;
    if (first === null) return false; // behind but we have nothing to replay
    return afterSeq >= first - 1;
  }

  /** The frames with seq strictly greater than `afterSeq`, in order. */
  framesAfter(afterSeq: number): string[] {
    const out: string[] = [];
    for (const f of this.frames) {
      if (f.seq > afterSeq) out.push(f.shared ? withSeq(f.json, f.seq) : f.json);
    }
    return out;
  }
}
