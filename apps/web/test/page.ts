/** Just enough of a browser's page for React to live in: tests press buttons and
    keys in it, and effects run. Nothing is drawn or measured. */
import type { ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { vi } from 'vitest';

class PageNode {
  parentNode: PageNode | null = null;
  childNodes: PageNode[] = [];
  data = '';
  style = { setProperty: () => {} };
  attributes: Record<string, string> = {};
  disabled = false;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  constructor(
    readonly nodeType: number,
    readonly nodeName: string,
    readonly ownerDocument: PageNode & { activeElement?: PageNode },
  ) {}
  get tagName() {
    return this.nodeName;
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get textContent(): string {
    return this.nodeType === 3 ? this.data : this.childNodes.map((n) => n.textContent).join('');
  }
  set textContent(text: string) {
    this.childNodes = [];
    if (text) this.appendChild(Object.assign(new PageNode(3, '#text', this.ownerDocument), { data: text }));
  }
  set nodeValue(text: string) {
    this.data = text;
  }
  appendChild(node: PageNode) {
    return this.insertBefore(node, null);
  }
  insertBefore(node: PageNode, before: PageNode | null) {
    node.parentNode?.childNodes.splice(node.parentNode.childNodes.indexOf(node), 1);
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, node);
    node.parentNode = this;
    return node;
  }
  removeChild(node: PageNode) {
    this.childNodes.splice(this.childNodes.indexOf(node), 1);
    node.parentNode = null;
    // What had the focus takes it along.
    if (node.contains(this.ownerDocument.activeElement ?? null)) this.ownerDocument.activeElement = undefined;
    return node;
  }
  contains(node: PageNode | null): boolean {
    return !!node && (node === this || this.contains(node.parentNode));
  }
  setAttribute(name: string, value: string) {
    this.attributes[name] = String(value);
    if (name === 'disabled') this.disabled = true;
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
    if (name === 'disabled') this.disabled = false;
  }
  addEventListener() {}
  removeEventListener() {}
  focus() {
    if (!this.disabled && document.body.contains(this as never)) this.ownerDocument.activeElement = this;
  }
  all(): PageNode[] {
    return this.childNodes.flatMap((n) => [n, ...n.all()]);
  }
  querySelectorAll(selector: string) {
    if (selector !== 'button:enabled') throw new Error(`The test page doesn't know ${selector}`);
    return this.all().filter((n) => n.nodeName === 'BUTTON' && !n.disabled);
  }
  /** The props React gave it last. */
  get props(): Record<string, (event: unknown) => void> {
    const key = Object.keys(this).find((k) => k.startsWith('__reactProps$'))!;
    return (this as unknown as Record<string, Record<string, (event: unknown) => void>>)[key]!;
  }
}

/** Opens a page with this in it. Undo with `close` and `vi.unstubAllGlobals()`. */
export async function openPage(element: ReactElement) {
  const doc = new PageNode(9, '#document', null as never) as PageNode & Record<string, unknown>;
  const make = (_: string, name: string) => new PageNode(1, name, doc);
  const body = doc.appendChild(make('', 'BODY'));
  Object.assign(doc, {
    body,
    documentElement: body,
    defaultView: globalThis,
    createElement: (name: string) => make('', name.toUpperCase()),
    createElementNS: make,
    createTextNode: (data: string) => Object.assign(new PageNode(3, '#text', doc), { data }),
  });
  const listeners = new Set<(event: unknown) => void>();
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('HTMLElement', PageNode);
  vi.stubGlobal('HTMLIFrameElement', class {});
  vi.stubGlobal('addEventListener', (type: string, on: (event: unknown) => void) => type === 'keydown' && listeners.add(on));
  vi.stubGlobal('removeEventListener', (_: string, on: (event: unknown) => void) => listeners.delete(on));

  /** A few rounds of the event loop: React has rendered in them. */
  const settle = async () => {
    for (let i = 0; i < 6; i++) await new Promise((done) => setTimeout(done, 2));
  };
  const root = createRoot(body.appendChild(make('', 'DIV')) as unknown as HTMLElement);
  const show = async (next: ReactElement) => {
    root.render(next);
    await settle();
  };
  await show(element);

  const button = (name: string) => {
    const found = body.all().filter((n) => n.nodeName === 'BUTTON' && [n.textContent, n.attributes['aria-label']].includes(name) && !n.disabled);
    if (found.length === 0) throw new Error(`No button "${name}" in: ${text()}`);
    return found.at(-1)!;
  };
  /** Every piece of text, with single spaces between them. */
  const text = () =>
    body
      .all()
      .filter((n) => n.nodeType === 3)
      .map((n) => n.data.trim())
      .filter(Boolean)
      .join(' ');
  return {
    show,
    text,
    button,
    has: (role: string) => body.all().find((n) => n.attributes.role === role),
    focused: () => (doc.activeElement as PageNode | undefined)?.textContent,
    /** The last one of that name: a question stands behind the page. */
    press: async (name: string) => {
      const target = button(name);
      target.focus();
      target.props.onClick!({ stopPropagation: () => {}, target, currentTarget: target });
      await settle();
    },
    /** To whoever listens on the window. */
    key: async (key: string, more: object = {}) => {
      const event = { key, preventDefault: () => {}, stopPropagation: () => {}, ...more };
      for (const on of [...listeners]) on(event);
      await settle();
    },
    settle,
    close: async () => {
      root.unmount();
      await settle();
    },
  };
}
