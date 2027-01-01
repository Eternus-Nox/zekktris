/**
 * Asks two servers the same, and says where they differ: see README.md.
 */
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { unreached } from './coverage';
import type { Program } from './side';
import type { Story } from './twin';

const { values: options } = parseArgs({
  options: {
    a: { type: 'string', default: '.' },
    b: { type: 'string', default: '.' },
    'a-env': { type: 'string', multiple: true, default: [] },
    'b-env': { type: 'string', multiple: true, default: [] },
    only: { type: 'string', default: '' },
    cover: { type: 'string', multiple: true, default: [] },
    show: { type: 'string', default: '20' },
    first: { type: 'boolean', default: false },
    tally: { type: 'boolean', default: false },
    alone: { type: 'boolean', default: false },
    mixed: { type: 'string' },
    'as-bots': { type: 'boolean', default: false },
  },
});

const secret = randomBytes(32).toString('hex');
const env: Record<string, string> = {
  NODE_ENV: 'production',
  PUBLIC_URL: 'https://twin.test',
  // See post-office.ts.
  LIVEKIT_HTTP_URL: 'http://{livekit}',
  LOG_LEVEL: 'info',
  TRUST_PROXY: 'true',
  // Events leave through Redis, where they can be seen.
  GATEWAY: 'gateway',
  JWT_SECRET: secret,
  JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
  FIELD_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  COOKIE_DOMAIN: 'twin.test',
  COOKIE_SECURE: 'true',
  // Or Rust would ask Node as well, and give its answer where the two differ.
  RUST_PROOF: 'off',
};
// The server's own code, used here to read what it wrote, wants them as well.
const admin = new URL(process.env.DATABASE_URL ?? 'postgres://test:test@127.0.0.1:5432/postgres');
Object.assign(process.env, env, { DATABASE_URL: admin.href, GATEWAY: '' });
const { Comparison } = await import('./compare');
const { Side } = await import('./side');
const { Enough, Twin } = await import('./twin');
const { World, town } = await import('./world');

const stories: Story[] = [];
for (const file of (await readdir(join(import.meta.dirname, 'stories'))).sort()) {
  const { default: told } = (await import(`./stories/${file}`)) as { default: Story[] };
  stories.push(...told.filter(({ name }) => name.includes(options.only)));
}

const now = Date.now();
const folder = await mkdtemp(join(tmpdir(), 'zk-twin-'));
const comparison = new Comparison(now);
const program = (dir: string, more: string[]): Program => {
  const env = Object.fromEntries(more.map((pair) => pair.split(/=(.*)/s).slice(0, 2) as [string, string]));
  // Without Node behind it, all of it is Rust.
  return { dir: resolve(dir), env: env.NODE_ADDRESS === 'none' ? { RUST_AREAS: 'all', RUST_JOBS: 'all', ...env } : env };
};
const place = { admin, template: process.env.TWIN_TEMPLATE ?? 'zk_tpl' };
const a = await Side.create('A', program(options.a, options['a-env']), folder, place);
const b = await Side.create('B', program(options.b, [...(options.alone ? ['NODE_ADDRESS=none'] : []), ...options['b-env']]), folder, place);
// Some answers say where something lies, or answers.
comparison.bind(a.host, b.host);
comparison.bind(a.office.livekitAddress, b.office.livekitAddress);
let failed = 0;
try {
  const covered = join(folder, 'coverage');
  let settings: string | undefined;
  for (const [i, story] of stories.entries()) {
    if (options.mixed !== undefined && story.alone) {
      console.log(`not mixed ${story.name}: ${story.alone}`);
      continue;
    }
    const wanted = JSON.stringify(story.settings ?? {});
    if (settings !== wanted) {
      await Promise.all([a.stop(), b.stop()]);
      const its = { ...env, ...story.settings };
      await Promise.all([a.start(its, options.cover.length ? covered : undefined), b.start(its)]);
      settings = wanted;
    }
    const world = new World(now, i + 1, secret, options['as-bots']);
    const twin = new Twin({ a, b }, comparison, world, town(world), options);
    story.more?.(world, twin.town);
    await Promise.all([a.insert(world), b.insert(world)]);
    const began = Date.now();
    await story.tell(twin).catch((why: unknown) => {
      if (why instanceof Enough) return;
      // A bot may not do all that a story is about, and then it can't go on.
      if (!options['as-bots']) throw why;
      console.log(`no bot can go on after request ${twin.requests} of ${story.name}: ${String(why).split('\n')[0]}`);
    });
    const { found, requests } = twin;
    failed += found.length;
    console.log(`${found.length ? 'DIFFERENT' : 'the same '} ${story.name}: ${requests} requests, ${Date.now() - began} ms`);
    for (const one of found.slice(0, Number(options.show))) console.log(`  ${one}`);
    if (found.length > Number(options.show)) console.log(`  … and ${found.length - Number(options.show)} more`);
    if (options.tally) for (const [kind, times] of [...twin.tally].sort()) console.log(`  ${String(times).padStart(5)} × ${kind}`);
    if (options.first && failed) break;
  }
  for (const column of comparison.clocks()) {
    failed++;
    console.log(`DIFFERENT clocks, ${column}`);
  }
  if (options.cover.length) {
    await a.stop();
    for (const [file, lines] of await unreached(covered, resolve(options.a), options.cover)) {
      console.log(`${lines.length} lines of ${file} were passed over${lines.map((line) => `\n  ${line}`).join('')}`);
    }
  }
} finally {
  await Promise.all([a.close(), b.close()]);
  await rm(folder, { recursive: true, force: true });
}
process.exitCode = failed ? 1 : 0;
