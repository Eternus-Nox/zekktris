import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { homeBar, initScreenEdges } from '../src/lib/screenEdges';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8');

/** The page as initScreenEdges() sees it. */
function page(nav: { standalone?: boolean; maxTouchPoints: number }, inner = { width: 440, height: 894 }) {
  const viewport = { content: 'width=device-width' };
  const classes = new Set<string>();
  const values = new Map<string, string>();
  const heard: Array<() => void> = [];
  const win = {
    screen: { width: 440, height: 956 },
    innerWidth: inner.width,
    innerHeight: inner.height,
    addEventListener: (_: string, fn: () => void) => heard.push(fn),
  };
  vi.stubGlobal('navigator', nav);
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', {
    querySelector: () => viewport,
    documentElement: {
      classList: { add: (name: string) => classes.add(name) },
      style: { setProperty: (name: string, value: string) => values.set(name, value) },
    },
  });
  return { viewport, classes, values, win, resized: () => heard.forEach((fn) => fn()) };
}

describe('the page at the edges of the screen', () => {
  beforeEach(() => vi.unstubAllGlobals());
  afterEach(() => vi.unstubAllGlobals());

  it('is not drawn beneath the clock in an iOS Home Screen app', () => {
    const p = page({ standalone: true, maxTouchPoints: 5 });
    initScreenEdges();
    expect(p.viewport.content).not.toContain('viewport-fit');
    expect(p.classes).toContain('zk-home-screen');
    expect(p.values.get('--home-bar')).toBe('34px');
  });

  it('follows the page when it turns or the keyboard opens', () => {
    const p = page({ standalone: true, maxTouchPoints: 5 });
    initScreenEdges();
    p.win.innerHeight = 560;
    p.resized();
    expect(p.values.get('--home-bar')).toBe('0px');
    Object.assign(p.win, { innerWidth: 956, innerHeight: 440 });
    p.resized();
    expect(p.values.get('--home-bar')).toBe('21px');
  });

  it.each([
    ['a browser on a phone', { maxTouchPoints: 5 }],
    ['Safari on an iPhone', { standalone: false, maxTouchPoints: 5 }],
    ['a web app in the Mac Dock', { standalone: true, maxTouchPoints: 0 }],
  ])('is drawn to the edges in %s', (_, nav) => {
    const p = page(nav);
    initScreenEdges();
    expect(p.viewport.content).toBe('width=device-width, viewport-fit=cover');
    expect(p.classes.size + p.values.size).toBe(0);
  });

  it.each([
    ['iPhone 17 Pro Max', [440, 956], [440, 894], 34],
    ['iPhone 17 Pro', [402, 874], [402, 812], 34],
    ['iPhone Air', [420, 912], [420, 844], 34],
    ['iPhone 11', [414, 896], [414, 848], 34],
    ['an iPhone whose page ends above the bar', [402, 874], [402, 778], 0],
    ['iPhone 17 Pro on its side', [402, 874], [750, 402], 21],
    ['iPhone SE', [375, 667], [375, 647], 0],
    ['iPad Pro 13', [1032, 1376], [1032, 1344], 20],
    ['iPad mini on its side', [744, 1133], [1133, 712], 20],
  ])('leaves room for the bar at the bottom: %s', (_, [sw, sh], [w, h], bar) => {
    expect(homeBar({ width: sw!, height: sh! }, { width: w!, height: h! })).toBe(bar);
  });

  it('has a page that says nothing of its own about the edges', () => {
    const viewport = /<meta\s+name="viewport"\s+content="([^"]+)"/.exec(html)![1];
    expect(viewport).toContain('width=device-width');
    expect(viewport).not.toContain('viewport-fit');
    expect(html).toContain('name="apple-mobile-web-app-status-bar-style" content="default"');
    expect(html).toContain('<div class="zk-status-strip" aria-hidden="true"></div>');
  });

  it('names the colour of the status bar the way iOS looks for it', () => {
    const rule = /html\.zk-home-screen \.zk-status-strip \{([^}]+)\}/.exec(css)![1]!;
    expect(rule).toContain('position: fixed');
    expect(Number(/height: (\d+)px/.exec(rule)![1])).toBeGreaterThan(10);
    expect(rule).toContain('left: 0');
    expect(rule).toContain('right: 0');
    expect(rule).toMatch(/background-color: theme\('colors\.bg\.1'\)/);
  });
});
