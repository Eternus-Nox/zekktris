/**
 * Pokes — the pending-poke surfaces
 * ---------------------------------
 * A poke you got and haven't answered stays in front of you until you poke
 * back, send a message in that DM, or dismiss it (lib/pendingPokes, on
 * servers with features.poke_state; older ones keep a poke only until the DM
 * is opened, as before). This file holds the pieces that show it:
 *
 *   - PokesStrip: atop the DM list, above "Direct Messages". One row per DM
 *     with a pending poke, newest first — emoji · name · verb · age ·
 *     [poke back] · [×] — and more than two collapse behind "+N more".
 *   - PokeInboxSection: the same rows at the top of the Mentions inbox (its
 *     Clear all leaves them alone: a poke is answered, not read).
 *   - PokePendingBar: the slim bar under a DM's header —
 *     "👉 Alice poked you · 2h  [Poke back] [×]".
 *
 * A muted DM stays out of the strip and the inbox (and the Home tile's
 * badge): the quiet pill on its row is all it gets. The poke-back chip
 * sends the same kind of poke back. Mirrors the iOS app's PokesStrip and
 * PokePendingBar; DMList's row pill, the dot on MessageView's poke button and
 * GuildList's Home badge read the same state.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ApiError } from '@zekktris/client';
import { X } from '../lib/icons';
import { pokeAge, pokeExpired, pokeRows, pokeVerb, type PokeRow } from '../lib/pendingPokes';
import { isChannelMuted, useAppStateSelector } from '../state/AppState';
import { useToasts } from '../state/Toasts';
import { barHoldsFocus } from './ZekkPet';

/** How many rows the strip shows before "+N more" (the iOS strip's two). */
const STRIP_ROWS = 2;

/** The clock the ages ("4m", "2h") are read against. Ticks every 30 s, and
 *  only while there is something to show. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(t);
  }, [active]);
  return now;
}

/** The rows for the strip and the inbox (lib/pendingPokes pokeRows). */
function usePokeRows(): { rows: PokeRow[]; now: number } {
  const pending = useAppStateSelector((v) => v.state.pendingPokes);
  const dmChannels = useAppStateSelector((v) => v.state.dmChannels);
  const overrides = useAppStateSelector((v) => v.state.notificationOverrides);
  const nicknames = useAppStateSelector((v) => v.state.dmNicknames);
  const now = useNow(Object.keys(pending).length > 0);
  const rows = useMemo(
    () =>
      pokeRows(pending, dmChannels, (cid) => isChannelMuted(overrides, cid, null), nicknames, now),
    [pending, dmChannels, overrides, nicknames, now],
  );
  return { rows, now };
}

/** Poke back / dismiss for one DM, with the busy state their buttons show.
 *  A failure stays visible: the poke stays (or comes back) and a toast says
 *  why — a 429 when poking too fast, a 404 across a block. */
function usePokeActions(channelId: string) {
  const sendPoke = useAppStateSelector((v) => v.sendPoke);
  const dismissPoke = useAppStateSelector((v) => v.dismissPoke);
  const toasts = useToasts();
  const [busy, setBusy] = useState<'poke' | 'dismiss' | null>(null);
  const run = async (kind: 'poke' | 'dismiss', act: () => Promise<void>, failed: string) => {
    if (busy) return;
    setBusy(kind);
    try {
      await act();
    } catch (e) {
      toasts.push(e instanceof ApiError ? e.message : failed, 'error');
    } finally {
      setBusy(null);
    }
  };
  return {
    busy,
    pokeBack: (pokeType: string) =>
      run('poke', () => sendPoke(channelId, pokeType), 'Could not poke back'),
    dismiss: () => run('dismiss', () => dismissPoke(channelId), 'Could not dismiss the poke'),
  };
}

/** One pending poke: tap it to open the DM; the chip pokes back with the
 *  same emoji; × dismisses it on every device. */
function PokeRowItem({ row, now }: { row: PokeRow; now: number }) {
  const navigate = useNavigate();
  const { poke } = row;
  const verb = pokeVerb(poke.pokeType);
  const age = pokeAge(poke.createdAt, now);
  const { busy, pokeBack, dismiss } = usePokeActions(row.channelId);
  return (
    <li className="flex items-center gap-1 rounded-md hover:bg-accent/[0.08] transition-colors">
      <button
        type="button"
        onClick={() => navigate(`/channels/@me/${row.channelId}`)}
        className="flex-1 min-w-0 flex items-center gap-2.5 pl-2 py-1.5 text-left"
        title={`Open your conversation with ${row.name}`}
      >
        {/* Pops in while unseen (keyed by the poke, so a newer one pops
            again), and sits still once it has been looked at. */}
        <span
          key={poke.id || poke.createdAt}
          aria-hidden
          className={`shrink-0 w-6 text-center text-[19px] leading-none ${
            poke.seen ? '' : 'animate-[zk-poke-pop_220ms_ease-out]'
          }`}
        >
          {poke.emoji}
        </span>
        <span className="min-w-0 flex-1 leading-tight">
          <span className="block truncate text-[13px] font-semibold text-ink-1">{row.name}</span>
          <span className="block truncate text-[11px] text-ink-3 mt-0.5">
            {verb}
            {age && ` · ${age}`}
          </span>
        </span>
      </button>
      {/* Poke back with the SAME variant: the in-app banner's chip (accent
          at 18% fill, 45% stroke), a size down. */}
      <button
        type="button"
        onClick={() => void pokeBack(poke.pokeType)}
        disabled={busy !== null}
        className="w-8 h-8 shrink-0 rounded-full flex items-center justify-center text-[15px] leading-none bg-accent/[0.18] border border-accent/45 hover:bg-accent/30 disabled:opacity-50 disabled:cursor-wait transition-colors"
        aria-label={`Poke ${row.name} back`}
        title="Poke back"
      >
        <span aria-hidden>{poke.emoji}</span>
      </button>
      <button
        type="button"
        onClick={() => void dismiss()}
        disabled={busy !== null}
        className="w-7 h-7 shrink-0 mr-0.5 flex items-center justify-center rounded text-ink-3 hover:text-ink-1 hover:bg-bg-3 disabled:opacity-50 disabled:cursor-wait transition-colors"
        aria-label={`Dismiss ${row.name}'s poke`}
        title="Dismiss"
      >
        <X size={13} />
      </button>
    </li>
  );
}

/** The pokes strip atop the DM list. Renders nothing while nothing is
 *  pending. */
export function PokesStrip() {
  const { rows, now } = usePokeRows();
  const [expanded, setExpanded] = useState(false);
  if (rows.length === 0) return null;
  const shown = expanded ? rows : rows.slice(0, STRIP_ROWS);
  const more = rows.length - STRIP_ROWS;
  return (
    <section
      aria-label="Pokes waiting for you"
      className="mx-2 mt-3 rounded-lg border border-accent/30 bg-accent/[0.07] p-1"
    >
      <ul className="space-y-0.5">
        {shown.map((r) => (
          <PokeRowItem key={r.channelId} row={r} now={now} />
        ))}
      </ul>
      {more > 0 && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="w-full px-2 pt-1 pb-0.5 text-left text-[11px] font-medium text-accent hover:text-ink-1 transition-colors"
          aria-expanded={expanded}
        >
          {expanded ? 'Show less' : `+${more} more`}
        </button>
      )}
    </section>
  );
}

/** The Pokes section at the top of the Mentions inbox: every pending poke,
 *  newest first, in the strip's rows. */
export function PokeInboxSection() {
  const { rows, now } = usePokeRows();
  if (rows.length === 0) return null;
  return (
    <section aria-label="Pokes" className="border-b border-line">
      <div className="px-3 pt-3 pb-1 text-[0.65rem] font-semibold uppercase tracking-wider text-ink-3">
        Pokes
      </div>
      <ul className="px-1.5 pb-2 space-y-0.5">
        {rows.map((r) => (
          <PokeRowItem key={r.channelId} row={r} now={now} />
        ))}
      </ul>
    </section>
  );
}

const PRIMARY =
  'shrink-0 px-3 py-1 rounded-md bg-accent hover:bg-accent/90 disabled:opacity-50 disabled:cursor-wait text-white text-xs font-medium transition-colors';

/**
 * The bar under a DM's header while a poke waits there: what they did, how
 * long ago, Poke back (same variant) and ×. MessageView mounts it only while
 * the DM has a pending poke, keyed by channel; when it goes with focus on one
 * of its buttons, focus moves to `returnFocus` (the gear, as from the pet
 * bar). Shown in a muted DM too: you opened it.
 */
export function PokePendingBar({
  channelId,
  name,
  returnFocus,
}: {
  channelId: string;
  /** The other person, as the header names them. */
  name: string;
  returnFocus?: () => void;
}) {
  const poke = useAppStateSelector((v) => v.state.pendingPokes[channelId]);
  const now = useNow(!!poke);
  const { busy, pokeBack, dismiss } = usePokeActions(channelId);

  // Poke back and × take the whole bar away (MessageView stops rendering
  // it), and the focused button with it. A layout cleanup runs before React
  // removes the bar, so it still sees where focus is. Read through refs: the
  // cleanup must see the latest callback and busy state.
  const barRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef(returnFocus);
  returnFocusRef.current = returnFocus;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  useLayoutEffect(
    () => () => {
      if (!barHoldsFocus(barRef.current, busyRef.current !== null)) return;
      const f = returnFocusRef.current;
      queueMicrotask(() => f?.());
    },
    [],
  );

  if (!poke || pokeExpired(poke, now)) return null;
  const age = pokeAge(poke.createdAt, now);
  return (
    <div
      ref={barRef}
      role="status"
      className="px-4 py-1.5 border-b bg-bg-2/60 flex items-center gap-2 text-sm"
      style={{ borderBottomColor: 'var(--zk-line-soft)' }}
    >
      <span aria-hidden className="shrink-0 text-[17px] leading-none">
        {poke.emoji}
      </span>
      <span className="flex-1 min-w-0 truncate text-ink-2 leading-snug">
        <span className="font-medium text-ink-1">{name}</span> {pokeVerb(poke.pokeType)}
        {age && <span className="text-ink-3"> · {age}</span>}
      </span>
      <button
        type="button"
        className={PRIMARY}
        disabled={busy !== null}
        onClick={() => void pokeBack(poke.pokeType)}
        aria-label={`Poke ${name} back`}
      >
        {busy === 'poke' ? 'Poking…' : 'Poke back'}
      </button>
      <button
        type="button"
        onClick={() => void dismiss()}
        disabled={busy !== null}
        className="shrink-0 -mr-1 w-7 h-7 flex items-center justify-center rounded text-ink-3 hover:text-ink-1 hover:bg-bg-3 disabled:opacity-50 disabled:cursor-wait transition-colors"
        aria-label="Dismiss the poke"
        title="Dismiss"
      >
        <X size={14} />
      </button>
    </div>
  );
}
