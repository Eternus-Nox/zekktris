/** What the admins set for everyone who has a tier, and how they see whether all goes well. */
import type { Json } from '../json';
import type { Page } from '../post-office';
import type { Story } from '../twin';
import type { Person, World } from '../world';
import { slowly } from './staff-and-words';

const PERKS = '/admin/monetization';
/** The same, as the apps of everybody get it. */
const SHOWN = '/instance/monetization';
const LOG = '/admin/security/events?kind=staff';

/** Somebody else who may set them. */
const others = new WeakMap<World, Person>();

const ALL = {
  stream: { p1080: 'legend', k2: 'none', k4: 'guardian', fps60: 'legend' },
  camera: { p1080: 'guardian', k2: 'legend', k4: 'none' },
  appearance: 'legend',
  uploadCapsMb: { free: 1, scout: 10_000, guardian: 25, legend: 100 },
};

const perks: Story = {
  name: 'staff and perks: what each tier is good for',
  more: (world) => void others.set(world, world.person('sue', { is_admin: true })),
  async tell(twin) {
    const { get, put, change, atOnce, databaseRefuses, world, town } = twin;
    const { stan, moda, nick, ban, lena } = town;
    const sue = others.get(world)!;
    const set = (config: unknown, who = stan) => put(who, PERKS, { config: config as Json });
    for (const who of [null, nick, ban, lena, moda]) for (const ask of [() => put(who, PERKS, { config: {} }), () => get(who, SHOWN), () => get(who, PERKS)]) await ask();
    for (const config of [{}, { stream: {} }, { stream: {}, camera: {}, uploadCapsMb: {} }, { appearance: 'scout' }]) await set(config);
    for (const [part, values] of Object.entries(ALL)) {
      if (typeof values === 'string') continue;
      for (const [name, value] of Object.entries(values)) await set({ [part]: { [name]: value } }, sue);
    }
    await get(nick, SHOWN);
    await set({ uploadCapsMb: { free: null, legend: 7 }, camera: { k4: 'scout' } });
    await get(nick, SHOWN);

    for (const config of [
      null, [], 'x', { stream: null }, { stream: [] }, { camera: 'none' }, { appearance: 'gold' }, { appearance: null }, { uploadCapsMb: null }, { stream: { p1080: 'gold' } }, { stream: { p1080: null } }, { camera: { k2: 1 } },
      // What it doesn't know.
      { sound: {} }, { stream: { p720: 'none' } }, { camera: { fps60: 'none' } }, { uploadCapsMb: { nobody: 5 } }, { stream: {}, a: 1, b: 2, c: 3 }, { 'a"b': 1, 10: 1, 9: 1, stream: { z: 1, k2: 'gold', y: 2 }, uploadCapsMb: { a: 1, free: 0 } },
      ...[0, -1, 0.5, 10_001, 1e20, '5', true].map((free) => ({ uploadCapsMb: { free, scout: 5 } })),
    ]) await set(config);
    for (const body of [{}, { config: {}, other: 1 }, { config: { stream: { k2: 'scout' } }, stream: { k4: 'none' } }]) await put(stan, PERKS, body as Json);
    await put(stan, PERKS, { config: ALL }, { shaken: true });
    await get(nick, SHOWN, { shaken: true });
    await atOnce(3, sue, 'PUT', PERKS, { config: ALL });

    // Not from here. What nobody can read counts as what it is at first.
    for (const value of ["'gold'", "''", "' 7 '", "'7.5'", "'0x10'", "'-1'", "'0'", "'1e3'", 'NULL']) {
      await change(`UPDATE instance_settings SET value = ${value} WHERE key LIKE 'monetize.%' OR key LIKE 'upload.cap_mb.%'`);
      await get(nick, SHOWN);
    }
    // Nobody waits for the log.
    await databaseRefuses('INSERT ON security_events');
    await set({ stream: { k2: 'scout' }, uploadCapsMb: { scout: 50 } });
    await databaseRefuses('INSERT OR UPDATE ON instance_settings', '53100');
    await set({ stream: { k2: 'none' } });
    await databaseRefuses(null);
    await get(nick, SHOWN);

    // Whoever is no admin any more once all of it is there. The last is nothing
    // that could be set: which of the two they are told.
    for (const [free, rights] of [[2, 'is_admin = true'], [3, 'is_admin = false, is_moderator = true'], [0, 'is_admin = false']] as const) {
      await slowly(twin, sue, 'PUT', PERKS, { config: { uploadCapsMb: { free } } }, `UPDATE users SET ${rights} WHERE id = ${sue.id}`);
      await change(`UPDATE users SET is_admin = true WHERE id = ${sue.id}`);
    }
    await get(stan, LOG);
    // As it was.
    await change("DELETE FROM instance_settings WHERE key LIKE 'monetize.%' OR key LIKE 'upload.cap_mb.%'");
    await get(nick, SHOWN);
  },
};

const METRICS = '/admin/metrics';
/** What each program that holds connections says of them. */
const GATEWAYS = 'zekktris:gateway:stats';

const numbers: Story = {
  name: 'staff and numbers: how it goes',
  more(world, { channels, nick }) {
    // One to come, one that is due, one that is tried again, and one that is given up.
    for (const [attempts, ms] of [[0, 3_600_000], [0, -1000], [2, -1000], [3, -1000]] as const) {
      world.add('scheduled_messages', { id: world.id(), channel_id: channels.general, author_id: nick.id, content: 'later', scheduled_for: world.at(ms), attempts });
    }
  },
  async tell({ get, change, inRedis, redisRefuses, town }) {
    const { stan, moda, nick, ban, lena } = town;
    for (const who of [null, nick, ban, lena, moda]) await get(who, METRICS);
    await get(stan, METRICS, { shaken: true });
    const says = (program: string, what: unknown) => inRedis('HSET', GATEWAYS, program, typeof what === 'string' ? what : JSON.stringify(what));
    const t = Date.now();
    for (const [n, what] of [
      { c: 3, u: 2, t }, { c: 4, u: 1, t: t - 40_000, more: 1 }, { c: 0, u: 0, t },
      // Too old, or nothing one can count.
      { c: 100, u: 100, t: t - 46_000 }, { c: '100', u: 100, t }, { c: 100.5, u: 100, t }, { c: 100, t }, { c: 100, u: 100 }, { c: 100, u: 100, t: 'now' }, '{', '', 'null', '5', '[]',
    ].entries()) {
      says(`program-${n}`, what);
      await get(stan, METRICS);
    }
    for (const names of [/PING/, /gateway:stats/]) {
      redisRefuses(names);
      await get(stan, METRICS);
    }
    redisRefuses(null);
    inRedis('DEL', GATEWAYS);
    // One of the counts fails.
    await change('ALTER TABLE scheduled_messages RENAME TO elsewhere');
    await get(stan, METRICS);
    await change('ALTER TABLE elsewhere RENAME TO scheduled_messages');
    await get(stan, METRICS);
  },
};

const SITE = 'staff.93-184-216-34.test';

const links: Story = {
  name: 'staff and links: why there is no preview of one',
  async tell({ get, page, town }) {
    const { stan, moda, nick, ban, lena } = town;
    const at = (path: string, body: string, more: Partial<Page> = {}) => page(`https://${SITE}${path}`, { headers: { 'content-type': 'text/html; charset=utf-8' }, body, ...more });
    const ask = (url: string, who: Person | null = stan, shaken = false) => get(who, `/admin/embed-test?url=${encodeURIComponent(url)}`, { shaken });
    at('/card', '<title>Not this</title><meta property="og:title" content="A card"><meta property="og:image" content="/i.png"><link rel="icon" href="i.svg">');
    for (const who of [null, nick, ban, lena, moda]) await ask(`https://${SITE}/card`, who);
    await ask(`https://${SITE}/card`, stan, true);
    // Not as it was a moment ago, and not as the others get it.
    at('/card', '<title>Another card</title>');
    await ask(`https://${SITE}/card`);
    await get(stan, `/unfurl?url=${encodeURIComponent(`https://${SITE}/card`)}`);
    at('/card', '<title>One more</title>');
    await ask(`https://${SITE}/card`);
    await get(stan, `/unfurl?url=${encodeURIComponent(`https://${SITE}/card`)}`);

    at('/empty', '<p>nothing about itself</p>');
    at('/picture', 'x', { headers: { 'content-type': 'image/png' } });
    at('/missing', '<title>Missing</title>', { status: 404 });
    for (const path of ['/empty', '/picture', '/missing', '/nowhere']) await ask(`https://${SITE}${path}`);
    for (const url of [
      'https://inside.10-0-0-1.test/', 'http://127.0.0.1/', 'https://unknown.test/', `https://${SITE}:22/`, ` https://${SITE}/card\n`, `HTTPS://${SITE.toUpperCase()}/card`, `https://${SITE}/card.,;!?)`, `https://${SITE}/a"b`, `see:https://${SITE}/card`, `https://${SITE}/card https://${SITE}/empty`, `https://${SITE}/empty https://${SITE}/card`,
      // No links that anybody would look at.
      'ftp://site.test/', 'mailto:sam@example.test', 'javascript:alert(1)', 'data:,x', 'x:', 'card', '', ' ', 'https://', '//site.test/',
    ]) await ask(url);
    for (const query of ['', '?url', '?url=', '?url=https://a.test/&url=https://b.test/', `?url=https://${SITE}/card&more=1`, '?URL=x']) await get(stan, `/admin/embed-test${query}`);
  },
};

export default [perks, numbers, links] satisfies Story[];
