/**
 * Who is online
 * -------------
 * `users.status` is what everyone sees. No device writes it, it follows from
 *
 *   - what the person picked (`users.chosen_status`): online, idle ("Away"),
 *     dnd or invisible. Only PATCH /users/@me {status} sets it. One exception:
 *     an 'idle' PATCHed WITHOUT the `statusSource: 'manual'` marker
 *     (`users.chosen_status_auto`; routes/users.ts says which ones count) is a
 *     pre-update client's AUTOMATIC away, which really says "this old device
 *     is not in use" — see below.
 *   - what each connected device says is done with it (Connection.activity,
 *     from IDENTIFY, RESUME and op 3): it is in use; it is away, which means
 *     on the screen, but untouched for some minutes; or absent, an app in the
 *     background or on a locked phone. A client that says nothing counts as in
 *     use (apps from before October 2026).
 *
 * Rule (effectiveStatus below): no device in use or away → 'offline', whatever
 * was picked ('invisible' stays 'invisible'); picked online → 'online' if one
 * is in use, else 'idle'; any other pick → that. Being connected alone counts
 * for nothing: a phone in a pocket is, for hours.
 *
 * Less counts only after the close grace (ten seconds): so long a device that
 * has closed, or says that it is used less, counts as it was. Whoever looks at
 * another app for a moment or reloads the page hasn't gone. More counts at once.
 *
 * A pre-update client's automatic away: while it stands, connections of
 * pre-update clients that could have set it (old iOS, the old desktop app —
 * lib/legacyClients.ts) count as away, and the status follows the other
 * devices — updated ones, which report their activity, and old ones that
 * never set Away by themselves. The chosen status underneath stays 'idle' for
 * the old app — it reads its own `status` as its pick and, told 'online',
 * would PATCH Away again — while updated clients are shown the pick as
 * 'online' (lib/dto.ts shownChosenStatus): the user picked nothing. decide()
 * lists when it ends; any status PATCH but an updated picker's Online also
 * replaces it, e.g. the old app's own return to 'online' when it is touched
 * again. An Away picked in an old iOS build's own picker looks the same and is
 * read the same way.
 *
 * recompute() is the ONE runtime writer of users.status (the other is the
 * boot reset, resetPresenceOnBoot). It is serialized per user within a
 * process, writes with a compare-and-set on the row it read (a concurrent
 * PATCH or recompute that got in first makes it start over), stamps
 * lastSeenAt on what others see as going or coming, and broadcasts PRESENCE_UPDATE
 * ('invisible' masked as 'offline') to the user's guilds, DM peers, friends
 * AND their own connections (whose frame alone also carries chosen_status).
 * Across replicas the compare-and-set is not enough — a recompute holding an
 * older Redis snapshot can still win it after a newer one wrote — so in
 * cluster mode every successful write is re-validated against a snapshot
 * taken after it, and rewritten if that disagrees: the last writer always
 * checks inputs at least as new as everyone else's, so replicas converge.
 *
 * Someone whose last device has closed may still be in a call, which runs over
 * LiveKit. Until that is decided (the voice-eviction grace) their entry in
 * Redis says so (`h`); for the status they have gone after the close grace.
 *
 * Multi-replica (REDIS_URL): a replica only sees its own sockets, so each one
 * publishes its counts into a Redis hash — `zekktris:presence:u:<userId>`,
 * field = this replica's cluster instance id, value = Tally below — on every
 * recompute and from a heartbeat, and recompute sums the fields that aren't
 * stale. A dead replica's fields go stale; the leader's sweep recomputes users
 * carrying a stale field (or no device in use or away in any) so they don't
 * stay stuck online. A replica that stops gracefully deletes its fields, bar a
 * {l: 0, g} field for pre-update clients still reconnecting (withdraw). Every
 * Redis failure degrades to this replica's own view — exactly the pre-cluster
 * behaviour — rather than failing the gateway path. Without REDIS_URL all of
 * this is skipped and the registry is the whole truth.
 *
 * The Rust server goes by the same rules (rust/crates/zk-core/src/status.rs).
 */

import { and, asc, eq, gt, inArray } from 'drizzle-orm';
import { db, schema } from '../db';
import { env } from '../env';
import { log } from '../log';
import { clusterInstanceId } from '../cluster';
import { runBounded } from '../lib/concurrency';
import { shownChosenStatus } from '../lib/dto';
import { Redis } from '../lib/redis';
import { listAcceptedFriendIds } from '../services/relationships';
import type { Activity } from './activity';
import * as dispatch from './dispatch';
import { registry } from './registry';
import { RESUME_WINDOW_MS } from './resume';

export type ChosenStatus = 'online' | 'idle' | 'dnd' | 'invisible';
export type EffectiveStatus = ChosenStatus | 'offline';

export interface PresenceSummary {
  /** Live (non-detached) connections, and those that closed just now. */
  live: number;
  /** Of those, how many are in use. */
  active: number;
  /** Of those, how many are on a screen, but untouched. Absent = 0. */
  away?: number;
  /** Of the live ones, how many have closed and only wait for what becomes of
   *  a call. Absent = 0. */
  held?: number;
  /** Of the active ones, how many still count while a pre-update client's
   *  automatic away stands: updated clients (they report their activity)
   *  and pre-update ones that never set Away by themselves. Absent = 0. */
  reported?: number;
  /** Pre-update clients that may have set an automatic away (old iOS, the
   *  old desktop app), connected or only reconnecting (a detached
   *  resume-window ghost). Absent = 0. */
  legacy?: number;
  /** Built from this replica's view alone because Redis failed: other
   *  replicas' devices may be missing. */
  partial?: boolean;
}

/** What the engine needs from a connection registry. */
export interface PresenceSource {
  presenceSummary(userId: bigint): PresenceSummary;
  liveUserIds(): Iterable<bigint>;
}

/** The pure rule. See the module comment. */
export function effectiveStatus(chosen: ChosenStatus, summary: PresenceSummary): EffectiveStatus {
  if (chosen === 'invisible') return 'invisible';
  if (summary.active === 0 && !summary.away) return 'offline';
  if (chosen === 'online') return summary.active > 0 ? 'online' : 'idle';
  return chosen;
}

/** The three columns of `users`. */
export interface PresenceRow {
  status: EffectiveStatus;
  chosenStatus: ChosenStatus;
  chosenStatusAuto: boolean;
}

/** Why a status is worked out again, as far as the rules care. */
export interface PresenceOccasion {
  /** See RecomputeOptions. */
  afterServerLoss: boolean;
  recheck: boolean;
  /** A pre-update client that may have set an automatic away has started a new
   *  session, now or while Redis was failing. */
  newLegacySession: boolean;
  /** The boot grace is over (PresenceEngine.bootGraceMs). */
  settledIn: boolean;
}

/**
 * What the row becomes, and whether to look again later.
 *
 * A pre-update client's AUTOMATIC away (chosen 'idle' from a PATCH without the
 * manual marker — users.chosenStatusAuto) says its device is not in use, not
 * that the user picked Away: while it stands, the status follows the other
 * devices alone (`reported`), connections of pre-update apps that could have
 * set it counting as away. So an old phone left open and untouched can't hold
 * the user Away while they type on the Mac, nor leave them online once the Mac
 * goes idle too. A picked Away stays.
 *
 * It ends (chosen back to 'online', in the same write) when:
 *   - nothing is left: no device at all, and no old app that may be about to
 *     reconnect — one killed while auto-idle can't un-idle itself; this
 *     includes an automatic idle PATCHed while nothing is connected (an old
 *     app whose socket was down). Not when a server went away
 *     (afterServerLoss): the old app is only reconnecting;
 *   - no such pre-update device is about (not even reconnecting) while
 *     another device is in use, so the old app reads Online when it's opened
 *     again — not after a server went away, nor in this process's first
 *     bootGraceMs: the old apps may still be reconnecting. With nothing else
 *     in use it stands: an old app whose network dropped for a while comes
 *     back still auto-idle. Only the re-check after a server went away
 *     (`recheck`), once the old apps have had their window to reconnect, ends
 *     it then too;
 *   - such a pre-update app starts a new session (IDENTIFY, not after a
 *     refused RESUME on the same socket): launched again, it doesn't know it
 *     was auto-idle (that lived in its memory) and, used, would otherwise
 *     never count — even if its last socket is still in its resume window.
 * Never on a partial view (Redis failing): another replica's old device may be
 * missing from it, and the end can't be undone — a new session seen then still
 * ends it on the next full view (`remember`).
 */
export function decide(
  row: PresenceRow,
  all: PresenceSummary,
  o: PresenceOccasion,
): { row: PresenceRow; cameOrWent: boolean; lookAgain: boolean; remember: boolean } {
  const reported = all.reported ?? 0;
  const noOldApp = !all.legacy;
  const autoIdle = row.chosenStatus === 'idle' && row.chosenStatusAuto;
  const nothingLeft = all.live === (all.held ?? 0) && noOldApp && !o.afterServerLoss;
  const onlyNewApps =
    noOldApp && (reported > 0 || o.recheck) && !o.afterServerLoss && o.settledIn;
  const over = autoIdle && !all.partial && (nothingLeft || onlyNewApps || o.newLegacySession);
  const chosenStatus = over ? 'online' : row.chosenStatus;
  const status =
    autoIdle && !over
      ? effectiveStatus('online', {
          ...all,
          active: reported,
          away: (all.away ?? 0) + all.active - reported,
        })
      : effectiveStatus(chosenStatus, all);
  return {
    row: { status, chosenStatus, chosenStatusAuto: row.chosenStatusAuto && !over },
    // As others see it ("last online"). Whoever turns invisible goes: with the
    // time of their last connect still there, friends could tell that it was no
    // disconnect.
    cameOrWent: (toOthers(status) === 'offline') !== (toOthers(row.status) === 'offline'),
    // Kept only because a server went away, or a re-check couldn't see
    // everything.
    lookAgain: autoIdle && !over && (o.afterServerLoss || (o.recheck && !!all.partial)),
    // Only while an automatic away stands: one set later is another away, which
    // that session never saw.
    remember: autoIdle && !!all.partial && o.newLegacySession,
  };
}

/** Recipients of a presence broadcast, when the caller already loaded them. */
export interface PresenceAudience {
  guildIds: bigint[];
  dmChannelIds: bigint[];
  friendIds: bigint[];
}

export interface RecomputeOptions {
  /** 'change' (default): broadcast only when the effective status changed.
   *  'always': also re-broadcast an unchanged one — every connect does this
   *  to heal peers' drifted views, and a status PATCH to confirm it. */
  broadcast?: 'change' | 'always';
  audience?: PresenceAudience;
  /** The recompute follows a server going away (the boot sweep, the
   *  leader's sweep of a dead replica), not the user's devices leaving: an
   *  old app connected through it will reconnect, still auto-idle, so
   *  neither nobody connected nor no old client about ends its automatic
   *  away — a re-check does, later (recheckAfterServerLossMs). */
  afterServerLoss?: boolean;
  /** The re-check after a server went away (recheckAutoIdleLater): no
   *  pre-update client that could have set an automatic away is back, so it
   *  ends even with nothing else in use. */
  recheck?: boolean;
  /** A pre-update client that may have set an automatic away just started a
   *  new session: IDENTIFY, not after a RESUME refused on the same socket (an
   *  old app launched or signed in — its automatic reconnects RESUME). Ends
   *  an automatic away — see recomputeNow. */
  legacyIdentified?: boolean;
}

const KEY_PREFIX = 'zekktris:presence:u:';
/** An entry not refreshed for this long belongs to a dead replica. Three
 *  missed heartbeats, so one slow heartbeat or Redis blip never counts. */
export const PRESENCE_STALE_MS = 45_000;
/** How often each replica republishes its summaries. */
export const PRESENCE_HEARTBEAT_MS = 15_000;
/** How often the leader looks for users stranded by a dead replica. */
export const PRESENCE_SWEEP_MS = 30_000;
/** Read-compute-write rounds before a recompute gives up: CAS retries plus,
 *  in cluster mode, the re-validation round after each write. */
const MAX_ATTEMPTS = 4;
const SWEEP_PAGE = 500;
const SWEEP_CONCURRENCY = 8;

const keyFor = (userId: bigint): string => KEY_PREFIX + userId.toString();

/**
 * One replica's contribution to a user's presence (the Redis entry, plus `t`):
 * the numbers of PresenceSummary, `l` live, `a` active, `w` away, `h` held, `r`
 * reported, `g` legacy. `g` counts such clients on this replica live or still
 * in their resume window (a detached ghost). It rides on a live or held tally;
 * a replica with only a ghost publishes nothing, except the {l: 0, g} entry
 * withdraw() leaves on a graceful stop.
 */
export interface Tally {
  l: number;
  a: number;
  w: number;
  h: number;
  r: number;
  g: number;
}

interface ClusterEntry extends Tally {
  t: number;
}

const EMPTY_TALLY: Tally = { l: 0, a: 0, w: 0, h: 0, r: 0, g: 0 };

export function parseEntry(raw: string): ClusterEntry | null {
  try {
    const e = JSON.parse(raw) as Partial<ClusterEntry>;
    if (typeof e.l !== 'number' || typeof e.a !== 'number' || typeof e.t !== 'number') return null;
    // The others are absent when 0.
    const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
    return { l: e.l, a: e.a, w: num(e.w), h: num(e.h), r: num(e.r), g: num(e.g), t: e.t };
  } catch {
    return null;
  }
}

export function serializeEntry(t: Tally, now: number): string {
  return JSON.stringify({
    l: t.l,
    a: t.a,
    ...(t.w > 0 ? { w: t.w } : {}),
    ...(t.h > 0 ? { h: t.h } : {}),
    ...(t.r > 0 ? { r: t.r } : {}),
    ...(t.g > 0 ? { g: t.g } : {}),
    t: now,
  });
}

/** Whether one of them keeps the user from reading offline. */
const isThere = (t: Tally): boolean => t.a > 0 || t.w > 0;

const summaryOf = (t: Tally): PresenceSummary => ({
  live: t.l,
  active: t.a,
  away: t.w,
  held: t.h,
  reported: t.r,
  legacy: t.g,
});

/** A device that has closed, and counts on for a while. */
export interface ClosedDevice {
  activity: Activity;
  /** It counts during an automatic away (PresenceSummary.reported). */
  reported: boolean;
}

/** Restricts a sweep / boot reset to these users (tests share a database). */
export interface PresenceScope {
  userIds: bigint[];
}

/** 'invisible' is private: everyone else sees plain 'offline'. The user's own
 *  clients know the difference from their chosenStatus. */
function toOthers(status: EffectiveStatus): Exclude<EffectiveStatus, 'invisible'> {
  return status === 'invisible' ? 'offline' : status;
}

/** The user's own devices are always told (see broadcast). */
const ONLY_SELF: PresenceAudience = { guildIds: [], dmChannelIds: [], friendIds: [] };

export interface PresenceEngineOptions {
  source: PresenceSource;
  /** Null = single replica: the source is the whole truth. */
  redis: Redis | null;
  instanceId: string;
  staleMs?: number;
  /** Default RESUME_WINDOW_MS — see PresenceEngine.bootGraceMs. */
  bootGraceMs?: number;
  /** Default RESUME_WINDOW_MS — see PresenceEngine.recheckAfterServerLossMs. */
  recheckAfterServerLossMs?: number;
  /** False when the external gateway holds everyone's connections: then this
   *  process's own view is no evidence of anyone being away. Default true. */
  holdsConnections?: boolean;
}

export class PresenceEngine {
  private readonly source: PresenceSource;
  private readonly redis: Redis | null;
  private readonly instanceId: string;
  private readonly staleMs: number;
  private readonly holdsConnections: boolean;
  /** Per-user tail of the recompute chain (in-process serialization). */
  private readonly chains = new Map<bigint, Promise<unknown>>();
  /** Devices that have closed and count on as they were, each with the timer
   *  that ends this (countOn). */
  private readonly closed = new Map<bigint, Map<ClosedDevice, ReturnType<typeof setTimeout>>>();
  /** Users whose last live connection closed and who may be in a call: until
   *  that is decided (the gateway's voice-eviction window) their entry says
   *  that they have left. It counts for nothing in the status. */
  private readonly leavers = new Set<bigint>();
  /** Users for whom a pre-update client started a new session while Redis
   *  was failing: the automatic away it ends waits for a full view. */
  private readonly pendingLegacyIdentify = new Set<bigint>();
  private readonly startedAt = Date.now();
  /**
   * For this long after this process starts, "no pre-update device about"
   * doesn't end an automatic away: after a restart the old apps are still
   * reconnecting (still auto-idle), and an updated device may get back
   * first. Mutable as a test seam (attachGateway's presenceBootGraceMs).
   */
  bootGraceMs: number;
  /**
   * How long after a server went away (boot reset, sweep) an automatic away
   * kept through it is checked again, without the afterServerLoss pass: by
   * then an old app still running has reconnected, and one that hasn't was
   * killed meanwhile — the away then ends as usual (its next launch reads
   * Online, not an Away it thinks the user picked). Mutable as a test seam.
   */
  recheckAfterServerLossMs: number;
  /** Pending re-checks (see recheckAfterServerLossMs), one per user. */
  private readonly autoIdleRechecks = new Map<bigint, ReturnType<typeof setTimeout>>();
  /** Users this replica has a field for in Redis (so it can delete them). */
  private readonly published = new Set<bigint>();
  /** Users whose last recompute here fell back to this replica's own view
   *  (Redis failing): recomputed again by the next heartbeat that reaches
   *  Redis, since that view may have missed other replicas' devices. */
  private readonly degraded = new Set<bigint>();
  private lastRedisWarnAt = 0;

  constructor(opts: PresenceEngineOptions) {
    this.source = opts.source;
    this.redis = opts.redis;
    this.instanceId = opts.instanceId;
    this.staleMs = opts.staleMs ?? PRESENCE_STALE_MS;
    this.holdsConnections = opts.holdsConnections ?? true;
    this.bootGraceMs = opts.bootGraceMs ?? RESUME_WINDOW_MS;
    this.recheckAfterServerLossMs = opts.recheckAfterServerLossMs ?? RESUME_WINDOW_MS;
  }

  /** Whether summaries are aggregated across replicas through Redis. */
  get clustered(): boolean {
    return this.redis !== null;
  }

  /**
   * Resolves once the Redis client can take commands, or after `timeoutMs`
   * (callers then run into the usual failure handling). Without an offline
   * queue it REJECTS anything issued before it has connected, and the boot
   * reset runs right after the client is created.
   */
  async whenReady(timeoutMs = 5000): Promise<void> {
    const r = this.redis;
    if (!r || r.status === 'ready') return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        r.off('ready', done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      r.once('ready', done);
    });
  }

  // ── Devices that close ───────────────────────────────────────────────────

  /** A device has closed. It counts as it was for `ms` more; then the status
   *  is worked out again. */
  countOn(userId: bigint, device: ClosedDevice, ms: number): void {
    const theirs = this.closed.get(userId) ?? new Map<ClosedDevice, ReturnType<typeof setTimeout>>();
    this.closed.set(userId, theirs);
    const timer = setTimeout(() => {
      theirs.delete(device);
      if (theirs.size === 0) this.closed.delete(userId);
      void this.recompute(userId);
    }, ms);
    (timer as { unref?: () => void }).unref?.();
    theirs.set(device, timer);
  }

  /** Forget them: the gateway is detached. */
  forgetClosed(): void {
    for (const theirs of this.closed.values()) for (const timer of theirs.values()) clearTimeout(timer);
    this.closed.clear();
  }

  /** Their last connection here has closed. */
  left(userId: bigint): void {
    this.leavers.add(userId);
  }

  /** They are back, or it is decided what becomes of their call. */
  release(userId: bigint): void {
    this.leavers.delete(userId);
  }

  /** This replica's contribution. */
  private localTally(userId: bigint): Tally {
    const s = this.source.presenceSummary(userId);
    const t: Tally = {
      l: s.live,
      a: s.active,
      w: s.away ?? 0,
      h: 0,
      r: s.reported ?? 0,
      // Also counts a pre-update device's resume-window ghost.
      g: s.legacy ?? 0,
    };
    for (const { activity, reported } of this.closed.get(userId)?.keys() ?? []) {
      t.l++;
      if (activity === 'active') t.a++;
      if (activity === 'active' && reported) t.r++;
      if (activity === 'away') t.w++;
    }
    if (t.l > 0) return t;
    return this.leavers.has(userId) ? { ...t, l: 1, h: 1 } : t;
  }

  /** This replica's view of the user. */
  localSummary(userId: bigint): PresenceSummary {
    return summaryOf(this.localTally(userId));
  }

  // ── Recompute ────────────────────────────────────────────────────────────

  /**
   * Recompute the user's effective status, write it if it changed, and
   * broadcast. Resolves to the effective status, or null if it could not be
   * determined (user gone, persistent CAS conflict, DB error — logged).
   * Never rejects: presence is soft state and must not break a gateway or
   * REST path.
   */
  recompute(userId: bigint, opts: RecomputeOptions = {}): Promise<EffectiveStatus | null> {
    const prev = this.chains.get(userId) ?? Promise.resolve();
    const run = prev.then(() => this.recomputeNow(userId, opts));
    this.chains.set(userId, run);
    void run.then(() => {
      if (this.chains.get(userId) === run) this.chains.delete(userId);
    });
    return run;
  }

  private async recomputeNow(
    userId: bigint,
    opts: RecomputeOptions,
  ): Promise<EffectiveStatus | null> {
    try {
      /** What this call last wrote (and broadcast), if anything. */
      let wrote: EffectiveStatus | null = null;
      // A pre-update app's new session, now or seen while Redis was failing.
      const newLegacySession =
        opts.legacyIdentified === true || this.pendingLegacyIdentify.has(userId);
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const summary = await this.clusterSummary(userId);
        const [row] = await db
          .select({
            status: schema.users.status,
            chosenStatus: schema.users.chosenStatus,
            chosenStatusAuto: schema.users.chosenStatusAuto,
          })
          .from(schema.users)
          .where(eq(schema.users.id, userId))
          .limit(1);
        if (!row) return null;
        // Redis is away, and our own view is empty because the external
        // gateway holds the connections: that says nothing about whether the
        // user is there. The gateway corrects the row when it sees the new
        // pick. Only Invisible is so whatever is connected.
        if (summary.partial && !this.holdsConnections && row.chosenStatus !== 'invisible') {
          return row.status;
        }
        const decision = decide(row, summary, {
          afterServerLoss: opts.afterServerLoss === true,
          recheck: opts.recheck === true,
          newLegacySession,
          settledIn: Date.now() - this.startedAt >= this.bootGraceMs,
        });
        if (decision.remember) this.pendingLegacyIdentify.add(userId);
        else this.pendingLegacyIdentify.delete(userId);
        if (decision.lookAgain) this.recheckAutoIdleLater(userId);
        const { status: next, chosenStatus: chosen, chosenStatusAuto } = decision.row;
        const resetAutoIdle = chosen !== row.chosenStatus;
        const changed = next !== row.status;
        // Nobody else is told "offline" again about someone who reads offline
        // already. Said at every connect, it told whoever watches that an
        // invisible person has just opened the app.
        const audience =
          toOthers(next) === 'offline' && toOthers(row.status) === 'offline' ? ONLY_SELF : opts.audience;
        if (!changed && !resetAutoIdle) {
          if (opts.broadcast === 'always' && wrote === null) {
            await this.broadcast(userId, next, shownChosenStatus(chosen, chosenStatusAuto), audience);
          }
          return next;
        }
        // Compare-and-set on exactly what we read: if another recompute (or a
        // chosen-status PATCH) got in between, this matches nothing and we
        // start over from fresh inputs instead of overwriting newer truth.
        const updated = await db
          .update(schema.users)
          .set({
            status: next,
            ...(resetAutoIdle && { chosenStatus: chosen, chosenStatusAuto: false }),
            ...(decision.cameOrWent && { lastSeenAt: new Date() }),
          })
          .where(
            and(
              eq(schema.users.id, userId),
              eq(schema.users.status, row.status),
              eq(schema.users.chosenStatus, row.chosenStatus),
              eq(schema.users.chosenStatusAuto, row.chosenStatusAuto),
            ),
          )
          .returning({ id: schema.users.id });
        if (updated.length === 0) continue;
        // Only the chosen status changed (an automatic away ended): others
        // see nothing new and the user's updated clients were already shown
        // 'online' as the pick, so no frame unless asked.
        if (changed || opts.broadcast === 'always') {
          await this.broadcast(userId, next, shownChosenStatus(chosen, chosenStatusAuto), audience);
        }
        // One replica: recomputes are serialized here and every input change
        // queues one of its own, so what we read is what we wrote against.
        if (!this.clustered) return next;
        // Cluster: re-validate against a snapshot taken AFTER the write (next
        // round). Another replica may have written between our snapshot and
        // our compare-and-set from newer inputs; if so this round sees them
        // and writes the status they give.
        wrote = next;
      }
      log.warn('presence: recompute did not settle', { userId: userId.toString() });
      return wrote;
    } catch (err) {
      log.warn('presence: recompute failed', {
        userId: userId.toString(),
        err: (err as Error).message,
      });
      return null;
    }
  }

  /** `chosen`: the pick as updated clients are shown it (shownChosenStatus). */
  private async broadcast(
    userId: bigint,
    status: EffectiveStatus,
    chosen: ChosenStatus,
    audience?: PresenceAudience,
  ): Promise<void> {
    let a = audience;
    if (!a) {
      const [memberRows, dmRows, friendIds] = await Promise.all([
        db
          .select({ guildId: schema.guildMembers.guildId })
          .from(schema.guildMembers)
          .where(eq(schema.guildMembers.userId, userId)),
        db
          .select({ channelId: schema.dmRecipients.channelId })
          .from(schema.dmRecipients)
          .where(eq(schema.dmRecipients.userId, userId)),
        listAcceptedFriendIds(userId),
      ]);
      a = {
        guildIds: memberRows.map((r) => r.guildId),
        dmChannelIds: dmRows.map((r) => r.channelId),
        friendIds,
      };
    }
    dispatch.presenceUpdate({
      userId,
      status: toOthers(status),
      guildIds: a.guildIds,
      dmChannelIds: a.dmChannelIds,
      // Friends (who may share no guild/DM) + the user's OWN connections, so
      // each of their devices shows their current effective dot…
      userIds: a.friendIds.includes(userId) ? a.friendIds : [...a.friendIds, userId],
      // …and, on their frame only, what they picked: a pick made on one
      // device (Invisible arrives as plain 'offline') reaches the pickers of
      // the others.
      self: { userId, chosenStatus: chosen },
    });
  }

  /** Check a kept automatic away again once the reconnect window is over
   *  (see recheckAfterServerLossMs). In memory only: a process that boots
   *  re-arms one for every standing automatic away (resetPresenceOnBoot). */
  recheckAutoIdleLater(userId: bigint): void {
    // A later server loss pushes it out: a full window after the latest.
    const pending = this.autoIdleRechecks.get(userId);
    if (pending) clearTimeout(pending);
    const t = setTimeout(() => {
      this.autoIdleRechecks.delete(userId);
      void this.recompute(userId, { recheck: true });
    }, this.recheckAfterServerLossMs);
    (t as { unref?: () => void }).unref?.();
    this.autoIdleRechecks.set(userId, t);
  }

  // ── Cluster aggregation ──────────────────────────────────────────────────

  /**
   * The user's summary across every replica: publish ours, read everyone's,
   * sum the fresh ones. Single replica, or Redis failing: ours alone.
   */
  async clusterSummary(userId: bigint): Promise<PresenceSummary> {
    const local = this.localTally(userId);
    const r = this.redis;
    if (!r) return summaryOf(local);
    try {
      const key = keyFor(userId);
      const now = Date.now();
      const tx = r.multi();
      if (local.l > 0) {
        tx.hset(key, this.instanceId, serializeEntry(local, now));
        tx.pexpire(key, this.staleMs * 2);
      } else {
        tx.hdel(key, this.instanceId);
      }
      tx.hgetall(key);
      const res = await tx.exec();
      if (!res) throw new Error('transaction aborted');
      for (const [err] of res) if (err) throw err;
      if (local.l > 0) this.published.add(userId);
      else this.published.delete(userId);
      this.degraded.delete(userId);
      const all = res[res.length - 1]![1] as Record<string, string>;
      const total = { ...local };
      for (const [field, raw] of Object.entries(all)) {
        if (field === this.instanceId) continue;
        const e = parseEntry(raw);
        if (!e || now - e.t > this.staleMs) continue;
        total.l += e.l;
        total.a += e.a;
        total.w += e.w;
        total.h += e.h;
        total.r += e.r;
        total.g += e.g;
      }
      return summaryOf(total);
    } catch (err) {
      this.warnRedis(err);
      this.degraded.add(userId);
      return { ...summaryOf(local), partial: true };
    }
  }

  /** Close the Redis client (shutdown). */
  async closeRedis(): Promise<void> {
    try {
      await this.redis?.quit();
    } catch {
      // closing anyway
    }
  }

  private warnRedis(err: unknown): void {
    const now = Date.now();
    if (now - this.lastRedisWarnAt < 60_000) return;
    this.lastRedisWarnAt = now;
    log.warn('presence: redis unavailable, using this replica only', {
      err: (err as Error)?.message ?? String(err),
    });
  }

  /**
   * Heartbeat (every replica, cluster mode): refresh this replica's entry for
   * every user it holds so it doesn't go stale, drop entries for users it no
   * longer holds, and heal what other replicas may have computed without
   * this one's devices:
   *   - users whose entry had gone missing (the HSET created the field) —
   *     e.g. this replica couldn't reach Redis long enough for the leader's
   *     sweep to drop it as stale and recompute them without it;
   *   - users whose last recompute here ran on this replica's view alone
   *     because Redis was failing;
   *   - users with a device in use or away here whose row reads 'offline' (e.g.
   *     offlined by the blanket boot reset of a node running without
   *     REDIS_URL) — only when this beat reached Redis. A replica cut off from Redis (but not from
   *     Postgres) can't publish its entries, so the leader's sweep rightly
   *     reads its users as gone and offlines them; healing them back from
   *     this replica's own view would be undone by the next sweep, flapping
   *     every member's dot offline/online for as long as the partition
   *     lasts. They stay offline until a beat reaches Redis again, and that
   *     beat's HSET re-creates the swept field, which heals them above.
   */
  async heartbeat(): Promise<void> {
    const r = this.redis;
    if (!r) return;
    const users = [...new Set([...this.source.liveUserIds(), ...this.closed.keys(), ...this.leavers])];
    const heal = new Set<bigint>();
    const now = Date.now();
    let redisOk = false;
    try {
      const p = r.pipeline();
      for (const userId of users) {
        const key = keyFor(userId);
        p.hset(key, this.instanceId, serializeEntry(this.localTally(userId), now));
        p.pexpire(key, this.staleMs * 2);
      }
      const userSet = new Set(users);
      const gone = [...this.published].filter((u) => !userSet.has(u));
      for (const userId of gone) p.hdel(keyFor(userId), this.instanceId);
      if (users.length > 0 || gone.length > 0) {
        const res = (await p.exec()) ?? [];
        for (const [err] of res) if (err) throw err;
        // HSET replies with the number of fields it CREATED (1 = was missing).
        users.forEach((userId, i) => {
          if (res[i * 2]?.[1] === 1) heal.add(userId);
        });
      }
      for (const userId of gone) this.published.delete(userId);
      for (const userId of users) this.published.add(userId);
      for (const userId of this.degraded) heal.add(userId);
      this.degraded.clear();
      redisOk = true;
    } catch (err) {
      this.warnRedis(err);
    }
    if (heal.size > 0) {
      await runBounded(
        [...heal].map((userId) => async () => {
          await this.recompute(userId);
        }),
        SWEEP_CONCURRENCY,
      );
    }

    // Heal rows read as offline (one indexed read per 1000 users) — not
    // while this replica is cut off from Redis (see above).
    if (!redisOk) return;
    const ids = [...this.source.liveUserIds()].filter((id) => isThere(this.localTally(id)));
    for (let i = 0; i < ids.length; i += 1000) {
      const chunk = ids.slice(i, i + 1000);
      try {
        const rows = await db
          .select({ id: schema.users.id })
          .from(schema.users)
          .where(and(inArray(schema.users.id, chunk), eq(schema.users.status, 'offline')));
        await runBounded(
          rows.map((row) => async () => {
            await this.recompute(row.id);
          }),
          SWEEP_CONCURRENCY,
        );
      } catch (err) {
        log.warn('presence: heartbeat heal failed', { err: (err as Error).message });
      }
    }
  }

  /**
   * Graceful shutdown: delete this replica's entries, so the next boot (or
   * another replica's sweep) doesn't count this process's users for the
   * staleness window after they're gone — bar an {l: 0, g} entry for
   * pre-update clients that could have set an automatic away, which are only
   * reconnecting (below). Best-effort. A crash skips this; its entries then
   * simply age out.
   */
  async withdraw(): Promise<void> {
    const r = this.redis;
    if (!r) return;
    const users = new Set<bigint>([
      ...this.published,
      ...this.source.liveUserIds(),
      ...this.closed.keys(),
      ...this.leavers,
    ]);
    if (users.size === 0) return;
    try {
      // An entry that counted pre-update devices that could have set an
      // automatic away (g) becomes an entry for those alone ({l: 0, g}):
      // they're only reconnecting, maybe to another replica, and must not
      // read as gone to it meanwhile (see recomputeNow). It ages out like
      // any entry. The sockets are already closed here, so the entries as
      // last published are what's left to go on.
      const ids = [...users];
      const read = r.pipeline();
      for (const userId of ids) read.hget(keyFor(userId), this.instanceId);
      const res = (await read.exec()) ?? [];
      const now = Date.now();
      const p = r.pipeline();
      ids.forEach((userId, i) => {
        const raw = res[i]?.[1];
        const e = typeof raw === 'string' ? parseEntry(raw) : null;
        if (e && e.g > 0) {
          p.hset(keyFor(userId), this.instanceId, serializeEntry({ ...EMPTY_TALLY, g: e.g }, now));
        } else {
          p.hdel(keyFor(userId), this.instanceId);
        }
      });
      await p.exec();
      this.published.clear();
    } catch (err) {
      this.warnRedis(err);
    }
  }

  /**
   * Find users shown present (online / idle / dnd) whose Redis entries have no
   * device in use or away, or are partly stale — their replica died — and
   * recompute them. Drops
   * the stale fields first, so the recompute (and later sweeps) ignore them.
   * Run by the leader on an interval, and by every replica once at boot.
   * Throws when Redis is unreachable (the boot path then falls back).
   * `scope` limits it to some users (tests sharing a database).
   */
  async sweep(scope?: PresenceScope): Promise<number> {
    const r = this.redis;
    if (!r) return 0;
    let recomputed = 0;
    let after = 0n;
    for (;;) {
      const page = await db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(
          and(
            inArray(schema.users.status, ['online', 'idle', 'dnd']),
            gt(schema.users.id, after),
            scope ? inArray(schema.users.id, scope.userIds) : undefined,
          ),
        )
        .orderBy(asc(schema.users.id))
        .limit(SWEEP_PAGE);
      if (page.length === 0) break;
      after = page[page.length - 1]!.id;

      const p = r.pipeline();
      for (const { id } of page) p.hgetall(keyFor(id));
      const res = await p.exec();
      if (!res) throw new Error('pipeline aborted');
      const now = Date.now();
      const stale = r.pipeline();
      let staleCount = 0;
      const toRecompute: bigint[] = [];
      page.forEach(({ id }, i) => {
        const [err, value] = res[i]!;
        if (err) throw err;
        let fresh = 0;
        let hasStale = false;
        for (const [field, raw] of Object.entries(value as Record<string, string>)) {
          const e = parseEntry(raw);
          if (e && now - e.t <= this.staleMs) {
            if (isThere(e)) fresh++;
            continue;
          }
          hasStale = true;
          stale.hdel(keyFor(id), field);
          staleCount++;
        }
        if (fresh === 0 || hasStale) toRecompute.push(id);
      });
      if (staleCount > 0) await stale.exec();
      await runBounded(
        toRecompute.map((id) => async () => {
          await this.recompute(id, { afterServerLoss: true });
        }),
        SWEEP_CONCURRENCY,
      );
      recomputed += toRecompute.length;
      if (page.length < SWEEP_PAGE) break;
    }
    return recomputed;
  }
}

// ── Process singleton ──────────────────────────────────────────────────────

let engine: PresenceEngine | null = null;

/** The engine the gateway and routes use: this process's registry, plus Redis
 *  aggregation when REDIS_URL is set. */
export function presence(): PresenceEngine {
  if (engine) return engine;
  let client: Redis | null = null;
  if (env.REDIS_URL) {
    // Same posture as the session blacklist / cluster leases: no offline
    // queue and a hard command timeout, so an outage makes commands REJECT
    // (→ this replica's own view) instead of hanging a gateway path.
    client = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      commandTimeout: 2000,
      lazyConnect: false,
    });
    client.on('error', () => {});
  }
  engine = new PresenceEngine({
    source: registry,
    redis: client,
    instanceId: clusterInstanceId(),
    holdsConnections: env.GATEWAY === 'node',
  });
  return engine;
}

/** Shutdown hook (index.ts): withdraw this replica's Redis entries and close
 *  the client. No-op if the engine was never created or has no Redis. */
export async function shutdownPresence(): Promise<void> {
  const eng = engine;
  if (!eng) return;
  await eng.withdraw();
  await eng.closeRedis();
}

/**
 * Boot-time reset. Presence is persisted on users.status, and a process that
 * died never ran its close hooks, so rows still assert "present" for users
 * with no connection.
 *
 * Single replica: there are no connections at boot by definition, so every
 * online / idle / dnd row is stale — reset them all to 'offline' ('invisible'
 * is preserved: it already reads as offline and is the user's choice). A
 * pre-update client's automatic away (users.chosenStatusAuto) is kept: its
 * old app is only reconnecting, still auto-idle (see afterServerLoss); it's
 * checked again once the reconnect window is over.
 *
 * Cluster: users connected to OTHER replicas are live; a blanket reset would
 * offline them. Run the sweep instead (it only touches users without a fresh
 * entry). If Redis can't be reached, reset nothing: a blanket reset would
 * offline users on the other replicas, and their heartbeats can't heal them
 * while Redis is down (a beat that can't reach Redis must not heal — see
 * heartbeat). Rows left by a dead replica stay until Redis is back, when the
 * leader's sweep (every SWEEP_INTERVAL) offlines them.
 */
export async function resetPresenceOnBoot(
  eng: PresenceEngine = presence(),
  scope?: PresenceScope,
): Promise<void> {
  if (eng.clustered) {
    try {
      await eng.whenReady();
      const n = await eng.sweep(scope);
      if (n > 0) log.info('gateway: reset stale presence on boot', { count: n, mode: 'cluster' });
      await recheckStandingAutoAways(eng, scope);
      return;
    } catch (err) {
      log.warn('gateway: cluster presence reset skipped (Redis unreachable); the sweep will catch up', {
        err: (err as Error).message,
      });
      return;
    }
  }
  // A pre-update client's automatic away (users.chosenStatusAuto) stands: the
  // old app is only reconnecting to the restarted server, still auto-idle
  // (see afterServerLoss).
  const reset = await db
    .update(schema.users)
    .set({ status: 'offline' })
    .where(
      and(
        inArray(schema.users.status, ['online', 'idle', 'dnd']),
        scope ? inArray(schema.users.id, scope.userIds) : undefined,
      ),
    )
    .returning({ id: schema.users.id });
  if (reset.length > 0) {
    log.info('gateway: reset stale presence on boot', { count: reset.length });
  }
  await recheckStandingAutoAways(eng, scope);
}

/** Arm the re-check (recheckAutoIdleLater) for every standing automatic
 *  away: re-checks live in memory, so one a previous process armed — even
 *  for a row that already reads offline — died with it. The flag only
 *  exists while pre-update apps are around. */
async function recheckStandingAutoAways(eng: PresenceEngine, scope?: PresenceScope): Promise<void> {
  try {
    const rows = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(
        and(
          eq(schema.users.chosenStatusAuto, true),
          scope ? inArray(schema.users.id, scope.userIds) : undefined,
        ),
      );
    for (const r of rows) eng.recheckAutoIdleLater(r.id);
  } catch (err) {
    log.warn('presence: re-arming automatic-away re-checks failed', {
      err: (err as Error).message,
    });
  }
}
