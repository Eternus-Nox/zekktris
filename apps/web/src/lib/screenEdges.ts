/**
 * How the page meets the edges of the screen.
 *
 * Nearly everywhere it is drawn to the very edges (viewport-fit=cover) and keeps its own
 * distance with the --safe-* values of index.css. As an app on the Home Screen of an iPhone
 * or iPad it must not be: iOS 26 and later lay a blur over whatever a page draws beneath the
 * clock, and over a good part of what comes below it, and nothing in the page can take that
 * off. So index.html leaves viewport-fit out and this adds it for everyone else. The Home
 * Screen app starts below the clock and has nothing there to blur, on icons added long ago
 * as well (the status bar's style is read once, when the icon is added; this isn't).
 *
 * Without viewport-fit iOS calls every inset 0, though the page still reaches the bottom of
 * the screen. The room for the bar down there is therefore worked out here (--home-bar).
 */

interface Size {
  width: number;
  height: number;
}

/** What the bar at the bottom of the screen takes from a page that isn't told about it. */
export function homeBar(screen: Size, page: Size): number {
  const long = Math.max(screen.width, screen.height);
  const short = Math.min(screen.width, screen.height);
  if (long > short * 2) {
    if (page.width > page.height) return 21;
    // The clock takes up to 68 points. If more is missing, the page ends above the bar
    // already (iOS before 26), or the keyboard is open.
    return long - page.height > 72 ? 0 : 34;
  }
  // An iPad, or an iPhone with a home button, which has no such bar.
  return short >= 700 ? 20 : 0;
}

function isHomeScreenApp(): boolean {
  // A page in the Mac's Dock says standalone too, but has none of these edges.
  return (navigator as { standalone?: boolean }).standalone === true && navigator.maxTouchPoints > 0;
}

export function initScreenEdges(): void {
  if (!isHomeScreenApp()) {
    const viewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    if (viewport) viewport.content += ', viewport-fit=cover';
    return;
  }
  const root = document.documentElement;
  root.classList.add('zk-home-screen');
  const apply = () => {
    const bar = homeBar(window.screen, { width: window.innerWidth, height: window.innerHeight });
    root.style.setProperty('--home-bar', `${bar}px`);
  };
  window.addEventListener('resize', apply);
  apply();
}
