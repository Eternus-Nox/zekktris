import { describe, expect, it } from 'vitest';
import type { Guild, GuildFolder } from '@zekktris/client';
import { buildRailEntries } from '../src/lib/guildFolders';
import { RAIL_END, landing, landingFolder, moveInRail, railFolders, railOrder, type Landing } from '../src/lib/railMoves';

const folder = (id: string, ...guildIds: string[]): GuildFolder => ({ id, name: id, color: null, guildIds });
const build = (order: string[], folders: GuildFolder[]) => buildRailEntries(order.map((id) => ({ id }) as Guild), folders);
/** As it looks: `['a', ['b', 'c']]` is a server and a folder with two. */
const look = (bar: ReturnType<typeof build>) =>
  bar.map((e) => (e.kind === 'guild' ? e.guild.id : e.guilds.map((g) => g.id)));

const FOLDERS = [folder('games', 'b', 'c'), folder('work', 'e')];
const ORDER = ['a', 'b', 'c', 'd', 'e'];
const BAR = build(ORDER, FOLDERS);
const TOP = 0.1;
const UPPER = 0.4;
const LOWER = 0.6;
const BOTTOM = 0.9;

/** Drags `source` over a tile and lets go: the bar it leaves, as it is saved and read again. */
function drop(source: string, over: string, depth: number, open = true) {
  const to = landing(BAR, source, { id: over, depth }, () => open);
  if (!to) return null;
  const bar = moveInRail(BAR, source, to);
  const saved = look(build(railOrder(bar), railFolders(bar, FOLDERS)));
  expect(saved).toEqual(look(bar));
  return saved;
}

describe('dragging a server', () => {
  it('goes beside another one, up and down', () => {
    expect(look(BAR)).toEqual(['a', ['b', 'c'], 'd', ['e']]);
    expect(drop('a', 'd', LOWER)).toEqual([['b', 'c'], 'd', 'a', ['e']]);
    expect(drop('a', 'd', UPPER)).toEqual([['b', 'c'], 'a', 'd', ['e']]);
    expect(drop('d', 'a', UPPER)).toEqual(['d', 'a', ['b', 'c'], ['e']]);
    expect(look(BAR)).toEqual(['a', ['b', 'c'], 'd', ['e']]);
  });

  it('goes into an open folder, where the line is', () => {
    expect(drop('d', 'b', UPPER)).toEqual(['a', ['d', 'b', 'c'], ['e']]);
    expect(drop('d', 'b', LOWER)).toEqual(['a', ['b', 'd', 'c'], ['e']]);
    expect(drop('d', 'c', LOWER)).toEqual(['a', ['b', 'c', 'd'], ['e']]);
    // Below the folder's own tile the first place in it begins.
    expect(landing(BAR, 'd', { id: 'games', depth: LOWER }, () => true)).toEqual({ id: 'b', position: 'before' });
  });

  it('goes out of its folder, and from one into another', () => {
    expect(drop('b', 'a', UPPER)).toEqual(['b', 'a', ['c'], 'd', ['e']]);
    expect(drop('c', 'd', UPPER)).toEqual(['a', ['b'], 'c', 'd', ['e']]);
    expect(drop('b', 'e', LOWER)).toEqual(['a', ['c'], 'd', ['e', 'b']]);
  });

  it('moves within its folder', () => {
    expect(drop('b', 'c', LOWER)).toEqual(['a', ['c', 'b'], 'd', ['e']]);
    expect(drop('c', 'games', LOWER)).toEqual(['a', ['c', 'b'], 'd', ['e']]);
  });

  it('goes above a folder, and behind one at the end of the bar', () => {
    expect(drop('d', 'games', UPPER)).toEqual(['a', 'd', ['b', 'c'], ['e']]);
    expect(drop('b', 'games', UPPER)).toEqual(['a', 'b', ['c'], 'd', ['e']]);
    expect(drop('a', 'e', LOWER)).toEqual([['b', 'c'], 'd', ['e', 'a']]);
    expect(drop('a', RAIL_END, UPPER)).toEqual([['b', 'c'], 'd', ['e'], 'a']);
  });

  it('goes above, into or below a closed folder', () => {
    expect(drop('d', 'games', TOP, false)).toEqual(['a', 'd', ['b', 'c'], ['e']]);
    expect(drop('d', 'games', UPPER, false)).toEqual(['a', ['b', 'c', 'd'], ['e']]);
    expect(drop('d', 'games', LOWER, false)).toEqual(['a', ['b', 'c', 'd'], ['e']]);
    expect(drop('a', 'games', BOTTOM, false)).toEqual([['b', 'c'], 'a', 'd', ['e']]);
  });

  it('takes its folder away if it was the last one in it', () => {
    expect(drop('e', 'd', LOWER)).toEqual(['a', ['b', 'c'], 'd', 'e']);
    // Above the tile of the very folder that goes.
    expect(drop('e', 'work', UPPER)).toEqual(['a', ['b', 'c'], 'd', 'e']);
    expect(drop('e', RAIL_END, UPPER)).toEqual(['a', ['b', 'c'], 'd', 'e']);
  });

  it('lands nowhere on itself', () => {
    expect(drop('a', 'a', LOWER)).toBeNull();
    expect(drop('b', 'b', UPPER)).toBeNull();
    // It is the first one in the folder already.
    expect(drop('b', 'games', LOWER)).toBeNull();
  });

  it('knows the folder it would be in', () => {
    const into = (source: string, over: string, depth: number, open = true) =>
      landingFolder(BAR, landing(BAR, source, { id: over, depth }, () => open)!);
    expect(into('d', 'c', LOWER)).toBe('games');
    expect(into('d', 'games', LOWER)).toBe('games');
    expect(into('d', 'games', LOWER, false)).toBe('games');
    expect(into('d', 'games', TOP, false)).toBeUndefined();
    expect(into('b', 'd', UPPER)).toBeUndefined();
    expect(into('b', RAIL_END, UPPER)).toBeUndefined();
  });
});

describe('dragging a folder', () => {
  it('takes all that is in it along, and never into another one', () => {
    expect(drop('games', 'a', UPPER)).toEqual([['b', 'c'], 'a', 'd', ['e']]);
    expect(drop('games', 'd', LOWER)).toEqual(['a', 'd', ['b', 'c'], ['e']]);
    expect(drop('games', 'work', UPPER)).toEqual(['a', 'd', ['b', 'c'], ['e']]);
    expect(drop('games', 'work', LOWER)).toEqual(['a', 'd', ['e'], ['b', 'c']]);
    expect(drop('games', 'e', UPPER)).toEqual(['a', 'd', ['e'], ['b', 'c']]);
    expect(drop('work', 'b', UPPER)).toEqual(['a', ['b', 'c'], ['e'], 'd']);
    expect(drop('games', RAIL_END, UPPER)).toEqual(['a', 'd', ['e'], ['b', 'c']]);
  });

  it('lands nowhere on itself or its own servers', () => {
    expect(drop('games', 'games', LOWER)).toBeNull();
    expect(drop('games', 'c', LOWER)).toBeNull();
  });
});

describe('what is saved', () => {
  it('is only what changed', () => {
    // Out of the folder's end to right behind it: the order stays, the folder doesn't.
    const out = moveInRail(BAR, 'c', { id: 'd', position: 'before' });
    expect(railOrder(out)).toEqual(ORDER);
    expect(railFolders(out, FOLDERS)).toEqual([folder('games', 'b'), FOLDERS[1]]);
    // Outside of folders: they stay the same list.
    const up = moveInRail(BAR, 'd', { id: 'a', position: 'before' });
    expect(railFolders(up, FOLDERS)).toBe(FOLDERS);
  });

  it('keeps servers that are not in the bar in their folder, behind the others', () => {
    const folders = [folder('games', 'left', 'b', 'c'), folder('gone', 'old')];
    const bar = moveInRail(build(['a', 'b', 'c'], folders), 'a', { id: 'c', position: 'before' });
    expect(railFolders(bar, folders)).toEqual([folder('games', 'b', 'a', 'c', 'left'), folders[1]]);
  });

  it('is nothing if the server, or what it was dropped beside, is gone meanwhile', () => {
    for (const [source, id] of [['left', 'a'], ['a', 'left']] as const) {
      const bar = moveInRail(BAR, source, { id, position: 'after' });
      expect(railOrder(bar)).toEqual(ORDER);
      expect(railFolders(bar, FOLDERS)).toBe(FOLDERS);
    }
    // Dragged as a folder beside a server that is in another one by now.
    expect(look(moveInRail(BAR, 'work', { id: 'b', position: 'before' }))).toEqual(['a', ['e'], ['b', 'c'], 'd']);
  });

  it('never loses or doubles a server, whatever is dropped where', () => {
    const tiles = [...ORDER, 'games', 'work', RAIL_END];
    for (const source of tiles) {
      for (const over of tiles) {
        for (const depth of [-1, TOP, UPPER, LOWER, BOTTOM, 2]) {
          for (const open of [true, false]) {
            const to: Landing | null = landing(BAR, source, { id: over, depth }, () => open);
            const bar = to ? moveInRail(BAR, source, to) : BAR;
            expect([...railOrder(bar)].sort()).toEqual(ORDER);
            expect(look(build(railOrder(bar), railFolders(bar, FOLDERS)))).toEqual(look(bar));
          }
        }
      }
    }
  });
});
