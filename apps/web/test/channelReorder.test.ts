import { describe, it, expect } from 'vitest';
import { computeReorder, landing } from '../src/lib/useChannelDragReorder';
import type { Channel } from '@zekktris/client';

// Minimal channel factory — computeReorder only reads id / type / position /
// parentId, so we build just those and cast to the full type.
function ch(
  id: string,
  position: number,
  parentId: string | null,
  type: 'guild_text' | 'guild_category' = 'guild_text',
): Channel {
  return { id, type, position, parentId } as unknown as Channel;
}

// A guild with one category (catA) holding c1,c2,c3 and one top-level
// channel t1.
const fixture = (): Channel[] => [
  ch('catA', 0, null, 'guild_category'),
  ch('c1', 0, 'catA'),
  ch('c2', 1, 'catA'),
  ch('c3', 2, 'catA'),
  ch('t1', 0, null),
];

const find = (
  changes: Array<{ id: string; position: number; parentId?: string | null }>,
  id: string,
) => changes.find((c) => c.id === id);

describe('computeReorder', () => {
  it('reorders within a category and emits the shifted positions', () => {
    // Move c3 to before c1 → new order c3, c1, c2.
    const changes = computeReorder(fixture(), {
      sourceId: 'c3',
      sourceKind: 'channel',
      targetId: 'c1',
      position: 'before',
    });
    expect(find(changes, 'c3')).toMatchObject({ id: 'c3', position: 0 });
    expect(find(changes, 'c1')).toMatchObject({ id: 'c1', position: 1 });
    expect(find(changes, 'c2')).toMatchObject({ id: 'c2', position: 2 });
    // Same parent throughout → no parentId in the diff.
    expect(changes.every((c) => c.parentId === undefined)).toBe(true);
  });

  it('reparents a channel to top-level and keeps the diff minimal', () => {
    // Drop c2 after the top-level channel t1 → c2 leaves catA for root.
    const changes = computeReorder(fixture(), {
      sourceId: 'c2',
      sourceKind: 'channel',
      targetId: 't1',
      position: 'after',
    });
    // c2 moved out: parentId becomes null, lands at index 1 under root.
    expect(find(changes, 'c2')).toMatchObject({ id: 'c2', position: 1, parentId: null });
    // c3 closes the gap left in catA (2 → 1), no parent change.
    expect(find(changes, 'c3')).toMatchObject({ id: 'c3', position: 1 });
    expect(find(changes, 'c3')?.parentId).toBeUndefined();
    // c1 (already at 0) and t1 (already at 0) are unchanged → omitted.
    expect(find(changes, 'c1')).toBeUndefined();
    expect(find(changes, 't1')).toBeUndefined();
  });

  it("drops a channel INTO a category, appending to its children", () => {
    // Drop t1 into catA → appended after c1,c2,c3 (index 3), reparented.
    const changes = computeReorder(fixture(), {
      sourceId: 't1',
      sourceKind: 'channel',
      targetId: 'catA',
      position: 'into',
    });
    expect(find(changes, 't1')).toMatchObject({ id: 't1', position: 3, parentId: 'catA' });
    // Existing children keep their positions → nothing else in the diff.
    expect(changes).toHaveLength(1);
  });

  it('returns an empty diff for a no-op move (already in place)', () => {
    // c1 is already first in catA; dropping it before c2 changes nothing.
    const changes = computeReorder(fixture(), {
      sourceId: 'c1',
      sourceKind: 'channel',
      targetId: 'c2',
      position: 'before',
    });
    expect(changes).toHaveLength(0);
  });
});

describe('landing', () => {
  // t1, t2 outside of any category, then A (c1, c2), an empty B, and C (c3).
  const list = [
    ch('t1', 0, null),
    ch('t2', 1, null),
    ch('A', 0, null, 'guild_category'),
    ch('c1', 0, 'A'),
    ch('c2', 1, 'A'),
    ch('B', 1, null, 'guild_category'),
    ch('C', 2, null, 'guild_category'),
    ch('c3', 0, 'C'),
  ];
  const by = (id: string) => list.find((c) => c.id === id)!;
  const upper = (id: string) => ({ id, upper: true });
  const lower = (id: string) => ({ id, upper: false });

  /** The list as it reads after letting go: a category with its channels in brackets. */
  function after(sourceId: string, over: Parameters<typeof landing>[1]): string {
    const source = by(sourceId);
    const target = landing(source, over, list);
    const changes = target
      ? computeReorder(list, {
          sourceId,
          sourceKind: source.type === 'guild_category' ? 'category' : 'channel',
          targetId: target.id,
          position: target.position,
        })
      : [];
    const moved = list.map((c) => ({ ...c, ...changes.find((x) => x.id === c.id) }));
    const inOrder = (parentId: string | null, category: boolean) =>
      moved
        .filter((c) => (c.type === 'guild_category') === category && (category || c.parentId === parentId))
        .sort((a, b) => a.position - b.position)
        .map((c) => c.id);
    return [
      ...inOrder(null, false),
      ...inOrder(null, true).map((id) => `${id}(${inOrder(id, false).join(' ')})`),
    ].join(' ');
  }

  it.each([
    ['above a row', 'c3', upper('c2'), 't1 t2 A(c1 c3 c2) B() C()'],
    ['below a row', 'c3', lower('c2'), 't1 t2 A(c1 c2 c3) B() C()'],
    ['on a heading', 'c1', upper('B'), 't1 t2 A(c2) B(c1) C(c3)'],
    ['on the heading of its own category', 'c1', lower('A'), 't1 t2 A(c2 c1) B() C(c3)'],
    ['at the end of a category', 't1', { endOf: 'A' }, 't2 A(c1 c2 t1) B() C(c3)'],
    ['between those outside', 'c2', lower('t1'), 't1 c2 t2 A(c1) B() C(c3)'],
    ['at the end of those outside', 'c2', { endOf: 'root' }, 't1 t2 c2 A(c1) B() C(c3)'],
    ['on itself', 'c1', lower('c1'), 't1 t2 A(c1 c2) B() C(c3)'],
  ])('puts a channel %s', (_where, source, over, reads) => {
    expect(after(source, over)).toBe(reads);
  });

  it.each([
    ['before another, on the upper half of its heading', 'C', upper('A'), 't1 t2 C(c3) A(c1 c2) B()'],
    ['behind it, on the lower half', 'C', lower('A'), 't1 t2 A(c1 c2) C(c3) B()'],
    ['behind it, on any of its channels', 'C', upper('c1'), 't1 t2 A(c1 c2) C(c3) B()'],
    ['behind it, at its end', 'A', { endOf: 'C' }, 't1 t2 B() C(c3) A(c1 c2)'],
    ['before all, on a channel outside', 'C', lower('t1'), 't1 t2 C(c3) A(c1 c2) B()'],
    ['before all, above them', 'B', { endOf: 'root' }, 't1 t2 B() A(c1 c2) C(c3)'],
    ['nowhere, on its own channels', 'A', upper('c2'), 't1 t2 A(c1 c2) B() C(c3)'],
    ['nowhere, as the first one on a channel outside', 'A', upper('t1'), 't1 t2 A(c1 c2) B() C(c3)'],
  ])('puts a category %s', (_where, source, over, reads) => {
    expect(after(source, over)).toBe(reads);
  });
});
