import { deflateRawSync, deflateSync, gzipSync } from 'node:zlib';
import { signMediaUrl } from '../../src/lib/mediaProxyUrl';
import { fixture, gif, png } from '../../test/helpers/pictures';
import type { Page } from '../post-office';
import type { Story } from '../twin';

/** Names say which address they have. */
const SITE = 'site.93-184-216-34.test';
const HTML = { 'content-type': 'text/html; charset=utf-8' };
const page = (body: string | Buffer, more: Record<string, string> = {}): Page => ({ body, headers: { ...HTML, ...more } });
const to = (location: string, status = 302): Page => ({ status, headers: { location: Buffer.from(location).toString('latin1') } });

const CARD = `<!doctype html><html><head><title>Not this</title>
  <meta property="og:title" content="Tom &amp; Jerry — 😀"><meta name="description" content="What it is &quot;about&quot;">
  <meta property="og:site_name" content="A site"><meta property="og:image" content="/i/card.png?a=1&amp;b=2"><link rel="icon" href="icon.svg">
</head><body>…</body></html>`;

/** What is at which path of that site. */
const PAGES: Record<string, Page> = {
  '/card': page(CARD),
  '/title': { headers: { 'content-type': 'TEXT/HTML' }, body: '<title>Only a title</title>' },
  '/nothing': page('<p>Nothing about itself</p>'),
  '/empty': page(''),
  '/other?q=ü': page(CARD),
  '/zipped': page(gzipSync(CARD), { 'content-encoding': 'gzip' }),
  '/deflated': page(deflateSync(CARD), { 'content-encoding': 'deflate' }),
  '/bare': page(deflateRawSync(CARD), { 'content-encoding': 'Deflate' }),
  '/twice': page(deflateSync(gzipSync(CARD)), { 'content-encoding': 'gzip, deflate' }),
  '/not-zipped': page(CARD, { 'content-encoding': 'gzip' }),
  '/half-zipped': page(gzipSync(CARD + 'x'.repeat(3000)).subarray(0, 300), { 'content-encoding': 'gzip' }),
  '/strange': page(CARD, { 'content-encoding': 'strange' }),
  '/six-times': page(CARD, { 'content-encoding': 'gzip, gzip, gzip, gzip, gzip, gzip' }),
  '/bomb': page(gzipSync(Buffer.concat([Buffer.from(CARD), Buffer.alloc(30_000_000, ' ')])), { 'content-encoding': 'gzip' }),
  '/half': { ...page('<title>As far as it came</title><meta property="og:title" content="No'), cut: true },
  '/none': { ...page(''), cut: true },
  '/long': page(`<title>The beginning</title>${' '.repeat(3_000_000)}<meta property="og:title" content="Too late">`),
  '/latin': page(Buffer.from('<title>caf\xe9</title>', 'latin1')),
  '/entities': page('<title>&lt;b&gt; &amp;amp; &#39;&#x27;&nbsp;&eacute;</title>'),
  '/picture': { headers: { 'content-type': 'image/png' }, body: png(3, 2) },
  '/plain': { headers: { 'content-type': 'text/plain' }, body: CARD },
  '/untyped': { body: CARD },
  '/missing': { ...page(CARD), status: 404 },
  '/broken': { ...page(CARD), status: 503 },
  '/created': { ...page(CARD), status: 201 },
  '/to-card': to('/card'),
  '/to-near': to('card?x', 307),
  '/to-other': to('https://other.93-184-216-35.test/card'),
  '/to-plain': to(`http://${SITE}/card`, 301),
  '/to-name': to('/ü/😀'),
  '/%C3%BC/%F0%9F%98%80': page('<title>A name with more than ASCII</title>'),
  '/to-inside': to('http://inside.10-0-0-1.test/'),
  '/to-mail': to('mailto:sam@example.test'),
  '/to-nothing': to('http://'),
  '/to-nowhere': { status: 302 },
  '/3': to('/2'),
  '/2': to('/1'),
  '/1': to('/card'),
  '/4': to('/3'),
  '/round': to('/round'),
};

const LINKS = [
  ...Object.keys(PAGES).map((path) => `https://${SITE}${path}`),
  `http://${SITE}/card`, `HTTP://${SITE.toUpperCase()}/card`, `https://${SITE}:8443/card`, `https://${SITE}/card#part`, `https://${SITE}/card.,;!?))`, `https://${SITE}/nowhere`,
  `see https://${SITE}/title and http://${SITE}/card`, `https://${SITE}`, `https://${SITE}/a"b`, `https://${SITE}/ü`, `https://${SITE}/a%20b?c=d&e=%C3%BC`,
  // Not to be asked.
  `https://sam:secret@${SITE}/card`, `https://${SITE}:22/card`, `https://${SITE}:6667/card`, 'https://inside.10-0-0-1.test/', 'https://inside.fd00--1.test/', 'http://unknown.test/', 'http://localhost/', 'http://127.0.0.1/', 'http://127.1:3000/', 'http://2130706433/', 'http://0x7f000001/',
  'http://[::1]/', 'http://[::ffff:10.0.0.1]/', 'http://[fe80::1]/', 'http://169.254.169.254/latest/meta-data', 'http://100.64.0.1/', 'http://0.0.0.0/', 'http://224.0.0.1/',
  // Where the first address is one in here, and the second is not.
  'https://both.10-0-0-1.93-184-216-34.test/', 'https://sixth.2606-4700--1111.test/', 'http://93.184.216.34/', 'http://[2606:4700::1111]/',
  // Not links to a page.
  'ftp://site.test/', 'mailto:sam@example.test', 'javascript:alert(1)', 'data:text/html,<title>x</title>', 'https://', 'https:', 'http://a b/', 'card', '', ' ', 'https://.', '//site.test/', `x${'https'}://${SITE}/title`,
];

const LIMITS = ['unfurl-user'];

const previews: Story = {
  name: 'links: what they lead to',
  async tell({ get, page: put, again, town }) {
    const { nick, stan, kid, mute, ban, dan, lena, bob } = town;
    for (const [path, one] of Object.entries(PAGES)) put(`${SITE}${path}`, one);
    for (const address of [`${SITE}:8443/card`, 'other.93-184-216-35.test/card', 'both.10-0-0-1.93-184-216-34.test/', 'sixth.2606-4700--1111.test/', '93.184.216.34/', '[2606:4700::1111]/']) put(address, page(CARD));
    const ask = (link: string) => `/unfurl?url=${encodeURIComponent(link)}`;
    for (const [i, link] of LINKS.entries()) {
      if (i % 50 === 0) again(...LIMITS);
      await get(nick, ask(link));
    }
    again(...LIMITS);
    // What was found is kept, and that there was nothing as well.
    for (const path of ['/card', '/nothing', '/missing', '/to-inside']) {
      put(`${SITE}${path}`, page('<title>Another one</title>'));
      for (const who of [nick, stan, kid, mute, ban, dan, lena, bob, null]) await get(who, ask(`https://${SITE}${path}`));
    }
    await get(nick, ask(`https://${SITE}/card`), { shaken: true, fresh: LIMITS });
    for (const query of ['', '?url', '?url=', `?url=https://${SITE}/card&url=https://${SITE}/title`, `?url=https://${SITE}/card&x=1`, `?url=%E0%A4%A&x`, `?URL=https://${SITE}/card`]) await get(nick, `/unfurl${query}`);
    again(...LIMITS);
    for (let i = 0; i < 62; i++) await get(nick, ask(`https://${SITE}/title`));
  },
};

const PICTURES: Record<string, Page> = {
  '/a.png': { headers: { 'content-type': 'image/png' }, body: png(30, 20) },
  '/a.gif': { headers: { 'content-type': 'application/octet-stream' }, body: gif(12, 10, 2) },
  '/a.jpg': { headers: { 'content-type': 'image/png' }, body: fixture('flat.jpg') },
  '/a.webp': { body: fixture('lossless.webp') },
  '/zipped.png': { headers: { 'content-type': 'image/png', 'content-encoding': 'gzip' }, body: gzipSync(png(30, 20)) },
  '/a.svg': { headers: { 'content-type': 'image/svg+xml' }, body: '<svg xmlns="http://www.w3.org/2000/svg"/>' },
  '/svg.png': { headers: { 'content-type': 'image/png' }, body: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>' },
  '/page.png': { headers: { 'content-type': 'text/html' }, body: png(30, 20) },
  '/empty.png': { headers: { 'content-type': 'image/png' } },
  '/wide.png': { headers: { 'content-type': 'image/png' }, body: png(9000, 1) },
  '/half.png': { headers: { 'content-type': 'image/png' }, body: png(30, 20).subarray(0, 60), cut: true },
  '/long.png': { headers: { 'content-type': 'image/png' }, body: Buffer.concat([png(30, 20), Buffer.alloc(5 * 1024 * 1024)]) },
  '/moved.png': to('/a.png'),
  '/inside.png': to('http://127.0.0.1/a.png'),
};

const pictures: Story = {
  name: 'links: pictures that lie elsewhere',
  alone: 'each of them keeps the pictures it has fetched',
  more(world) {
    // Two more, and that address has had enough.
    world.redis.push(['SET', 'zekktris:ratelimit:media-proxy-ip:203.0.113.77', '298', 'PX', '60000'], ['SET', 'zekktris:ratelimit:media-proxy-ip:2001:db8:0:7::/64', '299', 'PX', '60000']);
  },
  async tell({ get, page: put, town }) {
    for (const [path, one] of Object.entries(PICTURES)) put(`${SITE}${path}`, one);
    const at = (address: string, signature = signMediaUrl(address)) => `/media-proxy?u=${encodeURIComponent(address)}&s=${signature}`;
    const all = [...Object.keys(PICTURES).map((path) => `https://${SITE}${path}`), `http://${SITE}/a.png`, `https://${SITE}/missing.png`, 'https://unknown.test/a.png', 'http://[::1]/a.png', 'nothing', '/cdn/1/a/b.png'];
    // The second time from what is kept.
    for (const _ of [1, 2]) for (const address of all) await get(null, at(address));
    await get(town.nick, at(all[0]!));
    await get(null, at(all[0]!, signMediaUrl(all[1]!)));
    for (const signature of ['', 'x', 'ü', `${signMediaUrl(all[0]!)}=`, 'x'.repeat(64), 'x'.repeat(65)]) await get(null, at(all[0]!, encodeURIComponent(signature)));
    for (const address of ['', 'x'.repeat(2048), 'x'.repeat(2049)]) await get(null, at(address));
    // Not shaken: a HEAD is for Node, which would have to fetch it, too.
    for (const query of ['', '?', '?u&s', '?u=&s=', `?u=${all[0]!}`, `?s=${signMediaUrl(all[0]!)}`, `${at(all[0]!).slice('/media-proxy'.length)}&u=x`, `${at(all[0]!).slice('/media-proxy'.length)}&x=1`, '?u=%E0%A4%A&s=x']) await get(null, `/media-proxy${query}`);
    for (const address of ['203.0.113.77', '2001:db8:0:7::1']) {
      for (const n of [1, 2, 3]) await get(null, at(`https://${SITE}/${n}.png?${address}`), { headers: { 'x-forwarded-for': address } });
      await get(null, at(all[0]!), { headers: { 'x-forwarded-for': address } });
    }
  },
};

export default [previews, pictures];
