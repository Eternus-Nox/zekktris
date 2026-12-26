/**
 * Dragging in the channel list
 * ----------------------------
 * Channels are dragged up and down, into another category (onto its heading or
 * between its channels) and out of all of them, categories among each other.
 * What a press becomes: lib/presses. In the DOM:
 *   data-zk-drag-id="<id>"    a row or heading as a place to let go
 *   data-zk-drop-tail="<id>"  the end of a category, or "root": of those outside of any
 */

import type { Channel } from '@zekktris/client';
import { byPlace } from './channelLists';
import { nearestRow, usePresses, type Point, type PressArgs } from './presses';

export type DropPosition = 'before' | 'after' | 'into';

export interface DropTarget {
  /** A channel, a category or 'root'. */
  id: string;
  position: DropPosition;
}

export type OrderChange = { id: string; position: number; parentId?: string | null };

interface Args extends Pick<PressArgs<Channel, DropTarget>, 'mayDrag' | 'onMenu' | 'onDrag'> {
  channels: Channel[];
  /** The channels whose place changed. */
  onReorder: (changes: OrderChange[]) => Promise<void>;
}

export const useChannelDragReorder = (args: Args) => usePresses(channelPresses(args));

export const channelPresses = ({ channels, onReorder, ...rest }: Args): PressArgs<Channel, DropTarget> => ({
  ...rest,
  find: (id) => channels.find((c) => c.id === id),
  targetAt: (list, at, source) => targetAt(list, at, source, channels),
  onDrop: (source, target) => {
    const changes = computeReorder(channels, {
      sourceId: source.id,
      sourceKind: source.type === 'guild_category' ? 'category' : 'channel',
      targetId: target.id,
      position: target.position,
    });
    if (changes.length > 0) void onReorder(changes);
  },
});

function targetAt(list: HTMLElement, at: Point, source: Channel, channels: Channel[]): DropTarget | null {
  const nearest = nearestRow(list, at, '[data-zk-drag-id], [data-zk-drop-tail]');
  if (!nearest) return null;
  const { zkDropTail, zkDragId } = nearest.el.dataset;
  return landing(source, zkDropTail ? { endOf: zkDropTail } : { id: zkDragId!, upper: nearest.depth < 0.5 }, channels);
}

/** What letting go of `source` means: over the upper or lower half of a row or heading, or at the end of a group. */
export function landing(
  source: Channel,
  over: { id: string; upper: boolean } | { endOf: string },
  channels: readonly Channel[],
): DropTarget | null {
  const row = 'id' in over ? channels.find((c) => c.id === over.id) : undefined;
  const onHeading = row?.type === 'guild_category';
  if (source.type !== 'guild_category') {
    if ('endOf' in over) return { id: over.endOf, position: 'after' };
    if (!row || row.id === source.id) return null;
    return { id: row.id, position: onHeading ? 'into' : over.upper ? 'before' : 'after' };
  }
  // A category stays whole: it goes before another one, or behind all that is in it.
  const category = 'endOf' in over ? over.endOf : onHeading ? row.id : (row?.parentId ?? 'root');
  if (category !== 'root') {
    if (category === source.id) return null;
    return { id: category, position: onHeading && 'id' in over && over.upper ? 'before' : 'after' };
  }
  const first = channels
    .filter((c) => c.type === 'guild_category')
    .sort(byPlace)[0];
  return first && first.id !== source.id ? { id: first.id, position: 'before' } : null;
}

// ── Position computation ───────────────────────────────────────────────────
//
// The reorder API expects {id, position, parentId?} per changed channel.
// `position` is the index within the sibling group (top-level categories,
// top-level non-categories, or children-of-category). We compute the new
// ordering, then diff against the channels' pre-drag positions to keep
// the wire payload minimal.

export function computeReorder(
  channels: readonly Channel[],
  drop: {
    sourceId: string;
    sourceKind: 'channel' | 'category';
    /** Either a channel id (for before/after) or a category id (for into / tail-after) */
    targetId: string;
    position: DropPosition;
  },
): Array<{ id: string; position: number; parentId?: string | null }> {
  const all = [...channels];
  const source = all.find((c) => c.id === drop.sourceId);
  if (!source) return [];

  // Helper: get a channel's effective parent id (null = top-level).
  // For a category, parentId is always null; for non-category, it's
  // either set or null.
  const parentOf = (c: Channel): string | null =>
    c.type === 'guild_category' ? null : (c.parentId ?? null);

  // Determine the destination parent + the target index within that
  // parent's sibling group.
  let destParentId: string | null;
  let destIndex: number;

  if (drop.position === 'into') {
    // Drop INTO a category — append to the end of its children.
    if (drop.sourceKind === 'category') return []; // no nesting
    destParentId = drop.targetId;
    const siblings = all
      .filter((c) => c.id !== source.id && c.type !== 'guild_category' && (c.parentId ?? null) === destParentId)
      .sort(byPlace);
    destIndex = siblings.length; // append
  } else if (drop.targetId === 'root' && drop.position === 'after') {
    // Root-level tail drop: append at the bottom of the
    // top-level non-category channel group. The 'root' literal is
    // a sentinel (no real channel has that id); the ChannelList
    // renders a tail <li data-zk-drop-tail="root"> just below
    // the uncategorized rows so users have a visible target for
    // un-parenting a channel back to top-level.
    if (drop.sourceKind === 'category') {
      // Categories can't move into "root" parenting (categories are
      // always top-level by definition); fall through to no-op.
      return [];
    }
    destParentId = null;
    const siblings = all
      .filter((c) => c.id !== source.id && c.type !== 'guild_category' && (c.parentId ?? null) === null)
      .sort(byPlace);
    destIndex = siblings.length;
  } else {
    // before/after another row (channel or category) OR after a tail
    const target = all.find((c) => c.id === drop.targetId);
    if (target && drop.sourceKind !== 'category' && target.type === 'guild_category' && drop.position === 'after') {
      // "after a category" with tail semantics — append to that category's children
      destParentId = target.id;
      const siblings = all
        .filter((c) => c.id !== source.id && c.type !== 'guild_category' && (c.parentId ?? null) === destParentId)
        .sort(byPlace);
      destIndex = siblings.length;
    } else if (target) {
      // Both source and target end up in the target's sibling group.
      // For a non-category source, the target's parent (or null for top-level)
      // is the destination. For a category source, destination is always top-level.
      destParentId = drop.sourceKind === 'category' ? null : parentOf(target);
      const siblings = all
        .filter((c) => {
          if (c.id === source.id) return false;
          if (drop.sourceKind === 'category') return c.type === 'guild_category';
          return c.type !== 'guild_category' && (c.parentId ?? null) === destParentId;
        })
        .sort(byPlace);
      const targetIdx = siblings.findIndex((c) => c.id === target.id);
      // Categories sliding into a non-category siblings list (or vice
      // versa) — fall back to appending. Shouldn't happen in practice
      // because `into` is the only category-target case for non-cat
      // sources.
      if (targetIdx === -1) {
        destIndex = siblings.length;
      } else {
        destIndex = drop.position === 'before' ? targetIdx : targetIdx + 1;
      }
    } else {
      return [];
    }
  }

  // Mutate a copy of the canonical sibling array to reflect the drop,
  // then assign positions 0..N-1 in that order. We only emit changes
  // for rows whose position OR parentId differs from before.
  const sourceParentBefore = parentOf(source);
  const allWithoutSource = all.filter((c) => c.id !== source.id);

  // Build ordered sibling lists for BEFORE (canonical) and AFTER (post-drop).
  // We track only the affected groups: source's old parent + dest parent.
  // Plus, if the source is a category, the top-level-categories group.

  function siblingsOf(parent: string | null, kind: 'category' | 'channel'): Channel[] {
    return allWithoutSource
      .filter((c) =>
        kind === 'category'
          ? c.type === 'guild_category'
          : c.type !== 'guild_category' && (c.parentId ?? null) === parent,
      )
      .sort(byPlace);
  }

  const sourceKind: 'category' | 'channel' =
    source.type === 'guild_category' ? 'category' : 'channel';

  // Compute the post-drop ordering for each affected group.
  const groups: Map<string, Channel[]> = new Map();

  if (sourceKind === 'category') {
    // Categories live in their own sibling group (top-level).
    const list = siblingsOf(null, 'category');
    list.splice(destIndex, 0, source);
    groups.set('cat', list);
  } else {
    // The source's old parent — drop the source out, leave others
    // alone.
    const oldParentList = siblingsOf(sourceParentBefore, 'channel');
    groups.set(`p:${sourceParentBefore ?? 'root'}`, oldParentList);
    // The destination parent — splice the source in at destIndex.
    const destList =
      sourceParentBefore === destParentId
        ? oldParentList // same group; reuse
        : siblingsOf(destParentId, 'channel');
    destList.splice(destIndex, 0, source);
    groups.set(`p:${destParentId ?? 'root'}`, destList);
  }

  // Emit changes: per group, walk in order, diff each row's new
  // position against its existing one.
  const changes: Array<{ id: string; position: number; parentId?: string | null }> = [];
  for (const list of groups.values()) {
    list.forEach((ch, idx) => {
      const newParent =
        ch.type === 'guild_category' ? null : ch.id === source.id ? destParentId : (ch.parentId ?? null);
      const positionChanged = ch.position !== idx;
      const parentChanged =
        ch.type !== 'guild_category' && (ch.parentId ?? null) !== newParent;
      if (positionChanged || parentChanged) {
        const entry: { id: string; position: number; parentId?: string | null } = {
          id: ch.id,
          position: idx,
        };
        if (parentChanged) entry.parentId = newParent;
        changes.push(entry);
      }
    });
  }

  return changes;
}
