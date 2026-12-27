// The links that Node finds in texts, and what it makes of pages, for the test of
// crates/zk-app/src/previews.rs. In apps/api, with DATABASE_URL, JWT_SECRET, JWT_REFRESH_SECRET and PUBLIC_URL:
//   node --import @zekktris/tsconfig/run ../../rust/tools/preview-vectors.mjs ../../rust/crates/zk-app/tests/vectors/previews.json [how many at random] [seed]
import { writeFileSync } from 'node:fs';

const { embedFromHtml, extractUrls } = await import(new URL('../../apps/api/src/services/embeds.ts', import.meta.url).href);
const [file, many = '300', seed = '1'] = process.argv.slice(2);
let state = Number(seed);
const random = (below) => (state = (state * 48271) % 2147483647) % below;
const one = (from) => from[random(from.length)];

const texts = [
  '', 'no links', 'http://a.example', 'see https://a.example/b?c=d#e.', 'HTTP://A.example/X, hTTpS://b.example!', 'http://', 'http://.', 'http:// a.example', 'https://)', 'http//a', 'http:/a.example', 'ttp://a.example',
  '(https://a.example/b)', '<https://a.example>', '"https://a.example"', "'https://a.example'", '[a](https://a.example/b) c', 'https://a.example/(b).', 'https://a.example/b...', 'https://a.example/;,!?)).', 'https://a.example/b.c.',
  'xhttps://a.example', 'httphttp://a.example', 'httpshttps://a.example', 'http://http://a.example', 'https://a.example,https://b.example', 'https://a.example\thttps://b.example\nhttps://c.example', 'ftp://a.example mailto:a@b.example',
  'https://a.example https://a.example https://a.example.', '1 http://1 2 http://2 3 http://3 4 http://4 5 http://5 6 http://6', 'http://1 http://1 http://2 http://3 http://4 http://5 http://6',
  'https://a.example\u00a0b', 'https://a.example\u2003b', 'https://a.example\ufeffb', 'https://a.example\u0085b', 'https://a.example\u200bb', 'https://a.example/\u{1f337}\u00e9 \u{1f337}', 'http\u017f://a.example', '\u212ahttps://a.example', 'https://a.example\u2028b', 'https\u0130://a.example',
];

const at = 'https://site.example/dir/page?x=1';
const say = (kind, key, value) => `<meta ${kind}="${key}" content="${value}">`;
const pages = [
  '', 'not html at all <<< >>> "\'', '<html><head><link rel="icon" href="/f.ico"></head><body>hi</body></html>', '<title>T</title>', '<title> \n T &amp; U </title>', '<title></title>', '<title> </title><title>U</title>', '<title>&nbsp;</title>', '<TITLE a="</title>">T</TiTlE >',
  '<title x=y/>T</title>', '<title/>T</title>', '<title x="y" /><title>U</title>', '<title>T', '<title>T</titles></title>', '<title>T</title', '<title>T</title/>', '<title><b>T</b></title>', '<titles>T</titles>', '<title>a</b</title>', '<svg><style/><title/><path d="M0 0"/></svg><title>T</title>',
  ...['og:title', 'og:description', 'description', 'og:site_name', 'og:image', 'twitter:image', 'og:url', 'twitter:title', 'OG:Title', ' og:title '].flatMap((key) => [say('property', key, 'a'), say('name', key, 'a')]),
  say('name', 'og:title', 'by name') + say('property', 'og:title', 'first') + say('property', 'og:title', 'second'), say('property', 'og:title', '') + say('property', 'og:title', ' ') + say('property', 'og:title', ' b '), say('property', 'og:title', ' ') + say('name', 'og:title', 'by name') + '<title>T</title>',
  say('property', 'og:title', '&amp;lt;b&amp;gt; &lt;&gt;&quot;&#39;&#x27;&nbsp;&#x2F;&eacute;&AMP;&#X27;&amp;amp;'), say('property', 'og:description', '\u00a0a\ufeff'), say('property', 'og:title', 'a\nb'), say('property', 'og:title', '\u0001\u007f\u2028\u{1f337}"'.replace('"', '')),
  '<meta property=og:title content=a>', "<meta property='og:title' content='a \"b\" > c'>", '<meta content=a property=og:title/>', '<meta content=a/ property=og:title>', '<meta content = "a" property\n=\t"og:title">', '<meta content="a"property="og:title">', '<meta property="og:title" content="a" content="b">', '<meta property="x" property="og:title" content="a">',
  '<meta property="og:title" content>', '<meta property="og:title" content=>', '<meta property="og:title" content=""><title>T</title>', '<meta property="og:title" ="b" content="a">', '<meta property="og:title" =content="a">', '<meta property="og:title" / content="a" / >', '<meta/property="og:title"/content="a"/>', '<metaproperty="og:title" content="a">', '<meta-x property="og:title" content="a">',
  '<meta property="og:title" name="og:description" content="both">', '<meta property="og:title" content="unended', '<meta property="og:title" content="a"', '<meta property="og:title" content=a', '<meta property="og:title" content="a" x', '<meta property="og:title" content="a" x=', '<meta property="og:title" content="a"><', '<meta property="og:title" content="a"></', '<meta property="og:title" content="a"><meta property="og:description" content="b',
  '<!-- <title>a</title> --><title>b</title>', '<!--><title>b</title>', '<!---><title>b</title>', '<!--->--><title>b</title>', '<!-- --!><title>a</title>--><title>b</title>', '<!-- a', '<!DOCTYPE html><title>b</title>', '<!><title>b</title>', '<!', '<!-', '<!--', '<!---', '<![CDATA[ <title>a</title> ]]><title>b</title>', '<?xml version="1.0"?><title>b</title>', '<?a', '</><title>b</title>', '</ a><title>b</title>', '</?><title>b</title>', '</!-- <title>a</title> --><title>b</title>', '<><title>b</title>', '< title>a</title><title>b</title>', '<1><title>b</title>', '<<title>b</title>', '<a<title>b</title>',
  "<script>'<title>a</title>'</script><title>b</title>", '<script>"</scripts>"</script ><title>b</title>', '<SCRIPT src=x></SCRIPT\n><title>b</title>', '<script/><title>b</title>', '<script>a', '<style>a</style><title>b</title>', '<textarea><title>a</title></textarea><title>b</title>', '<iframe><title>a</title></iframe><title>b</title>', '<noframes><title>a</title></noframes><title>b</title>', '<xmp><title>a</title></xmp><title>b</title>', '<noembed><title>a</title></noembed><title>b</title>', '<noscript><title>b</title></noscript>', '<plaintext><title>a</title>', '<title>a</title><plaintext><meta property="og:title" content="b">', '</plaintext><title>b</title>', '</script><title>b</title>', '<script><!-- </script> --><title>b</title>',
  ...['/i.png', 'i.png', '//cdn.example/i.png', 'https://cdn.example/i.png?a=1&amp;b=2', 'http://cdn.example/a b"', 'javascript:alert(1)', 'data:image/png;base64,AA', '', ' ', '#', '?', 'http://', 'https://a.example:99999/', '\\\\cdn.example\\i.png', 'ht\ntps://cdn.example/i.png', 'https://b\u00fccher.example/\u00e9.png', '../../..', 'ftp://a.example/i', 'https://user:pw@cdn.example/i.png', '&#x2F;i.png'].flatMap((to) => [
    say('property', 'og:image', to.replaceAll('"', '&quot;')), `<title>T</title><link rel="icon" href="${to.replaceAll('"', '&quot;')}">`,
  ]),
  ...['icon', 'ICON', 'shortcut icon', ' Shortcut \n Icon ', 'icon shortcut', 'apple-touch-icon', 'apple-touch-icon-precomposed', 'mask-icon', 'stylesheet', '', 'shortcut\u00a0icon', 'shortcut\u000bicon', '\u00a0icon'].map((rel) => `<title>T</title><link href="/f.png" rel="${rel}">`),
  '<title>T</title><link rel="icon"><link rel="icon" href=" "><link rel="icon" href="/a.png"><link rel="icon" href="/b.png">', '<title>T</title><link href="/a.png">',
];
const long = ['t'.repeat(199), 't'.repeat(200), 't'.repeat(201), `${'t'.repeat(198)}\u{1f337}`, `${'t'.repeat(198)}\u{1f337}u`, `${'t'.repeat(197)}\u{1f337}uv`, '\u{1f337}'.repeat(210), '&amp;'.repeat(300)];
for (const text of long) pages.push(say('property', 'og:title', text), say('property', 'og:description', text + text), say('property', 'og:site_name', text) + say('property', 'og:title', 'a'), say('property', 'og:image', `/${text.repeat(6)}`), `<title>${text}</title><link rel=icon href="/${text.repeat(6)}">`);

const parts = [
  '<', '>', '</', '/>', '<!--', '-->', '<!', '<?', '"', "'", '=', ' ', '\n', '/', 'a', '\u00e9', '&amp;', '&lt;', '<title>', '</title>', '<title', '<script>', '</script>', '<style/>', '<meta ', '<link ', 'property=', 'name=', 'content=', 'rel=', 'href=', 'og:title', '"og:title"', "'og:description'", '"og:image"', '"description"', 'icon', '"icon"', '"/a.png"', 'http://b.example/c', '"some text"', "'more \"text\"'", '<p>', '</p>',
  '<meta property="og:title" content="x">', "<meta name=description content='y z'>", '<link rel=icon href=/i.ico>', '<title>t</title>', '<meta property="og:image" content="/p.png"/>',
];
for (let n = 0; n < Number(many); n++) pages.push(Array.from({ length: 3 + random(14) }, () => one(parts)).join(''));
const words = ['http', 'https', 'HTTP', '://', ':', '/', 'a.example', 'b', '.', ',', ')', '(', ' ', '\n', '\u00a0', '<', '>', '"', "'", '\u{1f337}', '?x=1', 'http://c.example', 'https://d.example/e.'];
for (let n = 0; n < Number(many) / 3; n++) texts.push(Array.from({ length: 2 + random(12) }, () => one(words)).join(''));

const lines = (list) => `[\n${list.map((entry) => JSON.stringify(entry)).join(',\n')}\n]`;
writeFileSync(file, `{"at": ${JSON.stringify(at)}, "texts": ${lines(texts.map((text) => [text, extractUrls(text)]))},\n"pages": ${lines(pages.map((page) => [page, embedFromHtml(at, page, new URL(at))]))}}\n`);
process.exit(0);
