import { readdirSync, readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Banner } from '../src/app/Banner';

const render = (src: string | null) =>
  renderToStaticMarkup(createElement(Banner, { src, className: 'rounded-lg' }, createElement('b', null, 'on top')));

describe('banners', () => {
  it('are 16:9 and stop growing in a place that is very wide', () => {
    const box = /^<div class="([^"]*)"/.exec(render(null))![1]!.split(' ');
    expect(box).toEqual(
      expect.arrayContaining(['w-full', 'aspect-[16/9]', 'max-h-[clamp(210px,50vh,280px)]', '[container-type:size]', 'rounded-lg']),
    );
  });

  it('show the whole picture over a blurred copy, which is only there when there are sides to fill', () => {
    const html = render('/cdn/1/banner.webp');
    const [sides, whole, ...more] = [...html.matchAll(/<img src="([^"]*)"[^>]*class="([^"]*)"/g)].map((m) => ({
      src: m[1],
      classes: m[2]!.split(' '),
    }));
    expect(more).toEqual([]);
    expect(sides!.src).toBe('/cdn/1/banner.webp');
    expect(sides!.classes).toEqual(expect.arrayContaining(['blur-xl', '[@container(max-aspect-ratio:1.79)]:hidden']));
    expect(whole!.src).toBe('/cdn/1/banner.webp');
    // As high as the box and 16:9 itself: nothing of a 16:9 picture is cut.
    expect(whole!.classes).toEqual(expect.arrayContaining(['h-full', 'aspect-[16/9]', 'object-cover']));
    // Where there are no sides it is as wide as the box, whatever a pixel does.
    expect(whole!.classes).toContain('[@container(max-aspect-ratio:1.79)]:w-full');
    // See-through ones lie on the same dark ground as on the phones.
    expect(whole!.classes).toContain('bg-bg-3');
    expect(html.endsWith('<b>on top</b></div>')).toBe(true);
  });

  it('are a gradient while there is none', () => {
    const html = render(null);
    expect(html).toContain('bg-gradient-to-r');
    expect(html).not.toContain('<img');
    expect(html).toContain('<b>on top</b>');
  });

  it('are drawn by this and nothing else, a person’s and a server’s alike', () => {
    const dir = new URL('../src/app/', import.meta.url);
    const using: string[] = [];
    for (const name of readdirSync(dir)) {
      const code = readFileSync(new URL(name, dir), 'utf8');
      if (/<Banner\b/.test(code)) using.push(name.replace('.tsx', ''));
      const others = [...code.matchAll(/<(\w+)[^<]*?\ssrc=\{[^}]*banner[^}]*\}/gi)].filter((m) => m[1] !== 'Banner');
      expect(others.map((m) => m[0]), name).toEqual([]);
    }
    expect(using.sort()).toEqual([
      'ChannelList',
      'CreateServerView',
      'FamilySettings',
      'GuildSettingsModal',
      'InvitePage',
      'JoinServerView',
      'ProfileCard',
      'SettingsView',
    ]);
  });
});
