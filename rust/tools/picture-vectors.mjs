// What Node makes of the addresses of pictures (apps/api/src/lib/mediaProxyUrl.ts),
// for the test of crates/zk-app/src/pictures.rs. From apps/api, with
// JWT_SECRET, PUBLIC_URL and whatever else src/env.ts wants:
//   node --import @zekktris/tsconfig/run ../../rust/tools/picture-vectors.mjs ../../rust/crates/zk-app/tests/vectors/pictures.json
import { writeFileSync } from 'node:fs';

const { proxiedImageUrl, storedImageUrl } = await import(new URL('../../apps/api/src/lib/mediaProxyUrl.ts', import.meta.url).href);
const own = new URL(process.env.PUBLIC_URL).host;

const raw = [
  '', ' ', '/', '/cdn/1/a/b.png', '/../x', '//evil.example/x.png', '/\t/evil.example/x.png', '/\r\n\\evil.example/x.png', '/\tx.png', '/ /x.png', '/\\evil.example/x.png', '\\\\evil.example\\x', 'x.png', './x.png', '?a', '#a',
  'http://a.example', 'http://a.example/', 'HTTP://A.example/X.png', 'https://a.example/i.png?w=1&h=2#top', 'http://a.example/ü/%C3%BC/😀.png?ä=ö', 'http://a.example/a b"<>`{}|\\^.png?a b"<>`{}|\\^\'',
  ' https://a.example/i.png ', 'https://a.exa\nmple/i.png', 'https://a.example/i\t.png', '\u0000https://a.example/i.png', 'https://a.example/\u0000', 'https:a.example/i.png', 'https:/a.example/i.png',
  'https:///a.example/i.png', 'https:\\\\a.example\\i.png', 'https://', 'https:// a.example/', 'https://a.example:99999/', 'https://a.example:/', 'https://a.example:0/', 'https://a.example:443/', 'https://a.example:8443/x',
  'http://user:pass@a.example/x', 'http://user@/x', 'http://@a.example/x', 'http://a.example@b.example/x', 'http://127.0.0.1/x', 'http://0x7f.1/x', 'http://2130706433/x', 'http://256.1.1.1/x', 'http://1.2.3.4.5/x', 'http://[::1]/x', 'http://[::1/x',
  'http://[::g]/x', 'http://bücher.example/x', 'http://xn--bcher-kva.example/x', 'http://xn--a/x', 'http://ａ.example/x', 'http://a..example/x', 'http://a.example./x', 'http://.a.example/x', 'http://a_b.example/x', 'http://-a.example/x', 'http://a%2eexample/x',
  'http://a%zz.example/x', 'http://a%00b/x', 'http://a b.example/x', 'http://a<b/x', 'http://a|b/x', 'http://ß.example/x', 'http://faß.example/x', 'http://\u200d.example/x', 'http://☃.example/x', 'http://a\u00ad.example/x', `http://${'a'.repeat(64)}.example/x`, `http://${'a.'.repeat(130)}example/x`,
  'ftp://a.example/x', 'javascript:alert(1)', 'data:image/png;base64,AA==', 'blob:https://a.example/1', 'file:///etc/passwd', 'ws://a.example/x', 'http', 'http:', 'http:/', 'http:?a', 'mailto:a@b.example', 'about:blank', 'https://a.example/' + 'x'.repeat(2030), 'https://a.example/' + 'x'.repeat(2031), 'https://a.example/' + '😀'.repeat(1015), 'https://a.example/' + '😀'.repeat(1016),
  "https://a.example/-_.!~*'()", 'https://a.example/a+b%20c%2B',
  ...['', '/', '/cdn/', '/CDN/1/k/n.png', '//cdn/1/k/n.png', '/%63dn/1/k/n.png', '/a/../cdn/1/k/n.png', '/cdn/../api/v1', '/cdn/%2e%2e/api/v1', '/cdn\\1\\n.png', '/cdn/1/k/ü n.png', '/cdn/1/k/n.png', '/cdn/1/k/n.png?', '/cdn/1/k/n.png?a=1', '/cdn/1/k/n.png?a=1#b', '/cdn/1/k/n.png#b', '/a/../b/./c', '/a/%2e%2e/b', '//x', '//evil.example/x.png?a', '///evil.example/x.png', '/\\evil.example/x.png', '/.//evil.example/x.png', '/%2e%2e//evil.example/x.png', '/\t/evil.example/x.png', '/ü ?ü \'"', '?a', '#a', '/a\\b', '/%zz', '/"<>`{}|^', "?'\"<>`{}|^"].map((path) => `https://${own}${path}`),
  `https://${own.toUpperCase()}/x`, `https://${own}:443/x`, `https://${own}:444/x`, `http://${own}/x`, `https://user:pass@${own}/x`, `https://${own}./x`, `https://${own}.evil.example/x`, `https://evil.example/https://${own}/x`, `https:${own}/x`, `https:\\\\${own}\\x`, ` https://${own}/x`,
];
writeFileSync(process.argv[2], JSON.stringify({ secret: process.env.JWT_SECRET, public_url: process.env.PUBLIC_URL, addresses: raw.map((r) => [r, proxiedImageUrl(r), storedImageUrl(r)]) }, null, 1) + '\n');
process.exit(0);
