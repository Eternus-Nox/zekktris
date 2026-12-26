/**
 * Pressing and dragging in a list
 * -------------------------------
 * What a press on a row becomes:
 *   - with the mouse a click, or a drag once it moves;
 *   - with a finger a tap; a scroll if it moves at once; a drag if it rests for a
 *     moment and moves then; the row's menu if it goes on resting. From there it
 *     can still drag.
 * Escape gives a drag up.
 *
 * Pointer events, since the browser's own drag and drop doesn't know fingers on
 * iPhones. What is pressed has data-zk-press="<id>", and touch-pan-y.
 */

import { useCallback, useRef, useState } from 'react';
import type { MenuPlace } from '../app/ChannelMenu';

export interface Point {
  x: number;
  y: number;
}

export interface Drag<Source, Target> {
  source: Source;
  target: Target | null;
  pointer: Point;
  /** A finger hides what is under it. */
  finger: boolean;
}

export interface PressArgs<Source, Target> {
  find: (id: string) => Source | undefined;
  /** Whether they may move this one. The menu comes either way. */
  mayDrag: (source: Source) => boolean;
  /** Where in the list a drag would end now. */
  targetAt: (list: HTMLElement, at: Point, source: Source) => Target | null;
  onDrop: (source: Source, target: Target) => void;
  /** Right click, or a finger held on the row. False if there is no menu for it. */
  onMenu: (id: string, place: MenuPlace) => boolean;
  /** A drag began: the menu goes, if the finger had opened it. */
  onDrag: () => void;
}

const MOUSE_SLOP_PX = 5;
const FINGER_SLOP_PX = 8;
/** From here on a finger that moves drags; before, it scrolls. */
const REST_MS = 200;
const HOLD_MS = 450;
/** A finger so soon after the list last rolled only stops it. */
const ROLLING_MS = 100;
/** How near the edge of the list a drag scrolls it, and by how much a frame. */
const SCROLL_EDGE_PX = 48;
const SCROLL_STEP_PX = 12;

/** [listRef] goes on what scrolls the rows. */
export function usePresses<Source, Target>(args: PressArgs<Source, Target>) {
  const [drag, setDrag] = useState<Drag<Source, Target> | null>(null);
  const latest = useRef(args);
  latest.current = args;
  const listRef = useCallback(
    (list: HTMLElement | null) => (list ? watchPresses(list, () => latest.current, setDrag) : undefined),
    [],
  );
  return { drag, listRef };
}

interface Press<Source, Target> {
  source: Source;
  id: string;
  row: HTMLElement;
  pointerId: number;
  finger: boolean;
  start: Point;
  at: Point;
  /** Rested long enough to drag. */
  rested: boolean;
  /** Its menu came up. */
  held: boolean;
  dragging: boolean;
  /** Escape was pressed: nothing is moved any more. */
  givenUp: boolean;
  target: Target | null;
  timers: Array<ReturnType<typeof setTimeout>>;
  frame: number;
}

export function watchPresses<Source, Target>(
  list: HTMLElement,
  latest: () => PressArgs<Source, Target>,
  show: (drag: Drag<Source, Target> | null) => void,
): () => void {
  let press: Press<Source, Target> | null = null;
  let quietUntil = 0;
  let rolledAt = -Infinity;
  const listening = new AbortController();
  const { signal } = listening;

  const pressed = (e: Event) => {
    const row = (e.target as Element).closest<HTMLElement>('[data-zk-press]');
    const id = row?.dataset.zkPress;
    const source = id && latest().find(id);
    return source ? { row: row!, id: id!, source } : null;
  };

  function onDown(e: PointerEvent) {
    const on = pressed(e);
    const finger = e.pointerType !== 'mouse';
    if (!on || !e.isPrimary || (!finger && (e.button !== 0 || !latest().mayDrag(on.source)))) return;
    if (finger && e.timeStamp - rolledAt < ROLLING_MS) return;
    end();
    const at = { x: e.clientX, y: e.clientY };
    const p: Press<Source, Target> = {
      ...on,
      pointerId: e.pointerId,
      finger,
      start: at,
      at,
      rested: false,
      held: false,
      dragging: false,
      givenUp: false,
      target: null,
      timers: [],
      frame: 0,
    };
    press = p;
    // So that the moves keep coming when the pointer leaves the row, or the window.
    try {
      on.row.setPointerCapture(e.pointerId);
    } catch {
      // It is up again already.
    }
    if (finger) {
      p.timers = [setTimeout(() => (p.rested = latest().mayDrag(p.source)), REST_MS), setTimeout(() => hold(p), HOLD_MS)];
    }
  }

  function hold(p: Press<Source, Target>) {
    p.timers.forEach(clearTimeout);
    p.rested = latest().mayDrag(p.source);
    const { left, top, bottom } = p.row.getBoundingClientRect();
    p.held = latest().onMenu(p.id, { x: left + 8, y: bottom + 4, above: top - 4 });
    if (p.held) navigator.vibrate?.(10);
  }

  function onMove(e: PointerEvent) {
    const p = press;
    if (e.pointerId !== p?.pointerId || p.givenUp) return;
    p.at = { x: e.clientX, y: e.clientY };
    if (!p.dragging) {
      const moved = Math.hypot(p.at.x - p.start.x, p.at.y - p.start.y);
      if (moved <= (p.finger ? FINGER_SLOP_PX : MOUSE_SLOP_PX)) return;
      if (p.finger && !p.rested) {
        if (!p.held) end();
        return;
      }
      p.timers.forEach(clearTimeout);
      p.dragging = true;
      if (p.finger && !p.held) navigator.vibrate?.(10);
      latest().onDrag();
      scrollAtEdge(p);
    }
    aim(p);
  }

  function aim(p: Press<Source, Target>) {
    p.target = latest().targetAt(list, p.at, p.source);
    show({ source: p.source, target: p.target, pointer: p.at, finger: p.finger });
  }

  function scrollAtEdge(p: Press<Source, Target>) {
    const { left, right, top, bottom } = list.getBoundingClientRect();
    if (p.at.x >= left && p.at.x <= right) {
      const past = Math.max(0, p.at.y - (bottom - SCROLL_EDGE_PX)) - Math.max(0, top + SCROLL_EDGE_PX - p.at.y);
      const before = list.scrollTop;
      list.scrollTop += Math.max(-1, Math.min(1, past / SCROLL_EDGE_PX)) * SCROLL_STEP_PX;
      if (list.scrollTop !== before) aim(p);
    }
    p.frame = requestAnimationFrame(() => scrollAtEdge(p));
  }

  function onUp(e: PointerEvent) {
    const p = press;
    if (e.pointerId !== p?.pointerId) return;
    end();
    if (!p.dragging && !p.held) return;
    quietUntil = e.timeStamp + 250;
    if (p.dragging && p.target && e.type === 'pointerup') latest().onDrop(p.source, p.target);
  }

  function end() {
    if (!press) return;
    press.timers.forEach(clearTimeout);
    cancelAnimationFrame(press.frame);
    if (press.dragging) show(null);
    press = null;
  }

  function onKey(e: KeyboardEvent) {
    if (e.key !== 'Escape' || !press?.dragging) return;
    cancelAnimationFrame(press.frame);
    press.givenUp = true;
    press.target = null;
    show(null);
  }

  function onContextMenu(e: MouseEvent) {
    const on = pressed(e);
    if (!on) return;
    e.preventDefault();
    // Android's own long press.
    if (press?.finger) return hold(press);
    end();
    latest().onMenu(on.id, { x: e.clientX, y: e.clientY });
  }

  // The click, and Android's long press, that still follow a drag or a hold
  // aren't meant for what is under the pointer by then.
  function hush(e: Event) {
    if (!press?.held && !press?.dragging && e.timeStamp > quietUntil) return;
    if (e.type === 'click') quietUntil = 0;
    e.preventDefault();
    e.stopPropagation();
  }

  // Links and pictures the browser drags by itself, and takes the pointer away
  // (pointercancel).
  function onDragStart(e: DragEvent) {
    if (pressed(e)) e.preventDefault();
  }

  // Only this keeps the browser from scrolling under the finger, and only if
  // the listener was there before the touch began.
  function onTouchMove(e: TouchEvent) {
    if (e.cancelable && (press?.rested || press?.held)) e.preventDefault();
  }

  list.addEventListener('pointerdown', onDown, { signal });
  list.addEventListener('contextmenu', onContextMenu, { signal });
  list.addEventListener('dragstart', onDragStart, { signal });
  list.addEventListener('scroll', (e) => (rolledAt = e.timeStamp), { signal });
  list.addEventListener('touchmove', onTouchMove, { passive: false, signal });
  document.addEventListener('pointermove', onMove, { signal });
  document.addEventListener('pointerup', onUp, { signal });
  document.addEventListener('pointercancel', onUp, { signal });
  document.addEventListener('keydown', onKey, { signal });
  document.addEventListener('click', hush, { capture: true, signal });
  document.addEventListener('contextmenu', hush, { capture: true, signal });
  return () => {
    end();
    listening.abort();
  };
}

/** The row nearest to the pointer, and how far down in it that is: 0 its top, 1 its bottom. Null beside the list. */
export function nearestRow(list: HTMLElement, at: Point, rows: string): { el: HTMLElement; depth: number } | null {
  const box = list.getBoundingClientRect();
  if (at.x < box.left || at.x > box.right || at.y < box.top || at.y > box.bottom) return null;
  let nearest: { el: HTMLElement; depth: number } | null = null;
  let least = Infinity;
  for (const el of list.querySelectorAll<HTMLElement>(rows)) {
    const { top, bottom } = el.getBoundingClientRect();
    const away = Math.max(top - at.y, at.y - bottom, 0);
    if (away >= least) continue;
    least = away;
    nearest = { el, depth: (at.y - top) / (bottom - top) };
  }
  return nearest;
}
