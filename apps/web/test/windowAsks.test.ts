import { describe, it, expect } from 'vitest';
import { createWindowAsks } from '../src/lib/windowAsks';

// The latest of the reader's asks for a chat's window wins whichever answer
// lands first, and background loads give way to the reader's. A present
// load landing after the jump the reader made next threw them to the bottom;
// a poll's first load landing after a deep-linked jump replaced the jump's
// window with the newest page.

describe('window asks', () => {
  it('drops an answer to an ask a later ask replaced', () => {
    const w = createWindowAsks();
    const present = w.ask('c'); // the down arrow in a gapped window
    const jump = w.ask('c'); // then a reply quote, before the present lands
    expect(w.isCurrent('c', present)).toBe(false);
    expect(w.isCurrent('c', jump)).toBe(true);
  });

  it('keeps each chat to its own asks', () => {
    const w = createWindowAsks();
    const a = w.ask('a');
    w.ask('b');
    expect(w.isCurrent('a', a)).toBe(true);
  });

  it('lets a background load land when the reader asked for nothing meanwhile', () => {
    const w = createWindowAsks();
    const seen = w.current('c'); // the poll's first load, no ask of its own
    expect(seen).toBeUndefined();
    expect(w.isCurrent('c', seen)).toBe(true);
  });

  it('drops a background load the reader asked for a window during', () => {
    const w = createWindowAsks();
    const seen = w.current('c');
    w.ask('c'); // a jump while the poll's page was on its way
    expect(w.isCurrent('c', seen)).toBe(false);
  });

  it('a background load never replaces the reader ask it started after', () => {
    const w = createWindowAsks();
    const jump = w.ask('c');
    w.started('c');
    // The poll fires while the jump's window is on its way: it skips.
    expect(w.loading('c')).toBe(true);
    w.ended('c');
    expect(w.loading('c')).toBe(false);
    expect(w.isCurrent('c', jump)).toBe(true);
  });

  it('counts overlapping loads', () => {
    const w = createWindowAsks();
    w.started('c');
    w.started('c');
    w.ended('c');
    expect(w.loading('c')).toBe(true);
    w.ended('c');
    expect(w.loading('c')).toBe(false);
    // An extra end never goes negative.
    w.ended('c');
    w.started('c');
    expect(w.loading('c')).toBe(true);
  });

  it('supersedes a jump still on its way when the reader asks for something with nothing to load', () => {
    const w = createWindowAsks();
    const jump = w.ask('c', 'around'); // a reply quote clicked
    w.started('c');
    // Then the down arrow, in a window that reaches the newest.
    expect(w.supersedeJump('c')).toBe(true);
    expect(w.isCurrent('c', jump)).toBe(false);
    w.ended('c');
  });

  it('leaves a landed jump, a present load and a quiet chat alone', () => {
    const w = createWindowAsks();
    // Nothing asked yet.
    expect(w.supersedeJump('c')).toBe(false);
    // A jump whose rows were here already: nothing on its way.
    const jump = w.ask('c', 'around');
    expect(w.supersedeJump('c')).toBe(false);
    expect(w.isCurrent('c', jump)).toBe(true);
    // The present on its way (the reader's own ask, not a jump).
    const present = w.ask('c');
    w.started('c');
    expect(w.supersedeJump('c')).toBe(false);
    expect(w.isCurrent('c', present)).toBe(true);
    w.ended('c');
  });
});
