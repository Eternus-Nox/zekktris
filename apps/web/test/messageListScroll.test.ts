import { afterEach, describe, it, expect, vi } from 'vitest';
import type { Message } from '@zekktris/client';
import { appStateReducer, initialAppState } from '../src/state/AppState';
import { findMessageListRow, isOwnSendGoingIn, oldestSentId, rowsChange, unsentIds } from '../src/lib/messageListScroll';

// The open chat's list (MessageView's Scroller) tells an older page loaded
// above its rows from a window swapped in around an older message (a reply
// jump's) and from a later window taking a gapped one's place (the present,
// after a send or the jump to newest): each moves the reader differently.

type State = typeof initialAppState;
type Action = Parameters<typeof appStateReducer>[1];

function msg(n: number, extra: Partial<Message> = {}): Message {
  return {
    id: String(1000 + n),
    channelId: 'c',
    authorId: 'them',
    author: null,
    type: 'default',
    content: `m${n}`,
    replyToId: null,
    pinned: false,
    editedAt: null,
    mentionsEveryone: false,
    mentionedUserIds: [],
    mentionedRoleIds: [],
    attachments: [],
    reactions: [],
    embeds: [],
    poll: null,
    stickerId: null,
    sticker: null,
    forwardedFromMessageId: null,
    forwardedFrom: null,
    webhookId: null,
    authorOverrideName: null,
    authorOverrideAvatar: null,
    createdAt: '2026-12-17T12:00:00.000Z',
    ...extra,
  };
}

const run = (state: State, ...actions: Action[]): State => actions.reduce((s, a) => appStateReducer(s, a), state);
const ids = (s: State) => (s.messagesByChannel['c'] ?? []).map((m) => m.id);
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));
const rows = (...list: string[]) => list.map((id) => ({ id }));

describe('rowsChange', () => {
  it('is the same rows on the first commit, an append, or our own send', () => {
    expect(rowsChange(null, null, rows('1050', '1051'))).toBe('same');
    expect(rowsChange('1050', '1051', rows('1050', '1051', '1052'))).toBe('same');
    expect(rowsChange('1050', '1051', rows('1050', '1051', 'local-x'))).toBe('same');
    // Rows loaded above a chat's first message, still unsent: never a
    // prepend (an optimistic id has no place in snowflake order).
    expect(rowsChange('local-x', 'local-x', rows('1000', 'local-x'))).toBe('same');
  });

  it('is a prepend when an older page goes in above every row held', () => {
    expect(rowsChange('1050', '1099', rows('1000', '1049', '1050', '1099'))).toBe('prepend');
    // Our own unsent row as the newest: still held.
    expect(rowsChange('1050', 'local-x', rows('1000', '1050', '1099', 'local-x'))).toBe('prepend');
    // Whatever became of the newest row, for who asks about the start alone
    // (virtua's shift): only these rows count, not what went in at the end.
    expect(rowsChange('1050', null, rows('1000', '1050', '1100'))).toBe('prepend');
    expect(rowsChange('1050', null, rows('1050', '1099', '1100'))).toBe('same');
  });

  it('goes by what has been sent: a text that failed can stand above all of it', () => {
    const before = rows('local-x', '1050', '1099');
    expect(oldestSentId(before)).toBe('1050');
    expect(rowsChange(oldestSentId(before), '1099', rows('1000', '1049', 'local-x', '1050', '1099'))).toBe('prepend');
    // Discarded, or sent after all.
    expect(rowsChange(oldestSentId(before), '1099', rows('1050', '1099'))).toBe('same');
    expect(rowsChange(oldestSentId(before), '1099', rows('1050', '1099', '1100'))).toBe('same');
    // Nothing sent yet.
    expect(oldestSentId(rows('local-x'))).toBeNull();
    expect(oldestSentId(undefined)).toBeNull();
  });

  it('is an older window when one around an older message takes the rows’ place', () => {
    // A reply jump far back: nothing held before is in it.
    expect(rowsChange('1200', '1249', rows('1000', '1049'))).toBe('older-window');
    // A jump to just above the rows: the window reaches into them but stops
    // short of their end — no page above them, whose place virtua's shift
    // would keep.
    expect(rowsChange('1200', '1249', rows('1180', '1200', '1229'))).toBe('older-window');
  });

  it('is a replacement when a later window takes the rows’ place', () => {
    // The present after a reply jump's window.
    expect(rowsChange('1000', '1049', rows('1200', '1249'))).toBe('replaced');
    // The newest row of a window going in as the oldest of the present.
    expect(rowsChange('1000', '1049', rows('1049', '1249'))).toBe('replaced');
    // Optimistic rows are never older than a snowflake.
    expect(rowsChange('1000', '1049', rows('local-x'))).toBe('replaced');
  });

  it('takes the oldest row going (deleted, trimmed) for a replacement as well', () => {
    // Only where the window was gapped and the present is in does the list
    // make a landing of it (MessageView's Scroller).
    expect(rowsChange('1000', '1049', rows('1001', '1049'))).toBe('replaced');
    expect(rowsChange('1000', '1049', [])).toBe('replaced');
  });
});

describe('findMessageListRow', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('looks inside the message list only, never at a panel’s copy of the message', () => {
    const querySelector = vi.fn(() => null);
    vi.stubGlobal('document', { querySelector });
    expect(findMessageListRow('1234')).toBeNull();
    expect(querySelector).toHaveBeenCalledWith('[data-message-list] [data-message-id="1234"]');
  });
});

describe('leaving a gapped window for the present (a send, the jump to newest)', () => {
  // A reply jump's window, far back, while the reader's own sends go out.
  const jumped = () =>
    run(
      initialAppState,
      { type: 'MESSAGES_SET', channelId: 'c', messages: range(200, 249), reachesTail: true },
      { type: 'MESSAGES_SET', channelId: 'c', messages: range(0, 49), preserveNewerSurvivors: false },
      // An upload still in flight, and a text whose send lands right away.
      { type: 'MESSAGE_APPEND', channelId: 'c', message: msg(0, { id: 'local-a', pending: true }) },
      { type: 'MESSAGE_APPEND', channelId: 'c', message: msg(0, { id: 'local-b', pending: true }) },
      {
        type: 'MESSAGE_REPLACE_LOCAL',
        channelId: 'c',
        localId: 'local-b',
        message: msg(300, { nonce: 'local-b', authorId: 'me' }),
      },
    );

  it('the present page keeps the send that just landed and the one still going', () => {
    const s0 = jumped();
    expect(s0.tailGapped.has('c')).toBe(true);
    expect(ids(s0).slice(-2)).toEqual(['local-a', '1300']);
    // The newest page, fetched before the send landed on the server: the
    // landed row (newer than all of it) and the upload ride along after it.
    const s1 = run(s0, { type: 'MESSAGES_SET', channelId: 'c', messages: range(210, 259), reachesTail: true });
    expect(ids(s1)).toEqual([...range(210, 259).map((m) => m.id), '1300', 'local-a']);
    expect(s1.tailGapped.has('c')).toBe(false);
    // The window's rows are gone with it: the list's rowsChange sees the
    // present take their place, and lands at the bottom.
    expect(rowsChange('1000', '1300', s1.messagesByChannel['c'] ?? [])).toBe('replaced');
  });

  it('a gap page still in flight when the present lands is dropped', () => {
    const s0 = jumped();
    const frontier = s0.tailFrontier['c']!;
    const s1 = run(s0, { type: 'MESSAGES_SET', channelId: 'c', messages: range(210, 259), reachesTail: true });
    const s2 = run(s1, { type: 'MESSAGES_MERGE', channelId: 'c', messages: range(50, 99), from: frontier });
    expect(s2).toBe(s1);
  });
});

describe("the reader's own send going in (isOwnSendGoingIn)", () => {
  const none = new Set<string>();
  it('is their new placeholder at the end', () => {
    expect(isOwnSendGoingIn('own', 'local-9', none)).toBe(true);
  });
  it("isn't a bubble that was already there and became the last row", () => {
    // A failed send's Retry bubble, sorted below the rows a refocus brought.
    expect(isOwnSendGoingIn('own', 'local-1', new Set(['local-1']))).toBe(false);
    // A new placeholder going in beside an older one still is.
    expect(isOwnSendGoingIn('own', 'local-2', new Set(['local-1']))).toBe(true);
  });
  it("isn't a row of theirs that arrives already sent, nor anyone else's", () => {
    expect(isOwnSendGoingIn('own', '1200', none)).toBe(false);
    expect(isOwnSendGoingIn('other', 'local-9', none)).toBe(false);
    expect(isOwnSendGoingIn(null, 'local-9', none)).toBe(false);
    expect(isOwnSendGoingIn('own', null, none)).toBe(false);
  });
  it('unsentIds picks out the placeholders', () => {
    expect([...unsentIds([{ id: '1' }, { id: 'local-1' }, { id: '22' }, { id: 'fwd-3' }])]).toEqual(['local-1', 'fwd-3']);
    expect(unsentIds(null).size).toBe(0);
  });
});
