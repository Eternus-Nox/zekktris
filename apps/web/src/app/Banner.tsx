/**
 * Banner
 * ------
 * A person's or a server's banner, drawn the same way everywhere: 16:9 (the
 * shape the server cuts every banner to), as wide as its place, so that all
 * of it is seen.
 *
 * Some places are so wide that 16:9 would push everything else off the
 * screen, like the settings on a desktop. There the height stops: the banner
 * stands whole in the middle, and a blurred copy of it fills the sides.
 *
 * `children` lie on top (a camera button, a status bubble). What overhangs
 * the bottom edge goes next to the banner instead: it would be cut off here.
 */
import { useState, type ReactNode } from 'react';

export function Banner({
  src,
  className = '',
  children,
}: {
  /** None, or one that can't be loaded: the accent gradient. */
  src: string | null | undefined;
  className?: string;
  children?: ReactNode;
}) {
  const [missing, setMissing] = useState<string | null>(null);
  return (
    <div
      className={`relative w-full aspect-[16/9] max-h-[clamp(210px,50vh,280px)] overflow-hidden [container-type:size] bg-gradient-to-r from-accent/55 to-accent-2/45 ${className}`}
    >
      {src && src !== missing && (
        <>
          {/* The sides. Left out where there are none: blurring a banner that
              moves costs something with every frame. (1.79 and not 16/9: Chrome
              compares whole pixels.) */}
          <img
            src={src}
            alt=""
            className="absolute inset-0 w-full h-full object-cover scale-125 blur-xl brightness-75 [@container(max-aspect-ratio:1.79)]:hidden"
            draggable={false}
          />
          {/* Dark behind it, while it loads and where it is see-through. */}
          <img
            src={src}
            alt=""
            className="absolute inset-0 m-auto h-full aspect-[16/9] object-cover bg-bg-3 [@container(max-aspect-ratio:1.79)]:w-full"
            draggable={false}
            onError={() => setMissing(src)}
          />
        </>
      )}
      {children}
    </div>
  );
}
