import type { CSSProperties } from 'react';

/**
 * The box a picture takes in a message: its own shape, as large as it is but at
 * most `maxW` x `maxH`, and never wider than the column. It is the same before
 * the picture has loaded, so no row of the list changes its height.
 *
 * undefined when the size isn't known (old messages).
 */
export function pictureBox(
  { width: w, height: h }: { width?: number | null; height?: number | null },
  maxW = '24rem',
  maxH = '20rem',
): CSSProperties | undefined {
  if (!w || !h) return undefined;
  return {
    width: `min(100%, ${maxW}, ${maxH} * ${w / h}, ${w}px)`,
    aspectRatio: `${w} / ${h}`,
    // A very long or very tall one can still be clicked.
    minWidth: `min(2.5rem, ${w}px)`,
    minHeight: `min(2.5rem, ${h}px)`,
    maxHeight: maxH,
  };
}
