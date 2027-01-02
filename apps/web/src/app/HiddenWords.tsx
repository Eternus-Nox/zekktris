/**
 * HiddenWords
 * -----------
 * A text with ||hidden words|| in it, like Invisible Ink in
 * Apple's Messages: the words are blurred under a fine fog that drifts. Wiping
 * over it clears what is touched, a tap clears all of one place. Once there was
 * time to read, the fog closes again.
 *
 * The text is there more than once, in layers that lie exactly on each other,
 * because all of them break their lines in the same places:
 *   text     the text itself; hidden words leave their room empty until they are clear
 *   blurred  only the hidden words
 *   wiped    while somebody wipes: the words of that place, blurred, without the
 *            spots that are wiped
 *   sharp    the same words, at those spots only
 * and a canvas with the fog (lib/fog). So nothing in the chat moves when words
 * come or go.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';
import { CLEAR_PART, drawFog, drift, fogOver, type Fog, type Hole } from '../lib/fog';
import { clearForMs, wipedShare, type Box, type Spot } from '../lib/hiddenText';
import { useMotion } from '../lib/motionPrefs';

/** How far the layers reach beyond the text, for the blur: as in index.css. */
const EDGE = 16;
/** As far as a finger clears, and a mouse. */
const FINGER = 28;
const MOUSE = 22;
/** Farther than this is no tap any more. */
const TAP = 8;
/** So much wiped is all of it, and so many spots: each one costs something to draw. */
const ENOUGH = 0.5;
const MOST_SPOTS = 60;
const OPENS_MS = 420;
const CLOSES_MS = 600;
/** What was wiped a little stays a moment before the fog closes over it. */
const GLIMPSE_MS = 1_200;
const FRAME_MS = 30;

interface Shown {
  layer: 'text' | 'blurred' | 'wiped' | 'sharp';
  clear: ReadonlySet<number>;
  /** The place somebody wipes at. */
  at: number | null;
}
const ShownContext = createContext<Shown>({ layer: 'text', clear: new Set(), at: null });

/** The words of one hidden place. */
export function HiddenRun({ n, children }: { n: number; children: ReactNode }) {
  const { layer, clear, at } = useContext(ShownContext);
  const isClear = clear.has(n);
  const isHere = layer === 'text' ? isClear && at !== n : layer === 'blurred' ? !isClear && at !== n : at === n;
  const words = <span className={isHere ? 'zk-hidden-here' : 'zk-hidden-gone'}>{children}</span>;
  if (layer !== 'text') return words;
  return isClear ? (
    <span data-hidden={n}>{words}</span>
  ) : (
    <span data-hidden={n} role="button" tabIndex={0} aria-label="Hidden text. Show it" className="zk-hidden-place">
      {words}
    </span>
  );
}

interface Wipe {
  n: number;
  spots: Spot[];
  /** How far each spot reaches, and the last one. */
  reach: number;
  last: number;
}
const holesOf = (w: Wipe): Hole[] => w.spots.map((s, i) => ({ ...s, r: i === w.spots.length - 1 ? w.last : w.reach }));

/** `letters`: how many each hidden place has. */
export function HiddenWords({ letters, children }: { letters: readonly number[]; children: ReactNode }) {
  const moves = useMotion('fog');
  const [clear, setClear] = useState<ReadonlySet<number>>(() => new Set());
  const [wipe, setWipe] = useState<Wipe | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const hand = useRef<{ id: number; from: Spot } | null>(null);
  const isMouse = useRef(false);
  /** Until then a click belongs to the wiping. */
  const quietUntil = useRef(0);
  const frame = useRef(0);
  const glimpse = useRef(0);
  const closing = useRef(new Map<number, number>());
  const opening = useRef<number | null>(null);

  useEffect(() => {
    const waiting = closing.current;
    return () => {
      cancelAnimationFrame(frame.current);
      clearTimeout(glimpse.current);
      for (const t of waiting.values()) clearTimeout(t);
    };
  }, []);

  /** Where the words of a place are, line by line. */
  const boxesOf = useCallback((n: number): Box[] => {
    const all = box.current;
    const words = all?.querySelector(`:scope > .zk-hidden-text [data-hidden="${n}"] > span`);
    if (!all || !words) return [];
    const zero = all.getBoundingClientRect();
    return [...words.getClientRects()]
      .filter((r) => r.width > 0)
      .map((r) => ({ x: r.x - zero.x, y: r.y - zero.y, width: r.width, height: r.height }));
  }, []);

  const spotOf = (e: PointerEvent): Spot => {
    const zero = box.current!.getBoundingClientRect();
    return { x: e.clientX - zero.x, y: e.clientY - zero.y };
  };

  /** The place under a finger that is still hidden; a finger is never quite exact. */
  const placeAt = (spot: Spot, near: number): number | null => {
    let best: number | null = null;
    let nearest = near;
    for (let n = 0; n < letters.length; n++) {
      if (clear.has(n)) continue;
      for (const b of boxesOf(n)) {
        const away = Math.hypot(Math.max(b.x - spot.x, 0, spot.x - b.x - b.width), Math.max(b.y - spot.y, 0, spot.y - b.y - b.height));
        if (away <= nearest) [best, nearest] = [n, away];
      }
    }
    return best;
  };

  /** How large a circle around `from` has to be to clear the whole place: its edge is soft. */
  const wholeOf = (n: number, from: Spot): number =>
    Math.max(
      ...boxesOf(n).flatMap((b) =>
        [b.x, b.x + b.width].flatMap((x) => [b.y, b.y + b.height].map((y) => Math.hypot(x - from.x, y - from.y))),
      ),
      1,
    ) / CLEAR_PART;

  /** Calls `step` with 0 to 1 in so many milliseconds; at once if nothing is to move. */
  const animate = (ms: number, step: (part: number) => void) => {
    cancelAnimationFrame(frame.current);
    if (!moves) return step(1);
    const began = performance.now();
    const next = (now: number) => {
      const part = Math.min(1, Math.max(0, now - began) / ms);
      if (part < 1) frame.current = requestAnimationFrame(next);
      step(part);
    };
    next(began);
  };

  const closesIn = (n: number, ms: number) => {
    clearTimeout(closing.current.get(n));
    closing.current.set(n, window.setTimeout(() => close(n), ms));
  };

  const close = (n: number) => {
    const words = box.current?.querySelector(`:scope > .zk-hidden-text [data-hidden="${n}"]`);
    if (!words) return;
    // Not while somebody is at it: the mouse over it, a link in it chosen by key, some of it marked.
    const marked = getSelection();
    const isInUse =
      (isMouse.current && words.matches(':hover')) ||
      words.querySelector(':focus-visible') ||
      (marked && !marked.isCollapsed && marked.containsNode(words, true));
    if (isInUse) return closesIn(n, 1_000);
    closing.current.delete(n);
    setClear((all) => new Set([...all].filter((x) => x !== n)));
    if (hand.current || opening.current !== null) return;
    const first = boxesOf(n)[0];
    if (!first || !moves) return;
    const middle = { x: first.x + first.width / 2, y: first.y + first.height / 2 };
    const whole = wholeOf(n, middle);
    animate(CLOSES_MS, (part) => setWipe(part === 1 ? null : { n, spots: [middle], reach: 0, last: whole * (1 - part) ** 2 }));
  };

  const open = (n: number, from: Spot, wiped: Spot[], reach: number) => {
    hand.current = null;
    if (n === opening.current) return;
    opened();
    opening.current = n;
    const whole = wholeOf(n, from);
    animate(OPENS_MS, (part) => {
      if (part < 1) return setWipe({ n, spots: [...wiped, from], reach, last: reach + part * part * whole });
      opened();
      setWipe(null);
    });
  };

  /** The one that was opening is open: at its end, or if somebody goes on with the next. */
  const opened = () => {
    const n = opening.current;
    if (n === null) return;
    opening.current = null;
    setClear((all) => new Set(all).add(n));
    closesIn(n, clearForMs(letters[n] ?? 0));
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    isMouse.current = e.pointerType === 'mouse';
    if (e.button !== 0 || hand.current) return;
    const from = spotOf(e);
    const n = placeAt(from, isMouse.current ? 1 : 8);
    if (n === null || n === opening.current) return;
    opened();
    hand.current = { id: e.pointerId, from };
    quietUntil.current = Infinity;
    e.currentTarget.setPointerCapture(e.pointerId);
    cancelAnimationFrame(frame.current);
    clearTimeout(glimpse.current);
    const reach = isMouse.current ? MOUSE : FINGER;
    setWipe({ n, spots: [...(wipe?.n === n && wipe.reach > 0 ? wipe.spots : []), from], reach, last: reach });
  };

  const onPointerMove = (e: PointerEvent) => {
    if (hand.current?.id !== e.pointerId || !wipe) return;
    const spot = spotOf(e);
    const before = wipe.spots.at(-1)!;
    if (Math.hypot(spot.x - before.x, spot.y - before.y) < wipe.reach / 3) return;
    const spots = [...wipe.spots, spot];
    if (spots.length >= MOST_SPOTS || wipedShare(boxesOf(wipe.n), spots, wipe.reach * 0.75) >= ENOUGH) {
      quietUntil.current = performance.now() + 2_000;
      open(wipe.n, spot, wipe.spots, wipe.reach);
    } else {
      setWipe({ ...wipe, spots });
    }
  };

  const onPointerUp = (e: PointerEvent) => {
    const by = hand.current;
    if (by?.id !== e.pointerId || !wipe) return;
    quietUntil.current = performance.now() + 400;
    const spot = spotOf(e);
    if (Math.hypot(spot.x - by.from.x, spot.y - by.from.y) <= TAP) open(wipe.n, spot, wipe.spots, wipe.reach);
    else letGo(GLIMPSE_MS);
  };

  /** Too little was wiped, or it was the beginning of scrolling: the fog closes again. */
  const letGo = (after: number) => {
    hand.current = null;
    quietUntil.current = Math.min(quietUntil.current, performance.now() + 400);
    glimpse.current = window.setTimeout(() => {
      const was = wipeNow.current;
      if (!was) return;
      animate(CLOSES_MS / 2, (part) => setWipe(part === 1 ? null : { ...was, reach: was.reach * (1 - part), last: was.last * (1 - part) }));
    }, after);
  };
  const wipeNow = useRef(wipe);
  wipeNow.current = wipe;

  const onKeyDown = (e: KeyboardEvent) => {
    const place = (e.target as HTMLElement).closest<HTMLElement>('.zk-hidden-place');
    if (!place || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    e.stopPropagation();
    isMouse.current = false;
    const n = Number(place.dataset.hidden);
    const first = boxesOf(n)[0];
    if (first) open(n, { x: first.x + first.width / 2, y: first.y + first.height / 2 }, [], 0);
  };

  const at = wipe?.n ?? null;
  const shown = useMemo(() => {
    const as = (layer: Shown['layer']): Shown => ({ layer, clear, at });
    return { text: as('text'), blurred: as('blurred'), wiped: as('wiped'), sharp: as('sharp') };
  }, [clear, at]);
  const masks = wipe && masksOf(holesOf(wipe));

  return (
    <div
      ref={box}
      className="zk-hidden"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => hand.current && letGo(0)}
      // Wiping marks no text.
      onMouseDown={(e) => hand.current && e.preventDefault()}
      // The click that ends it is none on the words that have just come.
      onClickCapture={(e) => {
        if (performance.now() > quietUntil.current) return;
        e.preventDefault();
        e.stopPropagation();
      }}
      onKeyDown={onKeyDown}
    >
      <div className="zk-hidden-text">
        <ShownContext value={shown.text}>{children}</ShownContext>
      </div>
      {(clear.size < letters.length || wipe) && (
        <>
          <Copy as={shown.blurred} blurred children={children} />
          {masks && (
            <>
              <Copy as={shown.wiped} blurred mask={masks.around} children={children} />
              <Copy as={shown.sharp} mask={masks.inside} children={children} />
            </>
          )}
          <FogCanvas places={letters.length} clear={clear} wipe={wipe} moves={moves} boxesOf={boxesOf} />
        </>
      )}
    </div>
  );
}

/** The text once more, exactly on itself; of it only the words that `as` shows.
 *  The hiding is done one step further in than the mask: Chrome draws no mask
 *  for something that is itself hidden, and then everything can be read. */
function Copy({ as, blurred, mask, children }: { as: Shown; blurred?: boolean; mask?: CSSProperties; children: ReactNode }) {
  return (
    <div inert className={blurred ? 'zk-hidden-layer zk-hidden-blurred' : 'zk-hidden-layer'} style={mask}>
      <div className="zk-hidden-gone">
        <ShownContext value={as}>{children}</ShownContext>
      </div>
    </div>
  );
}

/** What is left of a layer: only the spots that were wiped, or all but them. */
function masksOf(holes: Hole[]): { inside: CSSProperties; around: CSSProperties } {
  const circles = (inner: string, outer: string) =>
    holes
      .map((h) => `radial-gradient(circle ${Math.max(h.r, 0.01)}px at ${h.x + EDGE}px ${h.y + EDGE}px, ${inner} ${CLEAR_PART * 100}%, ${outer} 100%)`)
      .join(', ');
  const inside = circles('#000', 'transparent');
  const around = circles('transparent', '#000');
  return {
    inside: { maskImage: inside, WebkitMaskImage: inside },
    around: { maskImage: around, WebkitMaskImage: around, WebkitMaskComposite: 'source-in', maskComposite: 'intersect' },
  };
}

function FogCanvas({
  places,
  clear,
  wipe,
  moves,
  boxesOf,
}: {
  places: number;
  clear: ReadonlySet<number>;
  wipe: Wipe | null;
  moves: boolean;
  boxesOf: (n: number) => Box[];
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const fogs = useRef(new Map<number, Fog>());
  const wipeNow = useRef(wipe);
  wipeNow.current = wipe;
  const [laidOut, setLaidOut] = useState(0);

  // The lines may break elsewhere now: another width, another size of the letters, a picture that has come.
  useEffect(() => {
    const text = ref.current?.parentElement;
    if (!text) return;
    const watcher = new ResizeObserver(() => {
      fogs.current.clear();
      setLaidOut((n) => n + 1);
    });
    watcher.observe(text);
    return () => watcher.disconnect();
  }, []);

  const draw = useCallback(() => {
    const canvas = ref.current;
    const to = canvas?.getContext('2d');
    if (!canvas || !to) return;
    to.clearRect(-EDGE, -EDGE, canvas.width, canvas.height);
    to.fillStyle = getComputedStyle(canvas).color;
    for (const [n, fog] of fogs.current) drawFog(to, fog, wipeNow.current?.n === n ? holesOf(wipeNow.current) : []);
  }, []);

  useLayoutEffect(() => {
    const canvas = ref.current;
    const text = canvas?.parentElement;
    if (!canvas || !text) return;
    const scale = Math.min(2, devicePixelRatio || 1);
    const width = text.clientWidth + 2 * EDGE;
    const height = text.clientHeight + 2 * EDGE;
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    canvas.getContext('2d')?.setTransform(scale, 0, 0, scale, EDGE * scale, EDGE * scale);
    for (let n = 0; n < places; n++) {
      if (clear.has(n)) fogs.current.delete(n);
      else if (!fogs.current.has(n)) fogs.current.set(n, fogOver(boxesOf(n)));
    }
    draw();
  }, [places, clear, laidOut, boxesOf, draw]);

  useLayoutEffect(draw, [wipe, draw]);

  // Only while it can be seen.
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || !moves) return;
    let frame = 0;
    let before = 0;
    const step = (now: number) => {
      frame = requestAnimationFrame(step);
      if (now - before < FRAME_MS) return;
      for (const fog of fogs.current.values()) drift(fog, Math.min(100, now - before));
      before = now;
      draw();
    };
    const watcher = new IntersectionObserver((seen) => {
      cancelAnimationFrame(frame);
      if (seen.at(-1)!.isIntersecting) frame = requestAnimationFrame(step);
    });
    watcher.observe(canvas);
    return () => {
      watcher.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [moves, draw]);

  return <canvas ref={ref} aria-hidden className="zk-hidden-fog" />;
}
