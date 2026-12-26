import { describe, it, expect } from 'vitest';
import type { Message } from '@zekktris/client';
import { appStateReducer, initialAppState } from '../src/state/AppState';

// A MESSAGE_CREATE echo is reconciled with an optimistic placeholder by its
// nonce. Every member of the channel gets that nonce, and anyone can send any
// nonce: only OUR placeholder (a `local-` row by the same author) may be
// replaced. And a mention the read marker already covers isn't badged again.

type State = typeof initialAppState;
type Action = Parameters<typeof appStateReducer>[1];

function msg(id: string, extra: Partial<Message> = {}): Message {
  return {
    id,
    channelId: 'c',
    authorId: 'me',
    author: null,
    type: 'default',
    content: `m${id}`,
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
    createdAt: '2026-12-12T12:00:00.000Z',
    ...extra,
  };
}

const run = (state: State, ...actions: Action[]): State => actions.reduce((s, a) => appStateReducer(s, a), state);
const rows = (s: State) => (s.messagesByChannel['c'] ?? []).map((m) => `${m.id}:${m.content}`);

describe('an echo replaces only our own placeholder', () => {
  const loaded = (...messages: Message[]) =>
    run(initialAppState, { type: 'MESSAGES_SET', channelId: 'c', messages });

  it("replaces our `local-` placeholder in place", () => {
    const s = run(
      loaded(msg('100', { authorId: 'them' }), msg('local-1', { content: 'hi' })),
      { type: 'MESSAGE_APPEND', channelId: 'c', message: msg('200', { nonce: 'local-1', content: 'hi' }) },
    );
    expect(rows(s)).toEqual(['100:m100', '200:hi']);
  });

  it("never replaces a real message whose id someone sent as a nonce", () => {
    const s = run(
      loaded(msg('100', { content: 'theirs' })),
      { type: 'MESSAGE_APPEND', channelId: 'c', message: msg('200', { authorId: 'them', nonce: '100', content: 'x' }) },
    );
    expect(rows(s)).toEqual(['100:theirs', '200:x']);
  });

  it("never replaces our placeholder with someone else's message carrying its nonce", () => {
    const s = run(
      loaded(msg('local-1', { content: 'mine' })),
      { type: 'MESSAGE_APPEND', channelId: 'c', message: msg('200', { authorId: 'them', nonce: 'local-1', content: 'x' }) },
    );
    expect(rows(s)).toEqual(['local-1:mine', '200:x']);
  });
});

describe('a send whose answer and echo were both lost', () => {
  it("is over once a page has its message: the failed bubble goes", () => {
    const failed = msg('local-1', { content: 'hi', failed: true });
    const other = msg('local-2', { content: 'never sent', failed: true });
    const s = run(
      initialAppState,
      { type: 'MESSAGES_SET', channelId: 'c', messages: [msg('100', { authorId: 'them' }), failed, other] },
      {
        type: 'MESSAGES_SET',
        channelId: 'c',
        messages: [msg('100', { authorId: 'them' }), msg('200', { nonce: 'local-1', content: 'hi' })],
      },
    );
    expect(rows(s)).toEqual(['100:m100', '200:hi', 'local-2:never sent']);
  });
});

describe('a mention the read marker already covers', () => {
  const at = (lastMessageId: string | null, mentionCount = 0) =>
    run(initialAppState, { type: 'READ_STATE_UPSERT', readState: { channelId: 'c', lastMessageId, mentionCount } });

  it('is not badged again (an ack beat its echo)', () => {
    expect(run(at('500'), { type: 'MENTION_INCREMENT', channelId: 'c', messageId: '500' }).readStateByChannel['c']?.mentionCount).toBe(0);
    expect(run(at('600'), { type: 'MENTION_INCREMENT', channelId: 'c', messageId: '500' }).readStateByChannel['c']?.mentionCount).toBe(0);
  });

  it('is badged when it is newer than the marker, or there is none', () => {
    expect(run(at('499', 2), { type: 'MENTION_INCREMENT', channelId: 'c', messageId: '500' }).readStateByChannel['c']?.mentionCount).toBe(3);
    expect(run(at(null), { type: 'MENTION_INCREMENT', channelId: 'c', messageId: '500' }).readStateByChannel['c']?.mentionCount).toBe(1);
    expect(run(initialAppState, { type: 'MENTION_INCREMENT', channelId: 'c', messageId: '500' }).readStateByChannel['c']).toEqual({
      channelId: 'c',
      lastMessageId: null,
      mentionCount: 1,
    });
  });
});
