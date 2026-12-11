/**
 * Pending pokes
 * -------------
 * A poke you got and haven't answered. It used to leave a trace only while
 * the app happened to be connected — a toast, and a pill on the DM row that
 * opening the DM cleared — so a poke that landed while you were away left
 * nothing at all, and opening the conversation counted as answering it.
 *
 * Servers with READY `features.poke_state` keep the state for us:
 *   - each 1:1 DM on the DM list may carry `pendingPoke`: the newest poke you
 *     got there in the last 72 hours that you haven't answered;
 *   - a live POKE carries its `id` and `created_at`, so it can be told apart
 *     from one we already hold;
 *   - POKE_STATE (to your own devices only) says what is pending on a DM now,
 *     as it is seen, answered (poked back, a message sent there) or dismissed.
 * Opening the DM only marks it seen (GET /channels/:id/pokes); it stays
 * pending until answered or dismissed (POST …/pokes/dismiss).
 *
 * Older servers have none of that, so there the old rules stay: a poke lives
 * from its live event until you open the DM (AppState's POKE_LEGACY_CLEAR).
 *
 * Pure functions over the map AppState holds (DM channel id → PendingPoke),
 * so the rules are testable without a provider (test/pendingPokes.test.ts).
 * iOS keeps the same map (AppStore.pendingPokes) and Android likewise.
 */

import type {
  Channel,
  Message,
  PendingPoke,
  PokeEventPayload,
  PokeStatePayload,
  PublicUser,
} from '@zekktris/client';
import { POKE_VARIANTS, type PokeType } from './poke';

/** DM channel id → that DM's pending poke. */
export type PendingPokes = Readonly<Record<string, PendingPoke>>;

/** How long the server keeps an unanswered poke pending (api
 *  services/pokes.ts POKE_PENDING_HOURS). A session left open that long
 *  stops showing it too. */
export const POKE_PENDING_MS = 72 * 60 * 60 * 1000;

/** The most pokes one DM's pending poke stands for: the server keeps the
 *  newest 6 per DM and recipient. */
const MAX_COUNT = 6;

const SNOWFLAKE = /^\d+$/;

/** Is poke id `a` newer than `b`? Snowflakes are time-ordered, compared as
 *  numbers (they can differ in length). A poke from a server older than
 *  features.poke_state has no id (''), and can't be ordered: false. */
export function isNewerPokeId(a: string, b: string): boolean {
  if (!SNOWFLAKE.test(a) || !SNOWFLAKE.test(b)) return false;
  return BigInt(a) > BigInt(b);
}

function samePending(a: PendingPoke, b: PendingPoke): boolean {
  return (
    a.id === b.id &&
    a.pokeType === b.pokeType &&
    a.emoji === b.emoji &&
    a.initiatorId === b.initiatorId &&
    a.createdAt === b.createdAt &&
    a.count === b.count &&
    a.seen === b.seen
  );
}

function without(current: PendingPokes, channelId: string): PendingPokes {
  if (!(channelId in current)) return current;
  const next = { ...current };
  delete next[channelId];
  return next;
}

/** The emoji for a poke type, for a payload that somehow lacks its own. */
function emojiFor(pokeType: string): string {
  return POKE_VARIANTS[pokeType as PokeType]?.emoji ?? POKE_VARIANTS.poke.emoji;
}

/** "poked you", "sent you a heart", … (an unknown type reads as a poke). */
export function pokeVerb(pokeType: string): string {
  return (POKE_VARIANTS[pokeType as PokeType] ?? POKE_VARIANTS.poke).verb;
}

/** A REST `pendingPoke` this app can use, or null. */
function validPending(p: unknown): PendingPoke | null {
  if (!p || typeof p !== 'object') return null;
  const v = p as Partial<PendingPoke>;
  if (
    typeof v.id !== 'string' ||
    typeof v.initiatorId !== 'string' ||
    typeof v.pokeType !== 'string'
  ) {
    return null;
  }
  return {
    id: v.id,
    pokeType: v.pokeType,
    emoji: typeof v.emoji === 'string' && v.emoji ? v.emoji : emojiFor(v.pokeType),
    initiatorId: v.initiatorId,
    createdAt: typeof v.createdAt === 'string' ? v.createdAt : new Date(0).toISOString(),
    count:
      typeof v.count === 'number' && v.count > 0 ? Math.min(MAX_COUNT, Math.floor(v.count)) : 1,
    seen: v.seen === true,
  };
}

/**
 * Fold a fresh DM list into what we hold.
 *
 * With the feature on (READY's flag, or simply any DM in the list carrying a
 * `pendingPoke`), the list is the truth: it replaces what we hold — except on
 * the DMs in `keep`, whose pending poke moved while the list was being
 * fetched (a live POKE or POKE_STATE, or one of our own answers). The list is
 * older than those, so they keep what the event said.
 *
 * Without it, the list knows nothing about pokes: what this session holds
 * stays, minus DMs that are no longer on the list.
 */
export function mergeDmListPokes(
  current: PendingPokes,
  channels: readonly Channel[],
  keep: ReadonlySet<string>,
  featureOn: boolean,
): PendingPokes {
  const listed = new Set<string>();
  const fromList: Record<string, PendingPoke> = {};
  let anyListed = false;
  for (const c of channels) {
    listed.add(c.id);
    if (c.type !== 'dm' || c.pendingPoke === undefined) continue;
    const p = validPending(c.pendingPoke);
    if (!p) continue;
    fromList[c.id] = p;
    anyListed = true;
  }
  const next: Record<string, PendingPoke> = {};
  if (featureOn || anyListed) {
    Object.assign(next, fromList);
    for (const cid of keep) {
      if (!listed.has(cid)) continue;
      const held = current[cid];
      if (held) next[cid] = held;
      else delete next[cid];
    }
  } else {
    for (const [cid, p] of Object.entries(current)) {
      if (listed.has(cid)) next[cid] = p;
    }
  }
  // Nothing changed: keep the same object, so nothing re-renders.
  const before = Object.keys(current);
  const after = Object.keys(next);
  if (
    before.length === after.length &&
    after.every((cid) => current[cid] && samePending(current[cid]!, next[cid]!))
  ) {
    return current;
  }
  return next;
}

/**
 * A poke someone sent us (never our own — AppState answers ours with
 * POKE_PENDING_REMOVE). It becomes the DM's pending poke, unseen. The same
 * poke again (a replay after a reconnect) or an older one arriving late
 * changes nothing. An older server's poke has no id or time: it is stamped
 * with when it arrived.
 */
export function withPokeEvent(
  current: PendingPokes,
  d: PokeEventPayload,
  receivedAtMs: number,
): PendingPokes {
  const cid = d.channel_id;
  const prev = current[cid];
  const id = typeof d.id === 'string' ? d.id : '';
  if (prev && id) {
    if (prev.id === id) return current;
    if (isNewerPokeId(prev.id, id)) return current;
  }
  const at = typeof d.created_at === 'string' ? Date.parse(d.created_at) : NaN;
  const createdAt = Number.isFinite(at)
    ? new Date(at).toISOString()
    : new Date(receivedAtMs).toISOString();
  return {
    ...current,
    [cid]: {
      id,
      pokeType: d.poke_type,
      emoji: typeof d.emoji === 'string' && d.emoji ? d.emoji : emojiFor(d.poke_type),
      initiatorId: d.initiator_id,
      createdAt,
      count: prev ? Math.min(MAX_COUNT, prev.count + 1) : 1,
      seen: false,
    },
  };
}

/**
 * POKE_STATE: what is pending on the DM now, as the server read it. Null =
 * answered or dismissed. A report naming an OLDER poke than one we already
 * hold was read before that poke was stored — the newer one stands.
 */
export function withPokeState(current: PendingPokes, d: PokeStatePayload): PendingPokes {
  const cid = d.channel_id;
  const prev = current[cid];
  if (!d.pending) return without(current, cid);
  const w = d.pending;
  const next = validPending({
    id: w.id,
    pokeType: w.poke_type,
    emoji: w.emoji,
    initiatorId: w.initiator_id,
    createdAt: w.created_at,
    count: w.count,
    seen: w.seen,
  });
  if (!next) return current;
  if (prev && isNewerPokeId(prev.id, next.id)) return current;
  if (prev && samePending(prev, next)) return current;
  return { ...current, [cid]: next };
}

/** The DM's pending poke has been looked at (it stays pending). */
export function withPokeSeen(current: PendingPokes, channelId: string): PendingPokes {
  const p = current[channelId];
  if (!p || p.seen) return current;
  return { ...current, [channelId]: { ...p, seen: true } };
}

/** Drop the DM's pending poke: answered, dismissed, or the DM is gone. */
export function withoutPoke(current: PendingPokes, channelId: string): PendingPokes {
  return without(current, channelId);
}

/**
 * A poke the server doesn't keep: it came as a live POKE with no id, which
 * only servers older than features.poke_state send. Such a poke lives by the
 * old rules — opening the DM clears it, and a dismiss is local — while one
 * with an id (from the DM list, POKE_STATE or a newer server's POKE) waits
 * for an answer and is dismissed on the server. Telling them apart by the
 * poke rather than by READY's flag keeps a kept poke safe in the moment
 * before READY lands (a page loaded straight into the DM).
 */
export function isLegacyPoke(p: PendingPoke | undefined): boolean {
  return !!p && p.id === '';
}

/**
 * Does our own new message answer the DM's pending poke? The server counts a
 * message sent there live — from the composer, a notification reply, a voice
 * note — but not a scheduled message firing (the author isn't there; it
 * comes with no nonce, which only a live send echoes) and not a notice the
 * server posts (a pet, the disappearing timer). A message older than the
 * poke can't have answered it.
 */
export function ownMessageAnswers(
  pending: PendingPoke | undefined,
  m: Pick<Message, 'id' | 'type' | 'nonce'>,
): boolean {
  if (!pending) return false;
  if (m.type !== 'default' && m.type !== 'reply') return false;
  if (!m.nonce) return false;
  if (SNOWFLAKE.test(pending.id) && SNOWFLAKE.test(m.id) && BigInt(m.id) < BigInt(pending.id)) {
    return false;
  }
  return true;
}

/** Compact age: "just now", "4m", "2h", "3d" (the poke history's style). */
export function pokeAge(createdAt: string, nowMs: number): string {
  const then = Date.parse(createdAt);
  if (!Number.isFinite(then)) return '';
  const s = Math.max(0, Math.floor((nowMs - then) / 1000));
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.max(1, Math.floor(s / 60))}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** Older than the server's pending window: no longer worth showing. */
export function pokeExpired(p: PendingPoke, nowMs: number): boolean {
  const then = Date.parse(p.createdAt);
  return Number.isFinite(then) && nowMs - then >= POKE_PENDING_MS;
}

/** One line of the pokes strip (and the Mentions inbox's Pokes section). */
export interface PokeRow {
  channelId: string;
  poke: PendingPoke;
  /** The person who poked, when the DM knows them. */
  user: PublicUser | null;
  /** Their name as you see it: your private DM nickname first. */
  name: string;
}

/**
 * The pokes worth putting in front of you, newest first: one per DM, only
 * DMs still on your list, none older than the pending window, and none in a
 * DM you muted — a muted DM keeps only the quiet pill on its row.
 */
export function pokeRows(
  pending: PendingPokes,
  dmChannels: readonly Channel[],
  isMuted: (channelId: string) => boolean,
  nicknames: Readonly<Record<string, string>>,
  nowMs: number,
): PokeRow[] {
  const byId = new Map(dmChannels.map((c) => [c.id, c] as const));
  const rows: PokeRow[] = [];
  for (const [cid, poke] of Object.entries(pending)) {
    const ch = byId.get(cid);
    if (!ch || isMuted(cid) || pokeExpired(poke, nowMs)) continue;
    const user =
      ch.recipients?.find((u) => u.id === poke.initiatorId) ?? ch.recipients?.[0] ?? null;
    const name =
      (user && nicknames[user.id]) || user?.displayName || user?.username || ch.name || 'Someone';
    rows.push({ channelId: cid, poke, user, name });
  }
  const time = (p: PendingPoke) => {
    const t = Date.parse(p.createdAt);
    return Number.isFinite(t) ? t : 0;
  };
  rows.sort((a, b) => {
    const d = time(b.poke) - time(a.poke);
    if (d !== 0) return d;
    if (isNewerPokeId(a.poke.id, b.poke.id)) return -1;
    if (isNewerPokeId(b.poke.id, a.poke.id)) return 1;
    return 0;
  });
  return rows;
}

/**
 * The badge on the Home (DMs) tile: the newest poke you haven't looked at
 * yet, outside muted DMs, as its emoji — or null for no badge. A primitive,
 * so a selector over it only re-renders the tile when the badge changes.
 */
export function unseenPokeEmoji(
  pending: PendingPokes,
  isMuted: (channelId: string) => boolean,
): string | null {
  let best: PendingPoke | null = null;
  let bestAt = -Infinity;
  for (const [cid, p] of Object.entries(pending)) {
    if (p.seen || isMuted(cid)) continue;
    const t = Date.parse(p.createdAt);
    const at = Number.isFinite(t) ? t : 0;
    if (!best || at > bestAt || (at === bestAt && isNewerPokeId(p.id, best.id))) {
      best = p;
      bestAt = at;
    }
  }
  return best ? best.emoji : null;
}
