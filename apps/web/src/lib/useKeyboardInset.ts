/**
 * useKeyboardInset
 * ----------------
 * On mobile, when the soft keyboard slides up, iOS Safari (in particular)
 * may keep the layout viewport at full height while the visual viewport
 * shrinks — leaving anything anchored at the bottom of the layout
 * viewport (composer, voice controls, etc.) hidden under the keyboard.
 *
 * Both `interactive-widget=resizes-content` in the viewport meta and the
 * `dvh` length unit are SUPPOSED to handle this; in practice iOS Safari
 * support is uneven. As a safety net we observe `window.visualViewport`
 * directly and publish the keyboard height as a CSS custom property
 * (`--kb-inset`) on the document root. Anything that needs to stay above
 * the keyboard can then `padding-bottom: var(--kb-inset, 0px)` or
 * equivalent, and stay glued to the visual-viewport bottom even when
 * the layout viewport doesn't budge. With it goes the class `zk-vkb-open`,
 * which takes the composer's room for the home indicator away: dead space
 * between the text box and an open keyboard.
 *
 * The hook is a singleton — called once from Shell. The listener is
 * cleaned up on unmount, and the CSS var is cleared so the inset
 * doesn't bleed into post-mount pages.
 *
 * No-op outside browsers that support visualViewport (basically every mobile
 * browser in the last several years; the typeof check guards Safari < 13 and
 * any SSR pre-hydration pass).
 */

import { useEffect } from 'react';

export function useKeyboardInset(): void {
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const vv = window.visualViewport;
    if (!vv) return;
    // Capture the non-null reference for the inner closure — TS doesn't
    // carry the truthy narrowing through nested function definitions.
    const viewport = vv;

    // Both in one step, with nothing measured in between: a list that had only
    // the composer's few pixels more for a moment was moved up by them, and took
    // that for its reader scrolling away from the newest message.
    function show(inset: number) {
      const root = document.documentElement;
      root.style.setProperty('--kb-inset', `${inset}px`);
      // Not for a browser bar that comes or goes.
      root.classList.toggle('zk-vkb-open', inset > 60);
    }

    function apply() {
      // Zoomed in, only a part of the page is in view, keyboard or not.
      if (viewport.scale > 1.01) return show(0);
      const inset = Math.max(
        0,
        // Total height not covered by the visual viewport. window.innerHeight
        // is the layout viewport's height; viewport.height is the visible
        // portion. offsetTop accounts for pinch-zoom panning so we don't
        // over-correct when the user has zoomed in on iOS.
        window.innerHeight - viewport.height - viewport.offsetTop,
      );
      show(inset);
    }

    // iOS Safari frequently fails to fire visualViewport `resize`/`scroll`
    // when the keyboard DISMISSES (it fires reliably on open, not on close).
    // The inset then stays frozen at the keyboard height and the layout grid
    // is left permanently squeezed upward until something else forces a
    // recompute — exactly the "screen pushed up and never recovers" report.
    //
    // The focused field losing focus is the one reliable "keyboard is
    // closing" signal, so we use `focusout` as a fallback. We defer one tick
    // because `focusout` fires before the next field's `focusin`; if focus is
    // just moving to another text field the keyboard stays up and we leave the
    // inset alone. Otherwise we snap the inset to 0 immediately (instant
    // visual recovery) and re-measure once the viewport has settled, which
    // corrects either direction without trusting the flaky resize event.
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    function isEditable(el: Element | null): boolean {
      if (!el) return false;
      const tag = el.tagName;
      return (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        (el as HTMLElement).isContentEditable
      );
    }
    function onFocusOut() {
      settleTimer = setTimeout(() => {
        if (isEditable(document.activeElement)) return; // moved to another field
        show(0);
        // iOS scrolls the DOCUMENT up to keep the focused composer above the
        // keyboard and does NOT restore that scroll on dismiss, so the composer
        // stays lifted. The document should never hold a scroll offset (only inner
        // containers scroll), so snap it back to 0. No-op where iOS didn't
        // scroll the document (desktop, or the document was already at 0).
        try {
          window.scrollTo(0, 0);
          if (document.scrollingElement) document.scrollingElement.scrollTop = 0;
          document.documentElement.scrollTop = 0;
          document.body.scrollTop = 0;
        } catch {
          // ignore — scroll reset is best-effort
        }
        settleTimer = setTimeout(() => {
          if (!isEditable(document.activeElement)) apply();
        }, 250);
      }, 0);
    }

    apply();
    viewport.addEventListener('resize', apply);
    viewport.addEventListener('scroll', apply);
    // iOS moves the page up for the keyboard and tells the viewport of it only
    // once that has come to rest: until then the page would be lifted twice.
    window.addEventListener('scroll', apply);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      viewport.removeEventListener('resize', apply);
      viewport.removeEventListener('scroll', apply);
      window.removeEventListener('scroll', apply);
      document.removeEventListener('focusout', onFocusOut);
      if (settleTimer) clearTimeout(settleTimer);
      document.documentElement.style.removeProperty('--kb-inset');
      document.documentElement.classList.remove('zk-vkb-open');
    };
  }, []);
}
