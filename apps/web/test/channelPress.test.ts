import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Channel } from '@zekktris/client';
import { watchPresses, type Drag } from '../src/lib/presses';
import { channelPresses, type DropTarget } from '../src/lib/useChannelDragReorder';

// Rows of 30 pixels under each other: first, second, a category, its channel.
const ROWS = ['first', 'second', 'cat', 'inside'];
const CHANNELS = [
  { id: 'first', type: 'guild_text', position: 0, parentId: null },
  { id: 'second', type: 'guild_text', position: 1, parentId: null },
  { id: 'cat', type: 'guild_category', position: 0, parentId: null },
  { id: 'inside', type: 'guild_text', position: 0, parentId: 'cat' },
] as Channel[];

class Row {
  dataset: Record<string, string>;
  captured: number | null = null;
  constructor(
    readonly id: string,
    readonly top: number,
  ) {
    this.dataset = { zkPress: id, zkDragId: id };
  }
  getBoundingClientRect = () => {
    const top = this.top - list.scrollTop;
    return { left: 0, right: 200, top, bottom: top + 30 };
  };
  setPointerCapture = (id: number) => void (this.captured = id);
}

/** Pressing on it presses the row at that height. */
class List extends EventTarget {
  rows = ROWS.map((id, i) => new Row(id, i * 30));
  scrollTop = 0;
  pressed: Row | undefined;
  closest = () => this.pressed ?? null;
  querySelectorAll = () => this.rows;
  getBoundingClientRect = () => ({ left: 0, right: 200, top: 0, bottom: 400 });
}

let list: List;
let now: number;
let stop: () => void;
let frame: (() => void) | undefined;
let drag: Drag<Channel, DropTarget> | null;
const args = { channels: CHANNELS, mayDrag: vi.fn(), onReorder: vi.fn(), onMenu: vi.fn(), onDrag: vi.fn() };

function send(target: EventTarget, type: string, props: object = {}): Event {
  const event = new Event(type, { cancelable: true });
  Object.defineProperty(event, 'timeStamp', { value: now });
  target.dispatchEvent(Object.assign(event, props));
  return event;
}

const pointer = (type: string, y: number, x: number, kind: string, finger = 1) =>
  send(type === 'pointerdown' ? list : document, type, {
    pointerId: finger,
    isPrimary: finger === 1,
    pointerType: kind,
    button: 0,
    clientX: x,
    clientY: y,
  });

function press(kind: 'mouse' | 'touch', y: number, finger = 1) {
  list.pressed = list.rows[Math.floor(y / 30)];
  pointer('pointerdown', y, 50, kind, finger);
}
const move = (y: number, x = 50) => pointer('pointermove', y, x, 'any');
const lift = (y: number) => pointer('pointerup', y, 50, 'any');
/** Whether a click there still counts. */
const click = () => !send(document, 'click').defaultPrevented;
/** Whether the browser may still scroll. */
const scrolls = () => !send(list, 'touchmove').defaultPrevented;

function wait(ms: number) {
  now += ms;
  vi.advanceTimersByTime(ms);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('document', new EventTarget());
  vi.stubGlobal('requestAnimationFrame', (next: () => void) => ((frame = next), 1));
  vi.stubGlobal('cancelAnimationFrame', () => (frame = undefined));
  vi.clearAllMocks();
  args.channels = CHANNELS;
  args.mayDrag.mockReturnValue(true);
  args.onMenu.mockReturnValue(true);
  list = new List();
  now = 1000;
  drag = null;
  stop = watchPresses(list as unknown as HTMLElement, () => channelPresses(args), (d) => (drag = d));
});
afterEach(() => {
  stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('with the mouse', () => {
  it('clicks', () => {
    press('mouse', 10);
    move(13);
    lift(13);
    expect(drag).toBeNull();
    expect(click()).toBe(true);
    expect(args.onReorder).not.toHaveBeenCalled();
  });

  it('drags as soon as it moves, and the click after it does not count', () => {
    press('mouse', 10);
    expect(list.rows[0]!.captured).toBe(1);
    move(50);
    expect(drag).toMatchObject({ source: { id: 'first' }, target: { id: 'second', position: 'after' }, finger: false });
    lift(50);
    expect(drag).toBeNull();
    expect(args.onReorder).toHaveBeenCalledExactlyOnceWith([
      { id: 'second', position: 0 },
      { id: 'first', position: 1 },
    ]);
    expect(click()).toBe(false);
    expect(click()).toBe(true);
  });

  it('does not drag for those who may not move channels', () => {
    args.mayDrag.mockReturnValue(false);
    press('mouse', 10);
    move(80);
    expect(drag).toBeNull();
  });

  it('drags only the channels they may move', () => {
    args.mayDrag.mockImplementation((channel: Channel) => channel.id === 'second');
    press('mouse', 10);
    move(80);
    expect(drag).toBeNull();
    lift(80);
    press('mouse', 40);
    move(80);
    expect(drag).toMatchObject({ source: { id: 'second' } });
  });

  it("does not let the browser drag a row's link or picture, only what is beside the rows", () => {
    press('mouse', 10);
    expect(send(list, 'dragstart').defaultPrevented).toBe(true);
    list.pressed = undefined;
    expect(send(list, 'dragstart').defaultPrevented).toBe(false);
  });

  it('opens the menu at the pointer on a right click', () => {
    list.pressed = list.rows[1];
    const event = send(list, 'contextmenu', { clientX: 70, clientY: 45 });
    expect(args.onMenu).toHaveBeenCalledExactlyOnceWith('second', { x: 70, y: 45 });
    expect(event.defaultPrevented).toBe(true);
  });

  it('gives a drag up with Escape', () => {
    press('mouse', 10);
    move(50);
    send(document, 'keydown', { key: 'Enter' });
    expect(drag).not.toBeNull();
    send(document, 'keydown', { key: 'Escape' });
    expect(drag).toBeNull();
    expect(frame).toBeUndefined();
    move(80);
    expect(drag).toBeNull();
    lift(80);
    expect(args.onReorder).not.toHaveBeenCalled();
    expect(click()).toBe(false);

    press('mouse', 10);
    move(50);
    lift(50);
    expect(args.onReorder).toHaveBeenCalledOnce();
  });

  it('changes nothing where it began, or beside the list', () => {
    press('mouse', 10);
    move(50);
    move(12);
    expect(drag!.target).toBeNull();
    move(50, 300);
    expect(drag!.target).toBeNull();
    lift(50);
    expect(args.onReorder).not.toHaveBeenCalled();
  });
});

describe('with a finger', () => {
  it('taps', () => {
    press('touch', 10);
    wait(120);
    lift(11);
    expect(click()).toBe(true);
    wait(1000);
    expect(args.onMenu).not.toHaveBeenCalled();
  });

  it('still taps when it rested a little', () => {
    press('touch', 10);
    wait(300);
    lift(11);
    expect(click()).toBe(true);
  });

  it('may tremble', () => {
    press('touch', 10);
    wait(250);
    move(17);
    wait(200);
    expect(args.onMenu).toHaveBeenCalledOnce();
    move(3);
    expect(args.onDrag).not.toHaveBeenCalled();
    expect(drag).toBeNull();
  });

  it('only stops the list that still rolls', () => {
    send(list, 'scroll');
    wait(20);
    press('touch', 10);
    wait(1000);
    expect(args.onMenu).not.toHaveBeenCalled();
    lift(10);

    press('touch', 10);
    wait(450);
    expect(args.onMenu).toHaveBeenCalledOnce();
  });

  it('does not care about a second one', () => {
    press('touch', 10);
    wait(250);
    press('touch', 40, 2);
    pointer('pointermove', 100, 50, 'touch', 2);
    expect(drag).toBeNull();
    move(75);
    expect(drag).toMatchObject({ source: { id: 'first' }, target: { id: 'cat' } });
  });

  it('begins anew when nobody told that the last one was lifted', () => {
    press('touch', 10);
    wait(100);
    press('touch', 40);
    wait(1000);
    expect(args.onMenu).toHaveBeenCalledExactlyOnceWith('second', expect.anything());
  });

  it('scrolls when it moves at once', () => {
    press('touch', 10);
    expect(scrolls()).toBe(true);
    move(30);
    wait(1000);
    move(80);
    expect(scrolls()).toBe(true);
    expect(drag).toBeNull();
    expect(args.onMenu).not.toHaveBeenCalled();
  });

  it('drags when it rests and then moves', () => {
    press('touch', 10);
    wait(250);
    expect(scrolls()).toBe(false);
    move(75);
    expect(drag).toMatchObject({ target: { id: 'cat', position: 'into' }, finger: true });
    wait(1000);
    expect(args.onMenu).not.toHaveBeenCalled();
    lift(75);
    expect(args.onReorder).toHaveBeenCalledExactlyOnceWith([
      { id: 'second', position: 0 },
      { id: 'first', position: 1, parentId: 'cat' },
    ]);
  });

  it('opens the menu at the row when it goes on resting; lifting it chooses nothing', () => {
    press('touch', 40);
    wait(450);
    expect(args.onMenu).toHaveBeenCalledExactlyOnceWith('second', { x: 8, y: 64, above: 26 });
    move(43);
    expect(scrolls()).toBe(false);
    lift(43);
    expect(click()).toBe(false);
    wait(400);
    expect(click()).toBe(true);
    expect(args.onReorder).not.toHaveBeenCalled();
  });

  it('can still drag with the menu open, which closes it', () => {
    press('touch', 10);
    wait(600);
    expect(args.onDrag).not.toHaveBeenCalled();
    move(100);
    expect(args.onDrag).toHaveBeenCalledOnce();
    expect(drag).toMatchObject({ target: { id: 'inside', position: 'before' } });
    lift(100);
    expect(args.onReorder).toHaveBeenCalledOnce();
  });

  it('scrolls or opens the menu, but does not drag, for those who may not move channels', () => {
    args.mayDrag.mockReturnValue(false);
    press('touch', 10);
    wait(300);
    expect(scrolls()).toBe(true);
    move(80);
    wait(1000);
    expect(args.onMenu).not.toHaveBeenCalled();
    lift(80);

    press('touch', 10);
    wait(450);
    expect(args.onMenu).toHaveBeenCalledOnce();
    expect(scrolls()).toBe(false);
    move(80);
    expect(drag).toBeNull();
    lift(80);
    expect(args.onReorder).not.toHaveBeenCalled();
  });

  it('is a tap after all where there is no menu', () => {
    args.mayDrag.mockReturnValue(false);
    args.onMenu.mockReturnValue(false);
    press('touch', 70);
    wait(900);
    lift(70);
    expect(click()).toBe(true);
  });

  it('opens one menu when the browser has a long press of its own, before or after', () => {
    press('touch', 10);
    wait(400);
    send(list, 'contextmenu', { clientX: 50, clientY: 10 });
    wait(500);
    expect(args.onMenu).toHaveBeenCalledOnce();
    expect(args.onMenu.mock.calls[0]![1]).toMatchObject({ above: -4 });
    expect(send(document, 'contextmenu').defaultPrevented).toBe(true);
    lift(10);
  });

  it('saves nothing when the browser takes the finger away', () => {
    press('touch', 10);
    wait(250);
    move(75);
    pointer('pointercancel', 75, 50, 'touch');
    expect(drag).toBeNull();
    expect(args.onReorder).not.toHaveBeenCalled();
  });
});

describe('near the edge of the list', () => {
  it('scrolls on, faster the nearer it is', () => {
    press('mouse', 10);
    move(200);
    frame!();
    expect(list.scrollTop).toBe(0);
    move(376);
    frame!();
    expect(list.scrollTop).toBe(6);
    move(399);
    frame!();
    expect(list.scrollTop).toBeCloseTo(6 + (47 / 48) * 12);
    move(24);
    frame!();
    expect(list.scrollTop).toBeCloseTo(6 + (47 / 48) * 12 - 6);
    lift(24);
    expect(frame).toBeUndefined();
  });

  it('lands where the list has come to under the pointer', () => {
    args.channels = Array.from(
      { length: 20 },
      (_, i) => ({ id: `row${i}`, type: 'guild_text', position: i, parentId: null }) as Channel,
    );
    list.rows = args.channels.map((c, i) => new Row(c.id, i * 30));
    press('mouse', 10);
    move(399);
    expect(drag!.target).toEqual({ id: 'row13', position: 'after' });
    frame!();
    expect(drag!.target).toEqual({ id: 'row14', position: 'before' });
    for (let i = 0; i < 3; i++) frame!();
    expect(drag!.target).toEqual({ id: 'row15', position: 'before' });
  });

  it('does not when the pointer is beside it', () => {
    press('mouse', 10);
    move(390, 300);
    frame!();
    expect(list.scrollTop).toBe(0);
  });
});

it('lets go when the list goes', () => {
  press('mouse', 10);
  move(50);
  stop();
  expect(drag).toBeNull();
  lift(50);
  press('mouse', 10);
  move(50);
  expect(drag).toBeNull();
  expect(args.onReorder).not.toHaveBeenCalled();
});
