/** The guides on GitHub: their examples are the files that the tests start, and no link in them leads nowhere. */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GUIDES } from '../src/lib/sourceCode';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
const PAGES = ['README.md', 'docs/SELF-HOSTING.md', 'docs/BOTS.md', 'docs/WEBHOOKS.md'];

/** The name that GitHub gives a heading, for links to it. */
const anchor = (heading: string) =>
  heading.toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').trim().replaceAll(' ', '-');
const anchors = (path: string) =>
  [...read(path).replace(/^```[^]*?^```/gm, '').matchAll(/^#+ (.+)$/gm)].map(([, heading]) => anchor(heading!));

describe('the guides', () => {
  it.each(readdirSync(join(ROOT, 'docs/examples')))('show %s as it is', (name) => {
    const guides = read('docs/BOTS.md') + read('docs/WEBHOOKS.md');
    expect(guides).toMatch(/^```/m);
    expect(guides.includes(`\n${read(`docs/examples/${name}`).trimEnd()}\n\`\`\``)).toBe(true);
  });

  it.each(PAGES)('%s: every link into the repository leads somewhere', (page) => {
    const links = [...read(page).matchAll(/\]\(((?!https?:)[^)\s]+)\)/g)].map(([, link]) => link!);
    const broken = links.filter((link) => {
      const [path, heading] = link.split('#');
      const file = path ? join(dirname(page), path) : page;
      return !existsSync(join(ROOT, file)) || (heading !== undefined && !anchors(file).includes(heading));
    });
    expect(links.length).toBeGreaterThan(0);
    expect(broken).toEqual([]);
  });

  it('are where the website looks for them', () => {
    for (const address of Object.values(GUIDES)) {
      const [, path] = address.split('/blob/master/');
      expect(address).toMatch(/^https:\/\/github\.com\//);
      expect(existsSync(join(ROOT, path!))).toBe(true);
    }
  });

  it.each(['marketing/index.html', 'marketing/self-hosting/index.html'])('are where %s sends people who want their own server', (page) => {
    const sent = [...read(page).matchAll(/https:\/\/github\.com\/[^"#]+\.md/g)].map(([address]) => address);
    expect(new Set(sent)).toEqual(new Set([GUIDES.selfHosting]));
    expect(read(page)).not.toMatch(/href="(self-hosting\/|#self-host)/);
  });
});
