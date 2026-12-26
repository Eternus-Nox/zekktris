import { describe, expect, it } from 'vitest';
import { ignoreStrayClicks } from '../src/lib/strayClicks';

/** A page with a form: a field, a button and a box to tick, on a ground that closes it. */
function page() {
  const heard: Record<string, (e: unknown) => void> = {};
  ignoreStrayClicks({ addEventListener: (type: string, listener: never) => void (heard[type] = listener) });
  const field = { closest: () => field, contains: (other: unknown) => other === field };
  const button = { closest: () => null };
  const box = { closest: (what: string) => (what.includes('checkbox') ? null : box) };
  const label = { closest: () => null };
  const ground = { closest: () => null };
  const press = (target: unknown) => heard.pointerdown!({ target });
  /** Whether the page hears of it. */
  const click = (target: unknown, detail = 1) => {
    let isHeard = true;
    heard.click!({ target, detail, stopImmediatePropagation: () => void (isHeard = false) });
    return isHeard;
  };
  return { field, button, box, label, ground, press, click };
}

describe('clicks nobody made', () => {
  it('text selected beyond its field is no click on what lies there', () => {
    const { field, ground, press, click } = page();
    press(field);
    expect(click(ground)).toBe(false);
    press(ground);
    expect(click(ground)).toBe(true);
  });

  it('a click in the field, on a button or on the ground is one', () => {
    const { field, button, ground, press, click } = page();
    for (const one of [field, button, ground]) {
      press(one);
      expect(click(one)).toBe(true);
    }
  });

  it('a box is ticked by its label, wherever on the two the mouse was', () => {
    const { box, label, press, click } = page();
    press(box);
    expect(click(label)).toBe(true);
  });

  it('so is one by keyboard, wherever the mouse was pressed before', () => {
    const { field, button, press, click } = page();
    press(field);
    expect(click(button, 0)).toBe(true);
  });

  it('a press that came to no click is forgotten with the next', () => {
    const { field, button, press, click } = page();
    press(field);
    press(button);
    expect(click(button)).toBe(true);
  });
});
