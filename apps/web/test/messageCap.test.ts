import { describe, it, expect } from 'vitest';
import type { Message } from '@zekktris/client';
import { appStateReducer, initialAppState, windowFrontStamp } from '../src/state/AppState';

// The store keeps a closed chat's newest 200 rows, but never trims the chat
// on screen: the trim drops the oldest rows, which are the ones a reader
// scrolled up into its history is reading. Trimmed by each message to
// arrive, the paged-in history vanished under them and the list jumped on to
// newer messages ("it pushes me back down to where I can't see previous
// messages").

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
const list = (s: State) => s.messagesByChannel['c'] ?? [];
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));
// The newest 50, then four older pages paged in on scroll-up: 250 rows.
const pagedIn = (s: State) =>
  run(
    s,
    { type: 'MESSAGES_SET', channelId: 'c', messages: range(200, 249), reachesTail: true },
    { type: 'MESSAGES_PREPEND', channelId: 'c', messages: range(150, 199) },
    { type: 'MESSAGES_PREPEND', channelId: 'c', messages: range(100, 149) },
    { type: 'MESSAGES_PREPEND', channelId: 'c', messages: range(50, 99) },
    { type: 'MESSAGES_PREPEND', channelId: 'c', messages: range(0, 49) },
  );
const append = (n: number): Action => ({ type: 'MESSAGE_APPEND', channelId: 'c', message: msg(n) });

describe('the chat on screen keeps the history paged into it', () => {
  it('trims a closed chat to its newest 200 when a message arrives', () => {
    const s = run(pagedIn(initialAppState), append(250));
    expect(list(s)).toHaveLength(200);
    expect(list(s)[0]!.content).toBe('m51');
    expect(list(s).at(-1)!.content).toBe('m250');
  });

  it('keeps every row of the chat on screen as messages arrive', () => {
    const open = run(initialAppState, { type: 'CHANNEL_ON_SCREEN', channelId: 'c', onScreen: true });
    const s = run(pagedIn(open), append(250), append(251));
    expect(list(s)).toHaveLength(252);
    expect(list(s)[0]!.content).toBe('m0');
    expect(list(s).at(-1)!.content).toBe('m251');
  });

  it('trims it again once it is closed', () => {
    const open = run(initialAppState, { type: 'CHANNEL_ON_SCREEN', channelId: 'c', onScreen: true });
    const s = run(
      pagedIn(open),
      append(250),
      { type: 'CHANNEL_ON_SCREEN', channelId: 'c', onScreen: false },
      append(251),
    );
    expect(list(s)).toHaveLength(200);
    expect(list(s).at(-1)!.content).toBe('m251');
  });

  it('only holds the chat on screen', () => {
    const s = run(
      initialAppState,
      { type: 'CHANNEL_ON_SCREEN', channelId: 'other', onScreen: true },
    );
    expect(list(run(pagedIn(s), append(250)))).toHaveLength(200);
  });

  it('returns the same state when nothing changes', () => {
    const open = run(initialAppState, { type: 'CHANNEL_ON_SCREEN', channelId: 'c', onScreen: true });
    expect(appStateReducer(open, { type: 'CHANNEL_ON_SCREEN', channelId: 'c', onScreen: true })).toBe(open);
    expect(appStateReducer(initialAppState, { type: 'CHANNEL_ON_SCREEN', channelId: 'c', onScreen: false })).toBe(
      initialAppState,
    );
  });

  it('starts empty again after a sign-out', () => {
    const open = run(initialAppState, { type: 'CHANNEL_ON_SCREEN', channelId: 'c', onScreen: true });
    expect(run(open, { type: 'RESET' }).onScreenChannels.size).toBe(0);
  });
});

// The list trims the open chat itself, back to the newest 200, while its
// reader is at the bottom (MessageView's maybeTrim): an open chat no longer
// grows without end over a long session.
describe('the open chat trimmed from the list', () => {
  const open = () => run(initialAppState, { type: 'CHANNEL_ON_SCREEN', channelId: 'c', onScreen: true });
  const trim = (keep = 200): Action => ({ type: 'MESSAGES_TRIM', channelId: 'c', keep });

  it('keeps the newest rows', () => {
    const s = run(pagedIn(open()), append(250), trim());
    expect(list(s)).toHaveLength(200);
    expect(list(s)[0]!.content).toBe('m51');
    expect(list(s).at(-1)!.content).toBe('m250');
  });

  it('changes nothing for a list already that short', () => {
    const s = run(open(), { type: 'MESSAGES_SET', channelId: 'c', messages: range(0, 49), reachesTail: true });
    expect(appStateReducer(s, trim())).toBe(s);
  });

  it('waits while an older page is on its way', () => {
    const s = run(pagedIn(open()), { type: 'LOADING_OLDER_BEGIN', channelId: 'c' });
    expect(appStateReducer(s, trim())).toBe(s);
  });

  it('lets scrolling up page the dropped history back in', () => {
    // The whole history loaded: no more older pages to ask for...
    const s = run(
      pagedIn(open()),
      { type: 'MESSAGES_PREPEND', channelId: 'c', messages: [], reachedHead: true },
    );
    expect(s.olderExhausted.has('c')).toBe(true);
    // ...until the oldest rows are dropped.
    expect(run(s, trim()).olderExhausted.has('c')).toBe(false);
  });

  it('a closed chat trimmed by an arrival can page its history back in too', () => {
    const s = run(
      pagedIn(initialAppState),
      { type: 'MESSAGES_PREPEND', channelId: 'c', messages: [], reachedHead: true },
      append(250),
    );
    expect(list(s)).toHaveLength(200);
    expect(s.olderExhausted.has('c')).toBe(false);
  });
});

// An older page still on its way when the window is replaced (a jump, the
// present after a send from a gapped window) was fetched for rows that are
// gone: prepended onto the new window it would join rows it doesn't border.
describe('an older page fetched for a window since replaced', () => {
  // The page is asked for under the window's stamp (windowFrontStamp) and
  // goes in only while it holds: rows replaced or trimmed away meanwhile
  // leave it bordering rows that are gone, a hole nothing marks or fills.
  const setAt = (from: number, to: number): Action => ({
    type: 'MESSAGES_SET',
    channelId: 'c',
    messages: range(from, to),
    reachesTail: true,
  });
  const olderPage = (front: string): Action => ({
    type: 'MESSAGES_PREPEND',
    channelId: 'c',
    messages: range(0, 49),
    reachedHead: false,
    front,
  });

  it('goes in when the window is the one it was asked for', () => {
    const s = run(initialAppState, setAt(50, 99));
    const next = run(s, olderPage(windowFrontStamp(s, 'c')));
    expect(list(next)).toHaveLength(100);
    expect(list(next)[0]!.id).toBe('1000');
  });

  it('goes in when the oldest rows were deleted meanwhile: it borders the next', () => {
    const s = run(initialAppState, setAt(50, 99));
    const front = windowFrontStamp(s, 'c');
    const next = run(
      s,
      { type: 'MESSAGE_REMOVE', channelId: 'c', messageId: '1050' },
      { type: 'MESSAGES_REMOVE_BULK', channelId: 'c', messageIds: ['1051', '1052'] },
      olderPage(front),
    );
    expect(list(next)).toHaveLength(97);
    expect(list(next)[49]!.id).toBe('1049');
    expect(list(next)[50]!.id).toBe('1053');
  });

  it('is dropped once the window was replaced', () => {
    const s0 = run(initialAppState, setAt(50, 99));
    const front = windowFrontStamp(s0, 'c');
    // The present replaced the window while the page was on its way.
    const s = run(s0, setAt(200, 249));
    expect(appStateReducer(s, olderPage(front))).toBe(s);
  });

  it('is dropped once the list was trimmed', () => {
    const s0 = run(initialAppState, setAt(50, 99));
    const front = windowFrontStamp(s0, 'c');
    const s = run(s0, { type: 'MESSAGES_TRIM', channelId: 'c', keep: 48 });
    expect(list(s)[0]!.id).toBe('1052');
    expect(appStateReducer(s, olderPage(front))).toBe(s);
  });

  it('is dropped once a closed chat was capped by an append', () => {
    const s0 = run(initialAppState, setAt(50, 249));
    const front = windowFrontStamp(s0, 'c');
    const s = run(s0, append(250));
    expect(list(s)[0]!.id).toBe('1051');
    expect(appStateReducer(s, olderPage(front))).toBe(s);
  });

  it('is dropped after a sign-out, even for rows that only arrived live', () => {
    const s0 = run(initialAppState, append(60));
    const front = windowFrontStamp(s0, 'c');
    const s = run(s0, { type: 'RESET' }, append(61));
    expect(list(s)).toHaveLength(1);
    expect(appStateReducer(s, olderPage(front))).toBe(s);
  });
});
