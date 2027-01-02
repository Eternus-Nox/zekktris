/** How hidden words are wiped clear (app/HiddenWords.tsx). Which words are hidden: packages/shared. */

/** How long words stay clear after the last touch: time to read them, slowly. */
export function clearForMs(letters: number): number {
  return Math.min(60_000, 5_000 + 100 * letters);
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface Spot {
  x: number;
  y: number;
}

/** How much of the boxes the fog is gone from, 0 to 1: looked at every few pixels. */
export function wipedShare(boxes: readonly Box[], spots: readonly Spot[], radius: number): number {
  const step = 6;
  let all = 0;
  let clear = 0;
  for (const box of boxes) {
    for (let y = box.y + step / 2; y < box.y + box.height; y += step) {
      for (let x = box.x + step / 2; x < box.x + box.width; x += step) {
        all += 1;
        if (spots.some((s) => (s.x - x) ** 2 + (s.y - y) ** 2 <= radius * radius)) clear += 1;
      }
    }
  }
  return all === 0 ? 1 : clear / all;
}
