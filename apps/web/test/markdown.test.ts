/* What people see of a message's text (src/lib/markdown.tsx), also in a message that is forwarded. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ForwardSource } from '@zekktris/client';
import { renderMessageContent, type RenderContext } from '../src/lib/markdown';
import { SHRUG } from '../src/lib/slashCommands';

vi.mock('../src/app/Attachments', () => ({ Attachments: () => null }));
const { ForwardedMessageBlock } = await import('../src/app/ForwardedMessageBlock');

const context = { lookupUser: () => undefined, lookupChannel: () => undefined } as unknown as RenderContext;
const render = (text: string) => renderMessageContent(text, context);
const html = (text: string) => renderToStaticMarkup(createElement('i', null, render(text))).slice(3, -4);

describe('a message', () => {
  it('keeps both arms of a shrug, whatever stands around it', () => {
    expect(html(SHRUG)).toBe(SHRUG);
    expect(html(`no idea ${SHRUG} **at all** ${SHRUG}`)).toBe(`no idea ${SHRUG} <strong>at all</strong> ${SHRUG}`);
    expect(html(`\`${SHRUG}\``)).toContain(`>${SHRUG}</code>`);
  });

  it('has links that end where the sentence goes on', () => {
    const links = (text: string) => [...html(text).matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    expect(links('See https://example.com/a, https://example.com/b. (https://example.com/c)')).toEqual(['https://example.com/a', 'https://example.com/b', 'https://example.com/c']);
    expect(links('https://example.com/Zekk_(pet)! https://example.com/?a=1;b')).toEqual(['https://example.com/Zekk_(pet)', 'https://example.com/?a=1;b']);
    expect(html('at https://example.com/a...')).toMatch(/>https:\/\/example\.com\/a<\/a>\.\.\.$/);
  });

  it('has its marks elsewhere as before', () => {
    expect(html('_(ツ)_ and a_b_c')).toBe('<em>(ツ)</em> and a<em>b</em>c');
  });
});

describe('hidden words', () => {
  /** What is there to read, and for a screen reader: the layers of the blur are no text. */
  const text = (said: string) =>
    html(said)
      .replace(/<div inert="".*$/s, '')
      .replace(/<span class="zk-hidden-gone">.*?<\/span><\/span>/gs, '*')
      .replace(/ class="[^"]*"/g, '');

  it('leave their room empty and say that they are there', () => {
    expect(text('It was ||the cook||.')).toBe('<div><div>It was <span data-hidden="0" role="button" tabindex="0" aria-label="Hidden text. Show it">*.</div>');
    expect(html('It was ||the cook||.').match(/the cook/g)).toHaveLength(2);
    expect(html('It was ||the cook||.').match(/It was/g)).toHaveLength(2);
  });

  it('may stand in the middle of a style, and have their own', () => {
    expect(text('**so ||it|| was** ||**he**||')).toMatch(/^<div><div><strong>so <span data-hidden="0".*>\* was<\/strong> <span data-hidden="1".*>\*<\/div>$/);
    expect(html('||**he** https://example.com/a||')).toContain('<strong>he</strong> <a href="https://example.com/a"');
  });

  it('keeps every word of code on one line', () => {
    expect(html('```let a = 1```')).toContain('>let a = 1</code>');
    expect(html('```code```')).toContain('>code</code>');
    expect(html('```c#\nvar a;\n```')).toContain('>var a;');
    expect(html('```c#\nvar a;\n```')).not.toContain('c#');
  });

  it('end no link and no code: bars in code are bars', () => {
    expect(html('https://example.com/||a||')).toContain('href="https://example.com/"');
    expect(html('`a||b||c`')).not.toContain('zk-hidden');
    expect(html('```\n||a||\n```')).not.toContain('zk-hidden');
  });

  it('can be code, and stand between code', () => {
    expect(html('||```js\nlet a;\n```||')).toMatch(/zk-hidden-gone"><code[^>]*>let a;<\/code>/);
    const between = html('```\na\n``` ||b|| ```\nc\n```');
    expect(between.indexOf('<pre')).toBeLessThan(between.indexOf('data-hidden'));
    expect(between.lastIndexOf('<pre')).toBeGreaterThan(between.indexOf('data-hidden'));
  });

  it('leave what follows a message on its last line', () => {
    const after = (said: string) => renderToStaticMarkup(createElement('i', null, renderMessageContent(said, context, '(edited)')));
    expect(after('a')).toBe('<i>a(edited)</i>');
    expect(after('a ||b||')).toMatch(/<\/span>\(edited\)<\/div>/);
    expect(after('||b|| ```c```').match(/\(edited\)/g)).toHaveLength(1);
  });
});

describe('a forwarded message', () => {
  const source: ForwardSource = {
    messageId: '1',
    content: 'Look: https://example.com/a **now**\nand here',
    createdAt: new Date().toISOString(),
    deleted: false,
    author: null,
    channel: null,
    attachments: [],
  } as unknown as ForwardSource;
  const block = (more: Partial<ForwardSource> = {}) => renderToStaticMarkup(createElement(ForwardedMessageBlock, { source: { ...source, ...more }, render }));

  it('has links to click and its marks, like any other', () => {
    expect(block()).toContain('href="https://example.com/a"');
    expect(block()).toContain('<strong>now</strong>\nand here');
  });

  it('says nothing any more once it is deleted', () => {
    expect(block({ deleted: true })).toContain('[deleted]');
    expect(block({ deleted: true })).not.toContain('example.com');
  });
});
