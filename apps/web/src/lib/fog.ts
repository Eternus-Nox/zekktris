/**
 * The fog over hidden words (app/HiddenWords.tsx): a thin veil and many fine
 * dots that come, drift a little and go. Drawn on a canvas, in the colour that
 * is set there.
 */
import type { Box, Spot } from './hiddenText';

interface Dot {
  /** The line it is over. */
  box: Box;
  x: number;
  y: number;
  /** Pixels in a second. */
  vx: number;
  vy: number;
  size: number;
  bright: number;
  /** Milliseconds, and how many it has. */
  age: number;
  life: number;
}
export interface Fog {
  boxes: readonly Box[];
  dots: Dot[];
}
/** Where the fog is gone: within `r`, with a soft edge. */
export interface Hole extends Spot {
  r: number;
}

/** One dot for so many square pixels, and never more than so many over one place. */
const ROOM = 9;
const MOST = 2_400;
/** The part of a hole where nothing at all is left: as the masks have it. */
export const CLEAR_PART = 0.4;
const VEIL = 0.07;

function born(dot: Dot, box: Box): Dot {
  const way = Math.random() * 2 * Math.PI;
  const speed = 3 + Math.random() * 9;
  dot.box = box;
  dot.x = box.x + Math.random() * box.width;
  dot.y = box.y + Math.random() * box.height;
  dot.vx = Math.cos(way) * speed;
  dot.vy = Math.sin(way) * speed;
  dot.size = 0.9 + Math.random() * 0.9;
  dot.bright = 0.25 + Math.random() * 0.65;
  dot.life = 700 + Math.random() * 1_300;
  dot.age = 0;
  return dot;
}

export function fogOver(boxes: readonly Box[]): Fog {
  const room = boxes.reduce((sum, b) => sum + b.width * b.height, 0);
  const thin = Math.min(1, MOST / (room / ROOM || 1));
  const dots = boxes.flatMap((box) =>
    Array.from({ length: Math.round(((box.width * box.height) / ROOM) * thin) }, () => {
      const dot = born({} as Dot, box);
      dot.age = Math.random() * dot.life;
      return dot;
    }),
  );
  return { boxes, dots };
}

/** So much later. A dot that is over begins again elsewhere on its line; none leaves it. */
export function drift(fog: Fog, ms: number): void {
  for (const dot of fog.dots) {
    dot.age += ms;
    dot.x += (dot.vx * ms) / 1_000;
    dot.y += (dot.vy * ms) / 1_000;
    const { box } = dot;
    if (dot.age >= dot.life || dot.x < box.x || dot.x > box.x + box.width || dot.y < box.y || dot.y > box.y + box.height) born(dot, box);
  }
}

/** How much of the fog is left at a point: 0 inside a hole, 1 outside of all. */
export function leftAt(x: number, y: number, holes: readonly Hole[]): number {
  let left = 1;
  for (const h of holes) {
    const away = Math.hypot(h.x - x, h.y - y) / (h.r || 1);
    left *= Math.min(1, Math.max(0, (away - CLEAR_PART) / (1 - CLEAR_PART)));
    if (left === 0) break;
  }
  return left;
}

export function drawFog(to: CanvasRenderingContext2D, fog: Fog, holes: readonly Hole[]): void {
  to.save();
  to.beginPath();
  for (const b of fog.boxes) to.roundRect(b.x - 2, b.y, b.width + 4, b.height, 5);
  to.globalAlpha = VEIL;
  to.fill();
  if (holes.length > 0) {
    to.clip();
    to.globalAlpha = 1;
    to.globalCompositeOperation = 'destination-out';
    const colour = to.fillStyle;
    for (const h of holes) {
      if (h.r <= 0) continue;
      const hole = to.createRadialGradient(h.x, h.y, h.r * CLEAR_PART, h.x, h.y, h.r);
      hole.addColorStop(0, '#000');
      hole.addColorStop(1, 'transparent');
      to.fillStyle = hole;
      to.fillRect(h.x - h.r, h.y - h.r, 2 * h.r, 2 * h.r);
    }
    to.fillStyle = colour;
  }
  to.restore();
  for (const dot of fog.dots) {
    const there = leftAt(dot.x, dot.y, holes);
    if (there === 0) continue;
    // Comes and goes softly.
    to.globalAlpha = dot.bright * Math.sin((Math.PI * dot.age) / dot.life) * there;
    to.fillRect(dot.x - dot.size / 2, dot.y - dot.size / 2, dot.size, dot.size);
  }
  to.globalAlpha = 1;
}
