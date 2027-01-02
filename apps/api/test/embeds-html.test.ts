import { describe, it, expect } from 'vitest';
import { embedFromHtml, previewedUrls } from '../src/services/embeds';
import { MAX_PARSE_CHARS, parseHtmlMeta } from '../src/services/htmlMeta';

// Link-preview parsing is pure (no network, no DB), so these always run. The
// fetch side is covered by media-proxy.integration.test.ts.

const PAGE_URL = 'https://site.example/articles/1';
const finalUrl = new URL(PAGE_URL);
const embed = (html: string) => embedFromHtml(PAGE_URL, html, finalUrl);
const KEYS = new Set(['og:title', 'og:description', 'description', 'og:site_name', 'og:image', 'twitter:image']);

/** Repeat `unit` until the result is `bytes` long. */
function fill(unit: string, bytes: number): string {
  return unit.repeat(Math.ceil(bytes / unit.length)).slice(0, bytes);
}

describe('the links a message gets previews of', () => {
  it('are none of the hidden ones', () => {
    expect(previewedUrls('||https://site.example/the-end|| or https://site.example/a, `||` https://site.example/b||')).toEqual([
      'https://site.example/a',
      'https://site.example/b||',
    ]);
  });
});

describe('link preview fields', () => {
  it('reads Open Graph tags, resolving relative image and icon URLs', () => {
    const e = embed(`<!doctype html><html><head>
      <meta charset="utf-8">
      <title>Fallback title</title>
      <meta property="og:title" content="The Title">
      <meta property="og:description" content="What it is about">
      <meta property="og:site_name" content="Site">
      <meta property="og:image" content="/img/card.png">
      <link rel="icon" href="/static/fav.png">
    </head><body><p>hi</p></body></html>`);
    expect(e).toEqual({
      url: PAGE_URL,
      kind: 'link',
      title: 'The Title',
      description: 'What it is about',
      imageUrl: 'https://site.example/img/card.png',
      siteName: 'Site',
      faviconUrl: 'https://site.example/static/fav.png',
    });
  });

  it('falls back to <title>, name="description", twitter:image and /favicon.ico', () => {
    const e = embed(`<html><head>
      <title>
        Plain &amp; simple
      </title>
      <meta name="description" content="Generic description">
      <meta name="twitter:image" content="https://cdn.example/t.jpg">
    </head></html>`);
    expect(e).toMatchObject({
      title: 'Plain & simple',
      description: 'Generic description',
      imageUrl: 'https://cdn.example/t.jpg',
      siteName: null,
      faviconUrl: 'https://site.example/favicon.ico',
    });
  });

  it('accepts either attribute order, either quote, any case, unquoted values and />', () => {
    const e = embed(`<HTML><HEAD>
      <META CONTENT='Reversed' PROPERTY='OG:TITLE' />
      <meta content=Unquoted name=description>
      <meta
        data-x="1"
        content="Spread over lines"
        property="og:site_name"/>
      <LINK HREF="/i.ico" REL="Shortcut  Icon">
    </HEAD></HTML>`);
    expect(e).toMatchObject({
      title: 'Reversed',
      description: 'Unquoted',
      siteName: 'Spread over lines',
      faviconUrl: 'https://site.example/i.ico',
    });
  });

  it('prefers property= over name=, and the first tag in the page for a key', () => {
    const e = embed(`<head>
      <meta name="og:title" content="by name">
      <meta property="og:title" content="first by property">
      <meta property="og:title" content="second by property">
      <meta property="og:description" content="">
      <meta property="og:description" content="non-blank wins">
    </head>`);
    expect(e).toMatchObject({ title: 'first by property', description: 'non-blank wins' });
  });

  it('keeps quotes of the other kind and > inside attribute values', () => {
    const e = embed(`<head>
      <meta content="2 > 1, isn't it" property="og:title">
      <meta property="og:description" content='She said "hi"'>
    </head>`);
    expect(e).toMatchObject({ title: "2 > 1, isn't it", description: 'She said "hi"' });
  });

  it('ignores tags inside comments, scripts and other text', () => {
    const e = embed(`<head>
      <!-- <meta property="og:title" content="commented out"> -->
      <script>document.write('<meta property="og:title" content="from a script">')</script>
      <style>/* <link rel="icon" href="/styled.ico"> */</style>
      <title>Real title</title>
    </head>`);
    expect(e).toMatchObject({
      title: 'Real title',
      faviconUrl: 'https://site.example/favicon.ico',
    });
  });

  it('still finds metadata placed in the body', () => {
    // Next.js streams metadata into the body for crawlers it doesn't know.
    const e = embed(`<html><head></head><body><div id="app">${'<p>text</p>'.repeat(500)}</div>
      <meta property="og:title" content="Streamed title">
      <meta property="og:image" content="https://cdn.example/s.png">
    </body></html>`);
    expect(e).toMatchObject({ title: 'Streamed title', imageUrl: 'https://cdn.example/s.png' });
  });

  it('drops non-http(s) image and favicon URLs', () => {
    const e = embed(`<head>
      <meta property="og:title" content="T">
      <meta property="og:image" content="javascript:alert(1)">
      <link rel="icon" href="data:image/png;base64,AAAA">
    </head>`);
    expect(e).toMatchObject({ title: 'T', imageUrl: null, faviconUrl: null });
  });

  it('decodes entities in the icon href', () => {
    const e = embed('<head><title>T</title><link rel="icon" href="/f.png?a=1&amp;b=2"></head>');
    expect(e?.faviconUrl).toBe('https://site.example/f.png?a=1&b=2');
  });

  it('caps long values', () => {
    const e = embed(`<head>
      <meta property="og:title" content="${'t'.repeat(5_000)}">
      <meta property="og:image" content="https://cdn.example/${'i'.repeat(50_000)}.png">
    </head>`);
    expect(e!.title!.length).toBe(200);
    expect(e!.imageUrl!.length).toBeLessThanOrEqual(1024);
  });

  it('returns null when there is nothing to show', () => {
    expect(embed('<html><head><link rel="icon" href="/f.ico"></head><body>hi</body></html>')).toBeNull();
    expect(embed('')).toBeNull();
    expect(embed('not html at all <<< >>> "\'')).toBeNull();
  });
});

describe('parseHtmlMeta', () => {
  it('reads only the requested keys', () => {
    const meta = parseHtmlMeta(
      '<meta property="og:title" content="A"><meta property="og:url" content="B"><meta name="viewport" content="C">',
      KEYS,
    );
    expect([...meta.property]).toEqual([['og:title', 'A']]);
    expect(meta.name.size).toBe(0);
  });

  it('takes only the first <title>', () => {
    expect(parseHtmlMeta('<title></title><svg><title>Icon</title></svg>', KEYS).title).toBe('');
    expect(parseHtmlMeta('<title x="y">One</title><title>Two</title>', KEYS).title).toBe('One');
  });

  it('does not wait for an end tag after a self-closed <style/> or <title/> (inline SVG)', () => {
    const meta = parseHtmlMeta(
      '<body><svg><style/><title/><path d="M0 0"/></svg><meta property="og:title" content="After the icon"></body>',
      KEYS,
    );
    expect(meta.property.get('og:title')).toBe('After the icon');
    expect(meta.title).toBeNull();
  });

  it('reads a slash that ends an unquoted value as part of the value, not as />', () => {
    expect(parseHtmlMeta('<title x=y/>Real</title>', KEYS).title).toBe('Real');
    expect(parseHtmlMeta('<title x="y" />', KEYS).title).toBeNull();
  });

  it('stops cleanly at markup the page never finishes', () => {
    expect(parseHtmlMeta('<meta property="og:title" content="unterminated', KEYS).property.size).toBe(0);
    expect(parseHtmlMeta('<title>no end <meta property="og:title" content="x">', KEYS).title).toBeNull();
    expect(parseHtmlMeta('<!-- <meta property="og:title" content="x">', KEYS).property.size).toBe(0);
    expect(
      parseHtmlMeta('<meta property="og:title" content="kept"><script>var a = "<meta', KEYS).property.get(
        'og:title',
      ),
    ).toBe('kept');
  });

  it('parses only the first MAX_PARSE_CHARS characters', () => {
    const before = '<meta property="og:title" content="early">';
    const pad = fill(' ', MAX_PARSE_CHARS);
    const after = '<meta property="og:description" content="too late">';
    const meta = parseHtmlMeta(before + pad + after, KEYS);
    expect(meta.property.get('og:title')).toBe('early');
    expect(meta.property.has('og:description')).toBe(false);
  });
});

describe('hostile markup finishes quickly (ReDoS regression)', () => {
  // The regexes this replaced backtracked cubically: '<meta content="x" '
  // repeated with no closing '>' took 3 s at 20 KB and hours at 200 KB, all
  // on the event loop. Each body below must parse in well under a second.
  const bodies: Record<string, string> = {
    'brief: 200 KB of <meta content="x" with no >': '<html><head>' + fill('<meta content="x" ', 200_000),
    'brief: 2 MB of <meta content="x" with no >': '<html><head>' + fill('<meta content="x" ', 2 * 1024 * 1024),
    'property after content, no >': '<head>' + fill('<meta content="x" property="og:title" ', 2 * 1024 * 1024),
    'one tag with a million attributes': '<meta ' + fill('name ', 2 * 1024 * 1024),
    'link rel=icon without href, no >': '<head>' + fill('<link rel="icon" ', 2 * 1024 * 1024),
    'title openers with no closer': fill('<title>x', 2 * 1024 * 1024),
    'bare < everywhere': fill('<', 2 * 1024 * 1024),
    'near-miss end tags inside a script': '<script>' + fill('</scriptx', 2 * 1024 * 1024),
    'complete meta tags, repeated': fill('<meta property="og:title" content="x">', 2 * 1024 * 1024),
    'empty tags, repeated': fill('<a>', 2 * 1024 * 1024),
  };

  for (const [name, html] of Object.entries(bodies)) {
    it(name, () => {
      const started = performance.now();
      embed(html);
      expect(performance.now() - started).toBeLessThan(250);
    });
  }
});
