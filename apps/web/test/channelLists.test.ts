import { describe, expect, it } from 'vitest';
import type { Channel } from '@zekktris/client';
import { askedInPeace, byPlace, isWithin, sameOrder, withChannel, withOrder } from '../src/lib/channelLists';

const ch = (id: string, over: Partial<Channel> = {}): Channel =>
  ({ id, type: 'guild_text', name: id, position: 0, parentId: null, ...over }) as Channel;

const cat = ch('cat', { type: 'guild_category', restricted: true, permissions: '3' });

describe('withChannel', () => {
  const list = [ch('a', { permissions: '7', parentId: 'cat' }), ch('b', { restricted: true, permissions: '5' }), cat];

  it('takes over the change but keeps the lock and the rights, which no event has', () => {
    const next = withChannel(list, ch('b', { name: 'new' }));
    expect(next[1]).toMatchObject({ name: 'new', restricted: true, permissions: '5' });
    expect(next[0]).toBe(list[0]);
    expect(withChannel(list, ch('a', { parentId: 'cat' }))[0]).toMatchObject({ restricted: undefined, permissions: '7' });
  });

  it('has them from the category when the channel went to another one', () => {
    expect(withChannel(list, ch('b', { parentId: 'cat' }))[1]).toMatchObject({ restricted: true, permissions: '3' });
    expect(withChannel(list, ch('a'))[0]).toMatchObject({ restricted: undefined, permissions: undefined });
  });

  it('adds a channel that is new', () => {
    const next = withChannel(list, ch('c', { parentId: 'cat' }));
    expect(next.map((c) => c.id)).toEqual(['a', 'b', 'cat', 'c']);
    expect(next[3]).toMatchObject({ restricted: true, permissions: '3' });
  });
});

describe('sameOrder', () => {
  const at = (id: string, position: number, parentId: string | null = null) => ch(id, { position, parentId });
  const list = [at('a', 0), at('b', 1), at('c', 0, 'cat'), at('d', 1, 'cat'), { ...cat, position: 0 }];

  it('goes by what is shown, not by the numbers behind it', () => {
    expect(sameOrder(list, [...list].reverse())).toBe(true);
    expect(sameOrder(list, [at('a', 3), at('b', 3), at('c', 5, 'cat'), at('d', 9, 'cat'), { ...cat, position: 7 }])).toBe(true);
  });

  it('is false when two changed places, or one is in another category', () => {
    expect(sameOrder(list, withOrder(list, [{ id: 'a', position: 2 }]))).toBe(false);
    const out = [{ id: 'd', position: 0, parentId: null }, { id: 'a', position: 1 }, { id: 'b', position: 2 }];
    expect(sameOrder(list, withOrder(list, out))).toBe(false);
    const two = [...list, ch('zoo', { type: 'guild_category', position: 1 })];
    expect(sameOrder(two, withOrder(two, [{ id: 'zoo', position: 0 }, { id: 'cat', position: 1 }]))).toBe(false);
  });

  it('leaves out what is in one of the lists only', () => {
    expect(sameOrder(list, list.slice(1))).toBe(true);
    expect(sameOrder(list.slice(1), [at('new', 0), ...list])).toBe(true);
  });
});

describe('withOrder', () => {
  const list = [ch('a', { permissions: '7', parentId: 'cat' }), ch('b', { permissions: '7' }), ch('c'), cat];

  it('moves what changed and leaves the rest alone', () => {
    const next = withOrder(list, [
      { id: 'a', position: 3 },
      { id: 'b', position: 1, parentId: 'cat' },
    ]);
    expect(next[0]).toMatchObject({ position: 3, parentId: 'cat', permissions: '7' });
    expect(next[1]).toMatchObject({ position: 1, parentId: 'cat', restricted: true, permissions: '3' });
    expect(next[2]).toBe(list[2]);
  });

  it('knows leaving a category from staying in it', () => {
    const [a] = withOrder(list, [{ id: 'a', position: 0, parentId: null }]);
    expect(a).toMatchObject({ parentId: null, restricted: undefined, permissions: undefined });
  });
});

it('puts equal positions in the order the channels were made', () => {
  const list = [ch('100', { position: 1 }), ch('99', { position: 1 }), ch('200')];
  expect(list.sort(byPlace).map((c) => c.id)).toEqual(['200', '99', '100']);
});

it('finds what lies in a category, down to the threads of its channels', () => {
  const list = [ch('cat'), ch('text', { parentId: 'cat' }), ch('thread', { parentId: 'text' }), ch('loose')];
  expect(isWithin(list, 'cat', 'cat')).toBe(true);
  expect(isWithin(list, 'text', 'cat')).toBe(true);
  expect(isWithin(list, 'thread', 'cat')).toBe(true);
  expect(isWithin(list, 'loose', 'cat')).toBe(false);
  expect(isWithin(list, 'gone', 'cat')).toBe(false);
  expect(isWithin(list, undefined, 'cat')).toBe(false);
});

describe('askedInPeace', () => {
  /** Something changes while each of the first few answers is on its way. */
  function asking(changes: number) {
    let state = 0;
    let asked = 0;
    const ask = async () => {
      if (++asked <= changes) state++;
      return asked;
    };
    return askedInPeace(ask, () => state);
  }

  it('asks once if nothing changes meanwhile', async () => {
    expect(await asking(0)).toBe(1);
  });

  it('asks again if something did, but not for ever', async () => {
    expect(await asking(1)).toBe(2);
    expect(await asking(2)).toBe(3);
    expect(await asking(100)).toBe(3);
  });

  it('says so when it fails', async () => {
    await expect(askedInPeace(() => Promise.reject(new Error('offline')), () => 0)).rejects.toThrow('offline');
  });
});
