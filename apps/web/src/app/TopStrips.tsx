import { useLayoutEffect, useRef, type ReactNode } from 'react';

/** The strips across the top: offline, a new version, install, one's date of
 *  birth. They cover nothing: the page begins below them (`--strips`). */
export function TopStrips({ children }: { children: ReactNode }) {
  const strips = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = strips.current!;
    const { style } = document.documentElement;
    const watch = new ResizeObserver(() => style.setProperty('--strips', `${el.offsetHeight}px`));
    watch.observe(el);
    return () => {
      watch.disconnect();
      style.removeProperty('--strips');
    };
  }, []);
  return (
    <div
      ref={strips}
      className="fixed inset-x-0 top-[var(--top-edge)] z-50 flex flex-col"
    >
      {children}
    </div>
  );
}
