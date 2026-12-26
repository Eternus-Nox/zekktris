import type { Message } from '@zekktris/client';
import { isDisappearingNotice } from './disappearing';
import { isPetNotice } from './zekkPet';

// 1 minute: a message sent a minute or more after the previous one starts a
// NEW block with the avatar + timestamp, so exchanges don't clump together
// (user request; iOS + Android match).
const GROUP_WINDOW_MS = 60 * 1000;
// Re-show the author header (avatar + name) at least every N messages within an
// uninterrupted same-author run, so a long monologue doesn't lose its label and
// you can tell who's talking without scrolling up. Mirrors the iOS client's
// headerEveryNInRun. Implemented by capping each author block at N messages.
const MESSAGES_PER_HEADER_RUN = 6;

// Memoize Date.parse — groupMessages re-runs over the WHOLE message array on
// every scrollback prepend (the memo key changes when a page is prepended), so
// without caching it re-parses every message's timestamp on each older page.
// Timestamps are immutable, so a string→epoch cache makes regroup-on-prepend
// an O(new-rows) parse instead of O(total). Bounded for a long session.
const parsedTimeCache = new Map<string, number>();
function tsMs(iso: string): number {
  let t = parsedTimeCache.get(iso);
  if (t === undefined) {
    t = Date.parse(iso);
    if (parsedTimeCache.size > 10000) parsedTimeCache.clear();
    parsedTimeCache.set(iso, t);
  }
  return t;
}

/**
 * The rows as blocks, each under one author's header. `cuts` collects where a
 * block began only because the one before was full, or because the rows held
 * began there, and there it begins from then on: counted anew from each older
 * page's first message, every block of a long run held other messages than
 * before, and the list moved under its reader.
 */
export function groupMessages(msgs: Message[], cuts: Set<string>): Message[][] {
  const out: Message[][] = [];
  for (const m of msgs) {
    const last = out[out.length - 1];
    const lastMsg = last?.[last.length - 1];
    // System messages (system_call, system_join, system_pin, etc.) and the
    // streak-warning notice never chain with anything. They render as
    // standalone notices — not as a "message from author X" — so chaining them
    // with surrounding messages would suppress the avatar/name on the adjacent
    // regular message even though it's effectively starting a new conversation.
    // Force a group break on either side. NOTE the streak warning is a 'default'
    // row carrying metadata.kind === 'streak_warning' (not a system_ type), so
    // it must be detected separately or it would chain (it's posted under a
    // participant's authorId) and swallow the next message's avatar.
    // The disappearing-timer notice is a 'system_disappearing' row, but its
    // metadata kind is checked too in case a row only carries the marker.
    // Same for the Zekk Pet notices ('system_pet').
    const isNotice = (x: Message) =>
      x.type.startsWith('system_') ||
      x.metadata?.kind === 'streak_warning' ||
      isDisappearingNotice(x) ||
      isPetNotice(x);
    const currentIsSystem = isNotice(m);
    const lastIsSystem = lastMsg ? isNotice(lastMsg) : false;
    const goesOn =
      !lastMsg ||
      (!currentIsSystem &&
        !lastIsSystem &&
        lastMsg.authorId === m.authorId &&
        lastMsg.authorId !== null &&
        tsMs(m.createdAt) - tsMs(lastMsg.createdAt) < GROUP_WINDOW_MS);
    // Cap the run so the header re-appears every N messages (iOS parity).
    if (last && goesOn && last.length < MESSAGES_PER_HEADER_RUN && !cuts.has(m.id)) {
      last.push(m);
    } else {
      if (goesOn) cuts.add(m.id);
      out.push([m]);
    }
  }
  return out;
}
