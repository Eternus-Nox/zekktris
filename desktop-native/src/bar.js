/*
 * The bar at the top of the window, where the page has to draw it: the same one as in the Electron app
 * (desktop/src/preload.ts), dot for dot. Its names are the same too, because the website makes room for a bar called
 * `zk-frame` (index.css). What somebody does with it reaches the program like everything a page asks for (bridge.rs).
 *
 * `look.buttons`: those the window has. `look.grips`: the page lies over the window's upper edge. `look.theme`: the last
 * colours of the website, as CSS. `send` hands one text to the program.
 */
(look, send) => {
  'use strict';
  if (window.top !== window) return;
  const tell = (ask, more) => send(JSON.stringify({ ask, ...more }));

  // Not as a <style>: the website's rules (CSP) let none in that they don't know.
  const style = new CSSStyleSheet();
  style.replaceSync(`
    html.zk-frame, html.zk-frame body { height: calc(100dvh - 32px) !important; }
    html.zk-frame body { margin-top: 32px !important; }
    html.zk-frame .min-h-screen { min-height: calc(100dvh - 32px) !important; }
    #zk-frame-bar {
      position: fixed; top: 0; left: 0; right: 0; height: 32px; z-index: 2147483647;
      box-sizing: border-box; display: flex; align-items: center;
      background: rgb(var(--c-bg-0)); border-bottom: 1px solid var(--zk-line-soft, rgba(120, 140, 190, 0.22));
      app-region: drag; user-select: none; font-family: Inter, system-ui, sans-serif;
      .zk-frame-title {
        margin-left: 12px; font-size: 14px; font-weight: 700; letter-spacing: 0.04em;
        background: linear-gradient(90deg, var(--accent), var(--accent-2)); background-clip: text;
        -webkit-text-fill-color: transparent;
      }
      .zk-frame-spacer { flex: 1; }
      .zk-frame-btn {
        width: 46px; height: 32px; padding: 0; border: 0; border-radius: 0; background: transparent; color: #aab4d4;
        display: inline-flex; align-items: center; justify-content: center;
        app-region: no-drag; cursor: default; transition: background 0.12s, color 0.12s;
      }
      &:not(.used) .zk-frame-btn:hover { background: rgba(255, 255, 255, 0.08); color: #e6ecf7; }
      &:not(.used) .zk-frame-btn.close:hover { background: #e23b3b; color: #fff; }
      /* Here somebody takes the window by its upper edge. The other edges lie outside of the page. */
      .zk-frame-edge { position: absolute; top: 0; height: 5px; app-region: no-drag; }
      .zk-frame-edge.top { left: 0; right: 0; cursor: ns-resize; }
      .zk-frame-edge.top-left { left: 0; width: 16px; cursor: nwse-resize; }
      .zk-frame-edge.top-right { right: 0; width: 16px; cursor: nesw-resize; }
      &.full .zk-frame-edge { display: none; }
    }
    /* Where the system has strong colours of its own there is no gradient, and the title would be gone. */
    @media (forced-colors: active) { #zk-frame-bar .zk-frame-title { -webkit-text-fill-color: CanvasText; } }
  `);
  document.adoptedStyleSheets.push(style);

  const ICONS = {
    minimize: '<rect x="0" y="4.5" width="10" height="1" fill="currentColor"/>',
    maximize: '<rect x="0.5" y="0.5" width="9" height="9" fill="none" stroke="currentColor"/>',
    restore:
      '<rect x="0.5" y="2.5" width="7" height="7" fill="none" stroke="currentColor"/><path d="M2.5 2.5 V0.5 H9.5 V7.5 H7.5" fill="none" stroke="currentColor"/>',
    close: '<path d="M1 1 L9 9 M9 1 L1 9" stroke="currentColor" stroke-width="1.2"/>',
  };
  const show = (button, icon) => {
    button.innerHTML = `<svg width="10" height="10" viewBox="0 0 10 10">${ICONS[icon]}</svg>`;
    button.title = button.ariaLabel = icon[0].toUpperCase() + icon.slice(1);
  };

  const bar = document.createElement('div');
  bar.id = 'zk-frame-bar';
  const add = (kind, name, more) => {
    const part = Object.assign(document.createElement(kind), { className: `zk-frame-${name}` }, more);
    bar.append(part);
    return part;
  };
  // What somebody types goes on where it went before, also after they moved the window.
  bar.onmousedown = (e) => e.preventDefault();
  // The window may be gone before the mouse has left the button. The page never hears of that, and the button would still
  // be red when somebody opens the window again. Chromium then tells of a mouse that is where it was.
  let used;
  bar.onclick = ({ x, y }) => {
    used = { x, y };
    bar.classList.add('used');
  };
  const moved = ({ x, y }) => x !== used?.x || y !== used.y;
  window.addEventListener('mousemove', (e) => moved(e) && bar.classList.remove('used'), true);
  add('span', 'title', { textContent: 'Zekktris' });
  add('span', 'spacer');
  for (const name of look.buttons) show(add('button', `btn ${name}`, { tabIndex: -1, onclick: () => tell(name) }), name);

  // Without this button the window has only one size.
  const middle = bar.querySelector('.maximize');
  if (middle) {
    for (const edge of look.grips ? ['top', 'top-left', 'top-right'] : []) {
      add('div', `edge ${edge}`, { onmousedown: (e) => { if (e.button === 0) tell('pull', { edge }); } });
    }
    window.addEventListener('zekktris-desktop', (e) => {
      if (e.detail.word !== 'maximized') return;
      bar.classList.toggle('full', e.detail.value);
      show(middle, e.detail.value ? 'restore' : 'maximize');
    });
    tell('maximized');
  }

  // The website has the first of its themes until its script has run, and the bar the last one. From then on the page's own
  // colours count, if it has any: the app's own pages have none.
  let theme = look.theme;
  const paint = () => {
    bar.style.cssText = theme;
    if (document.readyState === 'loading') return;
    const page = getComputedStyle(document.documentElement);
    for (const name of [...bar.style]) if (page.getPropertyValue(name)) bar.style.removeProperty(name);
  };
  paint();
  // A page without a script is ready before its colours are there.
  for (const when of ['DOMContentLoaded', 'load']) window.addEventListener(when, paint);
  window.addEventListener('zekktris-desktop', (e) => {
    if (e.detail.word !== 'theme') return;
    theme = e.detail.value;
    paint();
  });

  // As soon as there is anything of the page. Beside its body: whatever the page does in there, the bar stays.
  const put = () => {
    document.documentElement?.classList.add('zk-frame');
    document.documentElement?.append(bar);
    return bar.isConnected;
  };
  if (!put()) new MutationObserver((_, watch) => put() && watch.disconnect()).observe(document, { childList: true });
}
