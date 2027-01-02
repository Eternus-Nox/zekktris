/**
 * A poke's emoji rises through the chat like balloons. These are the numbers
 * of one flight, the same on every app: drawn by chance from a seed (the
 * poke's id), so it can be tested. app/PokeBalloons draws it.
 */

export interface Balloon {
  /** Where it rises: 0 at the left edge, 1 at the right. */
  x: number;
  /** In px. */
  size: number;
  /** Starts this many ms after the flight does … */
  start: number;
  /** … and needs this many from below the bottom to above the top. */
  rise: number;
  /** How far it sways to each side, in px, and how long there and back takes. */
  sway: number;
  period: number;
  /** Which way it sways first. */
  first: 1 | -1;
  /** How far it leans at the end of a sway, in degrees. */
  tilt: number;
}

export const MAX_BALLOONS = 30;
const MAX_SWAY = 28;
const MAX_TILT = 12;

/** Numbers from 0 to 1 by chance, the same ones for the same seed (mulberry32). */
function chance(seed: string): () => number {
  let a = 0;
  for (let i = 0; i < seed.length; i++) a = (Math.imul(a, 31) + seed.charCodeAt(i)) | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The balloons for `count` pokes. Each has a strip of the width to itself, in
 *  mixed order, so they never bunch up on one side. The small ones come first:
 *  they are drawn behind the large ones. */
export function pokeBalloons(seed: string, count: number): Balloon[] {
  const next = chance(seed);
  const between = (low: number, high: number) => low + next() * (high - low);
  const n = Math.min(10 + 4 * Math.max(1, count), MAX_BALLOONS);
  const strips = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [strips[i], strips[j]] = [strips[j]!, strips[i]!];
  }
  return strips.map((strip): Balloon => {
    const sway = between(10, MAX_SWAY);
    return {
      x: (strip + next()) / n,
      size: between(26, 54),
      start: between(0, 1400),
      rise: between(2600, 4200),
      sway,
      period: between(1600, 2600),
      first: next() < 0.5 ? 1 : -1,
      tilt: (MAX_TILT * sway) / MAX_SWAY,
    };
  }).sort((a, b) => a.size - b.size);
}

/** When the last one is gone, in ms. */
export function flightMs(balloons: readonly Balloon[]): number {
  return Math.max(0, ...balloons.map((b) => b.start + b.rise));
}
