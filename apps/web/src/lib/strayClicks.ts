/**
 * Text selected with the mouse may end beside its field. Browsers make that a
 * click on whatever holds both ends, such as the ground behind a form, and the
 * form closed with all that had been typed. Nobody hears of such a click now.
 */
export function ignoreStrayClicks(page: Pick<Window, 'addEventListener'> = window): void {
  let field: Element | null = null;
  page.addEventListener(
    'pointerdown',
    (e) => {
      field = (e.target as Element).closest?.('input:not([type=checkbox]):not([type=radio]), textarea') ?? null;
    },
    true,
  );
  page.addEventListener(
    'click',
    (e) => {
      const from = field;
      field = null;
      // One by keyboard has no `detail`.
      if (from && e.detail > 0 && !from.contains(e.target as Node)) e.stopImmediatePropagation();
    },
    true,
  );
}
