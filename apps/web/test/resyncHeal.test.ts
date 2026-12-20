import { describe, it, expect } from 'vitest';
import type { Message } from '@zekktris/client';
import { appStateReducer, initialAppState, windowFrontStamp, windowSetStamp } from '../src/state/AppState';

// A reconnect that has to IDENTIFY again replays no edits, deletes,
// reactions or receipts, so the open chat is healed (resyncChannelWindow):
// the 50 rows around its newest row are fetched again and put in place of
// the stale ones. Replaced outright, the window kept only those 50: the
// history a reader had paged in above them was thrown away under them, the
// rows they were reading included. The heal keeps every row above its page.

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
const idsOf = (rows: Message[]) => rows.map((m) => m.id);
// The newest 50, then two older pages paged in on scroll-up: rows 100..249.
const history = (s: State) =>
  run(
    s,
    { type: 'MESSAGES_SET', channelId: 'c', messages: range(200, 249), reachesTail: true },
    { type: 'MESSAGES_PREPEND', channelId: 'c', messages: range(150, 199), reachedHead: false },
    { type: 'MESSAGES_PREPEND', channelId: 'c', messages: range(100, 149), reachedHead: false },
  );
// The heal's page: around the newest row held (25 older, the row, then newer).
const heal = (messages: Message[]): Action => ({ type: 'MESSAGES_SET', channelId: 'c', messages, keepOlder: true });

describe('a reconnect heal of the chat on screen', () => {
  it('keeps the history paged in above its page', () => {
    const s = run(history(initialAppState), heal(range(224, 249)));
    expect(ids(s)).toEqual(idsOf(range(100, 249)));
  });

  it('puts its rows in place of the stale ones: an edit shows, a row deleted meanwhile goes', () => {
    const page = range(224, 249)
      .filter((m) => m.id !== '1230')
      .map((m) => (m.id === '1240' ? { ...m, content: 'edited', editedAt: '2026-12-17T12:05:00.000Z' } : m));
    const s = run(history(initialAppState), heal(page));
    expect(ids(s)).not.toContain('1230');
    expect(ids(s)[0]).toBe('1100');
    expect(ids(s)).toHaveLength(149);
    expect(s.messagesByChannel['c']!.find((m) => m.id === '1240')!.content).toBe('edited');
  });

  it('adds the messages that came while away (its newer half)', () => {
    const s = run(history(initialAppState), heal(range(224, 260)));
    expect(ids(s)).toEqual(idsOf(range(100, 260)));
  });

  it('keeps a send still on its way after its page', () => {
    const local = msg(0, { id: 'local-1', content: 'mine', authorId: 'me' });
    const s = run(
      history(initialAppState),
      { type: 'MESSAGE_APPEND', channelId: 'c', message: local },
      heal(range(224, 249)),
    );
    expect(ids(s)[0]).toBe('1100');
    expect(ids(s)[ids(s).length - 1]).toBe('local-1');
    expect(ids(s)).toHaveLength(151);
  });

  it('keeps the start of the conversation found', () => {
    const s0 = run(history(initialAppState), {
      type: 'MESSAGES_PREPEND',
      channelId: 'c',
      messages: range(90, 99),
      reachedHead: true,
    });
    expect(s0.olderExhausted.has('c')).toBe(true);
    const s = run(s0, heal(range(224, 249)));
    expect(s.olderExhausted.has('c')).toBe(true);
    expect(ids(s)[0]).toBe('1090');
  });

  it('moves the window stamp: an older page asked for before it is dropped, and asked for again', () => {
    const s0 = history(initialAppState);
    const front = windowFrontStamp(s0, 'c');
    const s = run(s0, heal(range(224, 249)));
    expect(windowFrontStamp(s, 'c')).not.toBe(front);
    expect(
      appStateReducer(s, { type: 'MESSAGES_PREPEND', channelId: 'c', messages: range(50, 99), front, reachedHead: false }),
    ).toBe(s);
  });

  it('a full load still replaces the window, history and all', () => {
    const s0 = run(history(initialAppState), {
      type: 'MESSAGES_PREPEND',
      channelId: 'c',
      messages: range(90, 99),
      reachedHead: true,
    });
    const s = run(s0, { type: 'MESSAGES_SET', channelId: 'c', messages: range(200, 249), reachesTail: true });
    expect(ids(s)).toEqual(idsOf(range(200, 249)));
    expect(s.olderExhausted.has('c')).toBe(false);
  });
});

describe('a heal in a jump window, and pages that land after a window changed', () => {
  // A jump far back: rows 500..549, the frontier its newest row, the gap
  // above it marked. A live row (900) goes in above the gap.
  const jumpWindow = (s: State) =>
    run(
      s,
      { type: 'MESSAGES_SET', channelId: 'c', messages: range(500, 549), preserveNewerSurvivors: false },
      { type: 'MESSAGE_APPEND', channelId: 'c', message: msg(900) },
    );

  it('a heal page wholly above the gap keeps the gap marked where it was', () => {
    const s = run(jumpWindow(initialAppState), heal(range(875, 900)));
    expect(ids(s)).toEqual(idsOf([...range(500, 549), ...range(875, 900)]));
    expect(s.tailGapped.has('c')).toBe(true);
    // Moved up to 1900, the next poll found the frontier at the tail and
    // cleared the mark: rows 550..874 missing with nothing to fetch them.
    expect(s.tailFrontier.c).toBe('1549');
  });

  it('a heal page reaching the frontier moves it to its newest row', () => {
    const s0 = run(
      initialAppState,
      { type: 'MESSAGES_SET', channelId: 'c', messages: range(500, 549), preserveNewerSurvivors: false },
      ...range(550, 560).map((message): Action => ({ type: 'MESSAGE_APPEND', channelId: 'c', message })),
    );
    const s = run(s0, heal(range(535, 560)));
    expect(ids(s)).toEqual(idsOf(range(500, 560)));
    expect(s.tailFrontier.c).toBe('1560');
  });

  it('drops a heal page whose window was replaced since it was asked for', () => {
    const s0 = history(initialAppState);
    const front = windowSetStamp(s0, 'c');
    // A reply jump landed between the heal's fetch and its page (its render
    // still to come: invisible to anything reading the rendered state).
    const s1 = run(s0, { type: 'MESSAGES_SET', channelId: 'c', messages: range(10, 59), preserveNewerSurvivors: false });
    const s = appStateReducer(s1, { type: 'MESSAGES_SET', channelId: 'c', messages: range(224, 249), keepOlder: true, front, anchorId: '1249' });
    expect(s).toBe(s1);
    expect(ids(s)).toEqual(idsOf(range(10, 59)));
  });

  it("drops a heal page whose anchor row is gone, and takes one whose window didn't change", () => {
    const s0 = history(initialAppState);
    const front = windowSetStamp(s0, 'c');
    const gone = run(s0, { type: 'MESSAGE_REMOVE', channelId: 'c', messageId: '1249' });
    expect(appStateReducer(gone, { type: 'MESSAGES_SET', channelId: 'c', messages: range(224, 248), keepOlder: true, front, anchorId: '1249' })).toBe(gone);
    const s = appStateReducer(s0, { type: 'MESSAGES_SET', channelId: 'c', messages: range(224, 249), keepOlder: true, front, anchorId: '1249' });
    expect(ids(s)).toEqual(idsOf(range(100, 249)));
  });

  it('a background first load lands only in a chat still not loaded', () => {
    const page: Action = { type: 'MESSAGES_SET', channelId: 'c', messages: range(950, 999), reachesTail: true, ifNotLoaded: true };
    // A jump's window landed first (dispatched, not yet rendered).
    const jumped = run(initialAppState, { type: 'MESSAGES_SET', channelId: 'c', messages: range(500, 549), preserveNewerSurvivors: false });
    expect(appStateReducer(jumped, page)).toBe(jumped);
    // Nothing loaded: it is the first load.
    const s = appStateReducer(initialAppState, page);
    expect(ids(s)).toEqual(idsOf(range(950, 999)));
    expect(s.loadedChannels.has('c')).toBe(true);
  });
});

describe('the newest page on a refocus', () => {
  const tail = (messages: Message[], full = messages.length >= 50): Action => ({
    type: 'MESSAGES_TAIL_PAGE',
    channelId: 'c',
    messages,
    full,
  });

  it('goes in after the rows held when it reaches back to them', () => {
    const s = run(history(initialAppState), tail(range(230, 279)));
    expect(ids(s)).toEqual(idsOf(range(100, 279)));
  });

  it('replaces the window when it is full and does not reach back: no silent hole', () => {
    // More than 50 messages came while the laptop slept: 250..349 missed.
    const s = run(history(initialAppState), tail(range(300, 349)));
    expect(ids(s)).toEqual(idsOf(range(300, 349)));
    expect(s.olderExhausted.has('c')).toBe(false);
    expect(s.tailGapped.has('c')).toBe(false);
  });

  it('goes in after the rows held when it came back short (the channel has no more)', () => {
    const s = run(history(initialAppState), tail(range(250, 260), false));
    expect(ids(s)).toEqual(idsOf(range(100, 260)));
  });

  it("in a jump window goes in above the gap, which stays marked", () => {
    const s0 = run(initialAppState, { type: 'MESSAGES_SET', channelId: 'c', messages: range(500, 549), preserveNewerSurvivors: false });
    const s = run(s0, tail(range(851, 900)));
    expect(ids(s)).toEqual(idsOf([...range(500, 549), ...range(851, 900)]));
    expect(s.tailGapped.has('c')).toBe(true);
    expect(s.tailFrontier.c).toBe('1549');
  });
});

describe('round 8: the heal and the refocus page, edge cases', () => {
  const tail = (messages: Message[], full = messages.length >= 50): Action => ({
    type: 'MESSAGES_TAIL_PAGE',
    channelId: 'c',
    messages,
    full,
  });

  it("a trim since the heal's fetch doesn't drop its page: edits and deletes still go in", () => {
    // 450 rows held, the reader back at the bottom: the trim comes with the
    // next message, while the heal's around page is on its way.
    const s0 = run(
      initialAppState,
      { type: 'MESSAGES_SET', channelId: 'c', messages: range(800, 849), reachesTail: true },
      ...[750, 700, 650, 600, 550, 500, 450, 400].map(
        (from): Action => ({ type: 'MESSAGES_PREPEND', channelId: 'c', messages: range(from, from + 49), reachedHead: false }),
      ),
    );
    expect(ids(s0)).toHaveLength(450);
    const front = windowSetStamp(s0, 'c');
    const s1 = run(s0, { type: 'MESSAGE_APPEND', channelId: 'c', message: msg(850) }, { type: 'MESSAGES_TRIM', channelId: 'c', keep: 200 });
    // The page: 845 edited, 840 deleted during the outage.
    const page = range(825, 850)
      .filter((m) => m.id !== '1840')
      .map((m) => (m.id === '1845' ? { ...m, content: 'edited' } : m));
    const s = run(s1, { type: 'MESSAGES_SET', channelId: 'c', messages: page, keepOlder: true, front, anchorId: '1850' });
    expect(ids(s)).toEqual(idsOf(range(651, 850).filter((m) => m.id !== '1840')));
    expect(s.messagesByChannel.c!.find((m) => m.id === '1845')!.content).toBe('edited');
  });

  it('a heal drops an anchor deleted during the outage (the page stops short of it)', () => {
    const s0 = run(initialAppState, { type: 'MESSAGES_SET', channelId: 'c', messages: range(0, 49), reachesTail: true });
    // 1049 unsent meanwhile: the server leaves it out, and has nothing newer.
    const s = run(s0, { ...heal(range(24, 48)), anchorId: '1049' } as Action);
    expect(ids(s)).toEqual(idsOf(range(0, 48)));
  });

  it('a heal keeps the newer rows that came live while it was on its way', () => {
    const s0 = run(initialAppState, { type: 'MESSAGES_SET', channelId: 'c', messages: range(0, 49), reachesTail: true });
    const s1 = run(s0, { type: 'MESSAGE_APPEND', channelId: 'c', message: msg(50) });
    const s = run(s1, { ...heal(range(24, 49)), anchorId: '1049' } as Action);
    expect(ids(s)).toEqual(idsOf(range(0, 50)));
  });

  it('a heal carries an unsent row from the list as it is, not a stale copy', () => {
    const local = { ...msg(0), id: 'local-1' };
    const s0 = run(
      initialAppState,
      { type: 'MESSAGES_SET', channelId: 'c', messages: range(0, 49), reachesTail: true },
      { type: 'MESSAGE_APPEND', channelId: 'c', message: local },
    );
    // The page doesn't carry it: the reducer keeps it, last.
    const s = run(s0, { ...heal(range(24, 49)), anchorId: '1049' } as Action);
    expect(ids(s)).toEqual([...idsOf(range(0, 49)), 'local-1']);
  });

  it('a heal in a gap with no frontier (an empty jump window) sets one, so the mark can clear', () => {
    const s0 = run(
      initialAppState,
      { type: 'MESSAGES_SET', channelId: 'c', messages: [], preserveNewerSurvivors: false },
      { type: 'MESSAGE_APPEND', channelId: 'c', message: msg(300) },
    );
    expect(s0.tailGapped.has('c')).toBe(true);
    expect(s0.tailFrontier.c).toBeUndefined();
    const s = run(s0, { ...heal(range(275, 300)), anchorId: '1300' } as Action);
    expect(s.tailFrontier.c).toBe('1300');
    const closed = run(s, { type: 'TAIL_REACHED', channelId: 'c', throughId: '1300' });
    expect(closed.tailGapped.has('c')).toBe(false);
  });

  it("the refocus page doesn't put rows older than a short window after its newest", () => {
    // A mention's window near the tail (26 rows), its gap closed by the poll.
    const s0 = run(
      initialAppState,
      { type: 'MESSAGES_SET', channelId: 'c', messages: range(975, 1000), preserveNewerSurvivors: false },
      { type: 'TAIL_REACHED', channelId: 'c', throughId: '2000' },
    );
    expect(s0.tailGapped.has('c')).toBe(false);
    const s = run(s0, tail(range(951, 1000)));
    expect(ids(s)).toEqual(idsOf(range(975, 1000)));
  });

  it('the refocus page fills a jump gap in order, under live rows that came above it', () => {
    const s0 = run(
      initialAppState,
      { type: 'MESSAGES_SET', channelId: 'c', messages: range(500, 549), preserveNewerSurvivors: false },
      { type: 'MESSAGE_APPEND', channelId: 'c', message: msg(590) },
      { type: 'MESSAGE_APPEND', channelId: 'c', message: msg(591) },
    );
    const s = run(s0, tail(range(542, 591)), { type: 'TAIL_REACHED', channelId: 'c', throughId: '1549' });
    expect(ids(s)).toEqual(idsOf(range(500, 591)));
    expect(s.tailGapped.has('c')).toBe(false);
  });

  it('a live row past a hole is no join: the refocus page replaces the window', () => {
    // Held up to 1273 (a heal's page), then live 1360 and 1361 past rows
    // never fetched; the newest page reaches back to 1312 only.
    const s0 = run(
      initialAppState,
      { type: 'MESSAGES_SET', channelId: 'c', messages: range(200, 273), reachesTail: true },
      { type: 'MESSAGE_APPEND', channelId: 'c', message: msg(360) },
      { type: 'MESSAGE_APPEND', channelId: 'c', message: msg(361) },
    );
    const s = run(s0, tail(range(312, 361)));
    expect(ids(s)).toEqual(idsOf(range(312, 361)));
    expect(s.tailGapped.has('c')).toBe(false);
  });

  it('a refocus page whose oldest row is held joins, in order, past a live row', () => {
    const s0 = run(
      initialAppState,
      { type: 'MESSAGES_SET', channelId: 'c', messages: range(200, 249), reachesTail: true },
      { type: 'MESSAGE_APPEND', channelId: 'c', message: msg(280) },
    );
    const s = run(s0, tail(range(240, 289)));
    expect(ids(s)).toEqual(idsOf(range(200, 289)));
  });
});


describe('round 9: unsent rows and message order', () => {
  const local = (id: string, extra: Partial<Message> = {}): Message => ({
    ...msg(0),
    id,
    authorId: 'me',
    content: 'unsent',
    ...extra,
  });
  const tail = (messages: Message[], full = messages.length >= 50): Action => ({
    type: 'MESSAGES_TAIL_PAGE',
    channelId: 'c',
    messages,
    full,
  });
  const serverIds = (s: State) => ids(s).filter((id) => /^\d+$/.test(id));
  const ascending = (s: State) => {
    const n = serverIds(s).map((id) => BigInt(id));
    return n.every((v, k) => k === 0 || n[k - 1]! < v);
  };
  const count = (s: State, id: string) => ids(s).filter((x) => x === id).length;

  it('a refocus page joining around a failed bubble keeps every row once, in order', () => {
    const s0 = run(
      initialAppState,
      { type: 'MESSAGES_SET', channelId: 'c', messages: range(100, 149), reachesTail: true },
      { type: 'MESSAGE_APPEND', channelId: 'c', message: local('local-1') },
      { type: 'MESSAGE_MARK_FAILED', channelId: 'c', localId: 'local-1' },
      { type: 'MESSAGE_APPEND', channelId: 'c', message: msg(150) },
      { type: 'MESSAGE_APPEND', channelId: 'c', message: msg(151) },
    );
    const s = run(s0, tail(range(105, 154)));
    expect(serverIds(s)).toEqual(idsOf(range(100, 154)));
    expect(count(s, 'local-1')).toBe(1);
    expect(s.messagesByChannel.c!.find((m) => m.id === 'local-1')!.failed).toBe(true);
  });

  it("a send that confirms in a jump window's gap leaves the later gap pages in order", () => {
    // An upload going when the reader jumped back: its bubble rides at the
    // window's end. The first gap page, the upload landing (in place), the
    // next gap page.
    const s0 = run(
      initialAppState,
      { type: 'MESSAGES_SET', channelId: 'c', messages: range(400, 449), reachesTail: true },
      { type: 'MESSAGE_APPEND', channelId: 'c', message: local('local-up') },
      { type: 'MESSAGES_SET', channelId: 'c', messages: range(0, 49), preserveNewerSurvivors: false },
    );
    expect(ids(s0)[ids(s0).length - 1]).toBe('local-up');
    const s1 = run(s0, { type: 'MESSAGES_MERGE', channelId: 'c', messages: range(50, 99), from: '1049' });
    const s2 = run(s1, {
      type: 'MESSAGE_REPLACE_LOCAL',
      channelId: 'c',
      localId: 'local-up',
      message: msg(450, { authorId: 'me' }),
    } as Action);
    // The poll moves the frontier on after each page (TAIL_ADVANCE).
    const s3 = run(
      s2,
      { type: 'TAIL_ADVANCE', channelId: 'c', from: '1049', to: '1099' },
      { type: 'MESSAGES_MERGE', channelId: 'c', messages: range(100, 149), from: '1099' },
    );
    expect(ascending(s3)).toBe(true);
    expect(serverIds(s3)).toEqual([...idsOf(range(0, 149)), '1450']);
    // And the refocus page in that window, the same way.
    const s4 = run(s3, tail(range(401, 450)));
    expect(ascending(s4)).toBe(true);
  });

  it('a heal with a failed bubble and live rows keeps every row once, in order', () => {
    const s0 = run(
      initialAppState,
      { type: 'MESSAGES_SET', channelId: 'c', messages: range(0, 49), reachesTail: true },
      { type: 'MESSAGE_APPEND', channelId: 'c', message: local('local-1', { failed: true }) },
      { type: 'MESSAGE_APPEND', channelId: 'c', message: msg(50) },
      { type: 'MESSAGE_APPEND', channelId: 'c', message: msg(61) },
      { type: 'MESSAGE_APPEND', channelId: 'c', message: msg(62) },
    );
    const s = run(s0, { ...heal(range(25, 60)), anchorId: '1050' } as Action);
    expect(serverIds(s)).toEqual(idsOf(range(0, 62)));
    expect(count(s, 'local-1')).toBe(1);
  });
});
