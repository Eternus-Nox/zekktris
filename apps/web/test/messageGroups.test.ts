import { describe, expect, it } from 'vitest';
import type { Message } from '@zekktris/client';
import { groupMessages } from '../src/lib/messageGroups';

// The list draws, measures and moves by blocks of one person's messages: a
// block that is on the reader's screen has to stay as it is when rows are
// loaded above it.

/** Message n, sent `at` seconds after the first (9 s apart if not said). */
const msg = (n: number, extra: Partial<Message> = {}, at = n * 9) =>
  ({
    id: String(1000 + n),
    authorId: 'ann',
    type: 'default',
    metadata: null,
    createdAt: new Date(Date.UTC(2026, 11, 25, 12) + at * 1000).toISOString(),
    ...extra,
  }) as unknown as Message;
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));
/** The blocks, each as "first-last" (or one number). */
const blocks = (rows: Message[], cuts = new Set<string>()) =>
  groupMessages(rows, cuts).map((g) => {
    const n = g.map((m) => Number(m.id) - 1000);
    return n.length > 1 ? `${n[0]}-${n[n.length - 1]}` : `${n[0]}`;
  });

describe('blocks of messages', () => {
  it('ends one with its author, a minute of silence, a notice, or six messages', () => {
    expect(blocks([msg(1), msg(2), msg(3, { authorId: 'ben' }), msg(4)])).toEqual(['1-2', '3', '4']);
    expect(blocks([msg(1), msg(2, {}, 68), msg(3, {}, 128)])).toEqual(['1-2', '3']);
    expect(blocks([msg(1), msg(2, { type: 'system_pin' }), msg(3)])).toEqual(['1', '2', '3']);
    expect(blocks([msg(1, { authorId: null }), msg(2, { authorId: null })])).toEqual(['1', '2']);
    expect(blocks(range(1, 14))).toEqual(['1-6', '7-12', '13-14']);
  });

  it('leaves those on the screen as they are when older ones are loaded', () => {
    const cuts = new Set<string>();
    expect(blocks(range(51, 70), cuts)).toEqual(['51-56', '57-62', '63-68', '69-70']);
    const read = blocks(range(1, 70), cuts);
    expect(read.slice(-4)).toEqual(['51-56', '57-62', '63-68', '69-70']);
    expect(read.slice(0, -4)).toEqual(['1-6', '7-12', '13-18', '19-24', '25-30', '31-36', '37-42', '43-48', '49-50']);
    // The next page, and new ones at the end.
    expect(blocks(range(-49, 72), cuts).slice(-13)).toEqual([...read.slice(0, -1), '69-72']);
    // Without it every one of them held others than before.
    expect(blocks(range(1, 70)).slice(-4)).toEqual(['49-54', '55-60', '61-66', '67-70']);
  });

  it('leaves them, too, when the oldest rows are dropped or one is deleted', () => {
    const seen = () => {
      const cuts = new Set<string>();
      blocks(range(1, 18), cuts);
      return cuts;
    };
    expect(blocks(range(4, 18), seen())).toEqual(['4-6', '7-12', '13-18']);
    const without = (n: number) => range(1, 18).filter((m) => m.id !== String(1000 + n));
    expect(blocks(without(3), seen())).toEqual(['1-6', '7-12', '13-18']);
    // The first of a block: the next one begins it.
    expect(blocks(without(7), seen())).toEqual(['1-6', '8-12', '13-18']);
  });

  it('joins what a message between them had kept apart', () => {
    const cuts = new Set<string>();
    expect(blocks([msg(1), msg(2, { authorId: 'ben' }), msg(3)], cuts)).toEqual(['1', '2', '3']);
    expect(blocks([msg(1), msg(3)], cuts)).toEqual(['1-3']);
  });
});
