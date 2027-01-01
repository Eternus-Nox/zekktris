/**
 * ZekkPetArt
 * ----------
 * The Zekk Pet as an inline SVG, drawn from lib/petArt's primitives (the same
 * geometry the iOS and Android apps draw). Colours are the viewer's theme
 * (--zk-pet-* in index.css), so the pet recolours live on a theme switch.
 *
 * Motion: lib/petMotion says how it stands at each moment, and usePetMotion
 * draws that, as long as "Zekk Pet moves" is on (Settings > Appearance). The
 * pet card makes it react to a tap besides — `squash` (bump it per tap)
 * restarts the squash, and each id in `hearts` floats one heart up and away;
 * the card drops the id once the heart has faded (both CSS, index.css).
 *
 * Fill and stroke go through `style`, not the SVG attributes: presentation
 * attributes don't resolve var().
 */

import { createElement, useLayoutEffect, useRef, type CSSProperties, type RefObject } from 'react';
import type { PetMood, PetStage } from '@zekktris/client';
import { petHeartShapes, petMotion, petShapes, type PetPart, type PetShape } from './petArt';
import { PetMover, type PetPose } from './petMotion';
import { useMotion } from './motionPrefs';
import { isOnScreen, subscribeOnScreen } from './onScreen';

function renderShape(s: PetShape, key: number) {
  const { fill, stroke, ...rest } = s.attrs;
  const style: CSSProperties = {};
  if (fill !== undefined) style.fill = String(fill);
  if (stroke !== undefined) style.stroke = String(stroke);
  return createElement(s.tag, { key, ...rest, style });
}

/** The parts that move by themselves. Neighbours of one kind share a group. */
const MOVING = new Set<PetPart>(['belly', 'face', 'eye', 'zzz']);

function renderGroups(shapes: PetShape[]) {
  const groups: Array<{ part: PetPart | undefined; shapes: PetShape[] }> = [];
  for (const s of shapes) {
    const part = MOVING.has(s.part) ? s.part : undefined;
    const last = groups[groups.length - 1];
    // Each Z rises on its own.
    if (last && last.part === part && part !== 'zzz') last.shapes.push(s);
    else groups.push({ part, shapes: [s] });
  }
  return groups.map((g, i) => (
    <g key={i} data-pet={g.part}>
      {g.shapes.map(renderShape)}
    </g>
  ));
}

/** 30 pictures a second: every second one of a usual screen. */
const FRAME_MS = 32;

/** Draws the pose of each moment onto the svg, without React. The body moves
    as a whole, by a transform of the svg's own box, which costs next to
    nothing; what is inside is drawn anew only while the pet blinks or looks. */
function usePetMotion(
  ref: RefObject<SVGSVGElement | null>,
  { on, size, stage, mood, mover, squash }: {
    on: boolean;
    size: number;
    stage: PetStage;
    mood: PetMood;
    mover: PetMover | undefined;
    squash: number;
  },
): void {
  const ownMover = useRef<PetMover | null>(null);
  useLayoutEffect(() => {
    const svg = ref.current;
    if (!on || !svg) return;
    const moves = mover ?? (ownMover.current ??= new PetMover());
    const idle = petMotion(stage, mood);
    const group = (part: string) => [...svg.querySelectorAll<SVGGElement>(`[data-pet="${part}"]`)];
    const [belly, face, eyes, zs] = [group('belly'), group('face'), group('eye'), group('zzz')];
    const all = [...belly, ...face, ...eyes, ...zs];
    const set = (els: SVGGElement[], name: 'transform' | 'opacity', value: string) => {
      for (const el of els) if (el.style[name] !== value) el.style[name] = value;
    };
    const draw = (p: PetPose) => {
      const px = (units: number) => `${((units * size) / 100).toFixed(2)}px`;
      svg.style.transform = `translate(${px(p.x)}, ${px(p.y)}) rotate(${p.tilt.toFixed(2)}deg) scale(${p.scaleX.toFixed(4)}, ${p.scaleY.toFixed(4)})`;
      const front = p.back ? '0' : '';
      set(belly, 'opacity', front);
      set(face, 'opacity', front);
      set(eyes, 'opacity', front);
      const look = p.look ? `translateX(${(2.6 * p.look).toFixed(2)}px)` : '';
      set(face, 'transform', look);
      set(eyes, 'transform', p.eyes < 1 ? `${look} scaleY(${p.eyes.toFixed(2)})` : look);
      zs.forEach((el, i) => {
        const way = (p.zs + 1 - i / zs.length) % 1;
        el.style.transform = `translateY(${(3 - 7 * way).toFixed(2)}px)`;
        el.style.opacity = Math.sin(Math.PI * way).toFixed(2);
      });
    };
    let request = 0;
    let drawn = 0;
    const frame = (now: number) => {
      request = requestAnimationFrame(frame);
      if (now - drawn < FRAME_MS) return;
      drawn = now;
      draw(moves.pose(now, idle, mover !== undefined));
    };
    const startOrStop = () => {
      cancelAnimationFrame(request);
      if (isOnScreen()) request = requestAnimationFrame(frame);
    };
    startOrStop();
    const leave = subscribeOnScreen(startOrStop);
    return () => {
      leave();
      cancelAnimationFrame(request);
      svg.style.transform = '';
      set(all, 'transform', '');
      set(all, 'opacity', '');
    };
    // `squash` and the shapes' own inputs: they make the groups anew.
  }, [ref, on, size, stage, mood, mover, squash]);
}

export function ZekkPetArt({
  stage,
  mood,
  progress = 0,
  size,
  animated = true,
  mover,
  squash = 0,
  hearts,
  title,
  className = '',
}: {
  stage: PetStage;
  mood: PetMood;
  /** 0–1 towards the next level (cracks the egg near the end). */
  progress?: number;
  /** Rendered width and height in px. */
  size: number;
  /** Moves at all. Off for tiny glyphs. */
  animated?: boolean;
  /** Makes it a lively pet: it blinks, does something small now and then, and
      hops and shakes when its owner says so. */
  mover?: PetMover;
  /** Bumped per tap: replays the squash. 0 = never tapped. */
  squash?: number;
  /** Ids of hearts currently floating up. */
  hearts?: readonly number[];
  /** Accessible name; without one the art is decorative. */
  title?: string;
  className?: string;
}) {
  const ref = useRef<SVGSVGElement>(null);
  const moves = useMotion('pet');
  usePetMotion(ref, { on: animated && moves, size, stage, mood, mover, squash });
  return (
    <svg
      ref={ref}
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 100 100"
      width={size}
      height={size}
      className={`zk-pet overflow-visible shrink-0 ${className}`}
      {...(title ? { role: 'img', 'aria-label': title } : { 'aria-hidden': true })}
    >
      {/* Keyed on the tap count so every tap remounts it and the squash
          animation plays again from the start. */}
      <g key={squash} className={squash > 0 ? 'zk-pet-squash' : undefined}>
        {renderGroups(petShapes({ stage, mood, progress }))}
      </g>
      {hearts?.map((id) => (
        <g key={id} className="zk-pet-heart">
          {petHeartShapes().map(renderShape)}
        </g>
      ))}
    </svg>
  );
}
