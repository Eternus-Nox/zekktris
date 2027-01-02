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

  it('has its marks elsewhere as before', () => {
    expect(html('_(ツ)_ and a_b_c')).toBe('<em>(ツ)</em> and a<em>b</em>c');
  });

  it('has links that end where the sentence goes on', () => {
    const links = (text: string) => [...html(text).matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    expect(links('See https://example.com/a, https://example.com/b. (https://example.com/c)')).toEqual(['https://example.com/a', 'https://example.com/b', 'https://example.com/c']);
    expect(links('https://example.com/Zekk_(pet)! https://example.com/?a=1;b')).toEqual(['https://example.com/Zekk_(pet)', 'https://example.com/?a=1;b']);
    expect(html('at https://example.com/a...')).toMatch(/>https:\/\/example\.com\/a<\/a>\.\.\.$/);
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
