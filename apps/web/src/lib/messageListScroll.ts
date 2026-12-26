/**
 * The open chat's message list (MessageView's Scroller), from outside it.
 *
 * The list follows the newest message only while its reader is stuck at the
 * bottom (MessageView's Scroller, stuckRef). A scroll something else makes —
 * Pins and Search scroll the row they pick straight into view — is no scroll
 * of the reader's hand, so the list must be told: left stuck, it took the
 * very next message (or a row measured as it came into view) as a reason to
 * put the reader back at the bottom, and the message they picked vanished.
 */

/** Dispatched on a message row (it bubbles to the list's scroller) just
    before something takes the list to that row. */
export const LEAVING_END_EVENT = 'zk:leaving-end';

/** The list's scroll element carries this attribute (the Scroller), so a
    row looked up inside it is the list's own. Pins and Search render their
    own copies of messages beside the list, with the same data-message-id:
    looked up across the whole document, a pin or result whose list row
    wasn't rendered found the panel's copy — the panel scrolled, the copy
    flashed, and the list never moved. */
export const MESSAGE_LIST_ATTR = 'data-message-list';

/** Message `id`'s row in the open chat's list, if the list has it rendered
    (it renders only the rows around its viewport). */
export function findMessageListRow(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[${MESSAGE_LIST_ATTR}] [data-message-id="${id}"]`);
}

/** Scroll message row `el` to the middle of the list, smoothly — telling the
    list first that its reader is being taken away from the newest message. */
export function scrollMessageRowIntoView(el: Element): void {
  el.dispatchEvent(new Event(LEAVING_END_EVENT, { bubbles: true }));
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

/** The ids of a list's unsent rows: its `local-` placeholders, whose ids
    aren't snowflakes. */
export function unsentIds(rows: readonly { id: string }[] | null | undefined): Set<string> {
  const ids = new Set<string>();
  for (const m of rows ?? []) if (!/^\d+$/.test(m.id)) ids.add(m.id);
  return ids;
}

/**
 * Whether a commit is the reader's own send going in, which the list takes
 * them down to watch land: its new last row is their unsent placeholder
 * (`kind` 'own', appendScrollKind) and a NEW one — not among `prevUnsent`,
 * the unsent rows before the commit. One already there that became the last
 * row is no send: a failed send's bubble or an upload, which a refocus's or a
 * reconnect's page sorts below the rows it brings (the store keeps unsent
 * rows last). Taken for a send, it took a reader reading history down to the
 * bottom.
 */
export function isOwnSendGoingIn(
  kind: 'own' | 'other' | 'quiet' | null,
  newLast: string | null,
  prevUnsent: ReadonlySet<string>,
): boolean {
  return kind === 'own' && !!newLast && !/^\d+$/.test(newLast) && !prevUnsent.has(newLast);
}

/**
 * What a commit did to the list's rows at their oldest end, for the
 * Scroller. `prevOldest` (oldestSentId) / `prevNewest` are the ids that ended
 * the list before it, `rows` the list after it.
 *  - 'prepend': older rows went in above all the rows held before (an older
 *    page, loaded on the way up).
 *  - 'older-window': the oldest row is older, but rows held before are gone:
 *    a window around an older message took the list's place (a jump's).
 *  - 'replaced': the oldest row held before is gone and nothing older came
 *    in: a later window took the list's place (the present, in place of a
 *    jump's window) — or the oldest rows were dropped.
 *  - 'same': the oldest row is where it was.
 * Unsent (`local-`) rows are never older than anything.
 */
export type RowsChange = 'same' | 'prepend' | 'older-window' | 'replaced';

const SNOWFLAKE = /^\d+$/;

/** The oldest of `rows` that has been sent. A text that failed can stand above
    them, once what is loaded begins later than it was written. */
export function oldestSentId(rows: readonly { id: string }[] | null | undefined): string | null {
  return rows?.find((m) => SNOWFLAKE.test(m.id))?.id ?? null;
}

export function rowsChange(
  prevOldest: string | null,
  prevNewest: string | null,
  rows: ReadonlyArray<{ id: string }>,
): RowsChange {
  const oldest = oldestSentId(rows);
  if (!prevOldest || oldest === prevOldest) return 'same';
  const held = (id: string) => rows.some((m) => m.id === id);
  if (oldest && SNOWFLAKE.test(oldest) && SNOWFLAKE.test(prevOldest) && BigInt(oldest) < BigInt(prevOldest)) {
    return held(prevOldest) && (!prevNewest || held(prevNewest)) ? 'prepend' : 'older-window';
  }
  return held(prevOldest) ? 'same' : 'replaced';
}
