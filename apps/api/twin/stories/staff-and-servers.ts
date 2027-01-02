/** What those who run the instance see of it and of the servers on it, and do to them. */
import type { Json } from '../json';
import type { Story } from '../twin';
import type { Town, World } from '../world';
import { furnish } from './servers';

const HOUR = 3_600_000;
const SERVERS = '/admin/guilds';
const NOBODY = '123456789012345678';
/** The address of what is in a server, and of what was said in a channel. */
const inside = (server: string): string => `${SERVERS}/${server}/peek`;
const said = (channel: string, query = ''): string => `/admin/channels/${channel}/peek/messages${query && `?${query}`}`;

/** Each route here, with what is sent to it. */
const routes = ({ garden, channels }: Town): Array<[method: string, path: string, body?: Json]> => [
  ['GET', '/admin/stats'], ['GET', '/admin/activity'],
  ['GET', SERVERS], ['GET', inside(garden)], ['DELETE', `${SERVERS}/${garden}`], ['GET', said(channels.general)],
];

const gate: Story = {
  name: 'staff and servers: who gets in',
  async tell(twin) {
    const { nick, ban, lena, moda, stan } = twin.town;
    for (const [method, path, body] of routes(twin.town)) for (const who of [null, nick, ban, lena, moda]) await twin.call(who, method, path, body);
    for (const who of [moda, stan]) {
      for (const id of ['abc', '@me', '1e3', '0', '-1', '%D9%A1%D9%A2', '99999999999999999999', NOBODY]) {
        for (const [method, path] of [['GET', inside(id)], ['DELETE', `${SERVERS}/${id}`], ['GET', said(id)]] as const) await twin.call(who, method, path);
      }
      await twin.get(who, `${SERVERS}/${NOBODY}`);
      await twin.post(who, SERVERS, {});
    }
  },
};

/** A name that is there once in each town. */
const own = (town: number, name: string): string => `${name} ~${town}~`;

const list: Story = {
  name: 'staff and servers: what there is, and what is new',
  more(world, { olga, nick, nora }) {
    const at = world.at(-HOUR / 2);
    for (const name of ['100% "sure"', 'under_score', 'a\\b', '🌷 Ünï', 'UPPER', 'upper']) world.guild(own(world.number, name), olga, { created_at: at, discoverable: name === 'UPPER', icon_url: '/cdn/icons/x.webp' });
    world.guild(own(world.number, 'never'), nick, { deleted_at: world.at(-1000) });
    // The newest of all, and so on both lists.
    for (let n = 0; n < 6; n++) world.guild(own(world.number, `New ${n}`), nora, { created_at: world.at(-n) });
    for (let n = 0; n < 6; n++) world.person(`new${n}`, { created_at: world.at(-n), ...(n % 3 ? {} : { avatar_url: '/cdn/avatars/x.webp' }) });
    world.person('newer', { created_at: world.at(0), deleted_at: world.at(0) });
    world.person('expired', { banned_at: world.at(-HOUR), banned_until: world.at(-1000) });
    world.person('banished', { banned_at: world.at(-HOUR), deleted_at: world.at(-HOUR) });
    world.add('sessions', { id: world.id(), user_id: nick.id, refresh_token_hash: `over${world.number}`, expires_at: world.at(-1000) });
    world.turn('guilds');
    world.turn('users');
  },
  async tell({ get, delete: remove, world, town }) {
    const { stan, moda, mona } = town;
    const q = (text: string) => `q=${encodeURIComponent(text)}`;
    const mine = q(` ~${world.number}~`);
    for (const who of [stan, moda]) {
      await get(who, SERVERS);
      for (const query of ['limit=1', 'limit=500', 'limit=0', 'limit=501', 'limit=2.5', 'limit=', 'limit=x', 'q=', 'q=%20%20', mine, `${mine}&limit=3`, 'q=garden&q=pond', q('GARDEN'), q(own(world.number, 'upper'))]) await get(who, `${SERVERS}?${query}`);
      for (const text of ['%', '_', '\\', '100% "', 'r_s', 'a\\b', '🌷', 'üNÏ', 'never', 'x'.repeat(100), 'x'.repeat(101), '🌷'.repeat(50), '🌷'.repeat(51), 'a\u0000b', '\ufeff', '\u0085']) await get(who, `${SERVERS}?${q(text)}`);
    }
    await get(stan, `${SERVERS}?${mine}&limit=2`, { shaken: true });
    for (const what of ['/admin/activity', '/admin/stats']) await get(stan, what, { shaken: true });
    await remove(mona, `/guilds/${town.meadow}`);
    for (const what of ['/admin/activity', '/admin/stats']) await get(stan, what);
  },
};

/** Some that the town hasn't got. */
const others = new WeakMap<World, string[]>();

const looking: Story = {
  name: 'staff and servers: looking into one',
  more(world, { garden, channels, messages, olga, nick, nora, dan }) {
    // Some at the same place, and one of each kind that nobody else may see.
    for (const name of ['b', 'a', 'c']) world.channel(garden, 'guild_text', name, { position: 1, nsfw: name === 'a', topic: name === 'c' ? 'é "x"\n🌷' : null });
    const { planted } = messages;
    world.attachment(planted, 'rose.png', { thumbnail_url: '/cdn/t/rose.webp', width: 3, height: 2 });
    // The same moment: whoever signed up first goes first.
    const since = world.at(-HOUR);
    for (const [who, emoji] of [[dan, '🌻'], [nora, '🌷'], [nick, '🌻'], [olga, '🌹'], [olga, '🌷']] as const) world.add('reactions', { message_id: planted, user_id: who.id, emoji, created_at: since });
    for (const table of ['channels', 'reactions', 'attachments', 'messages']) world.turn(table);
    world.react(world.message(channels.empty, nick, 'not so empty'), '👍', nick);
    const unsigned = world.channel(garden, 'guild_text', 'unsigned');
    world.message(unsigned, null, 'by nobody any more');
    // Neither is there ever. If it were, it would be nobody's business.
    const astray = [world.channel(garden, 'dm', 'of two'), world.channel(garden, 'group_dm', 'of some'), world.channel(null, 'guild_text', 'of no server')];
    for (const channel of astray) world.message(channel, nick, 'between us');
    others.set(world, [unsigned, ...astray]);
  },
  async tell({ get, databaseRefuses, world, town }) {
    const { stan, moda, garden, meadow, lost, area, channels, thread, threads, dms, messages } = town;
    for (const who of [stan, moda]) {
      for (const server of [garden, meadow, lost]) await get(who, inside(server));
      for (const channel of [...Object.values(channels), area, thread, ...Object.values(threads), ...Object.values(dms), ...others.get(world)!]) await get(who, said(channel));
      for (const query of ['limit=1', 'limit=100', 'limit=0', 'limit=101', 'limit=x', 'before=', 'before=x', 'before=1', `before=${messages.liked}`, `before=${messages.liked}&limit=3`, 'after=1']) await get(who, said(channels.general, query));
    }
    // Page after page.
    let before: string | undefined;
    for (let page = 0; page < 5; page++) {
      const { json } = await get(moda, said(channels.busy, `limit=20${before ? `&before=${before}` : ''}`));
      before = (json as { messages: Array<{ id: string }> }).messages.at(-1)?.id ?? before;
    }
    await get(moda, inside(garden), { shaken: true });
    await get(stan, said(channels.general, `limit=2&before=${messages.planted}`), { shaken: true });
    // Nobody waits for the log.
    await databaseRefuses('INSERT ON security_events');
    await get(stan, inside(garden));
    await databaseRefuses(null);
  },
};

const deleting: Story = {
  name: 'staff and servers: one is deleted',
  more: (world, town) => furnish(world, town, town.garden, town.olga),
  async tell({ get, post, delete: remove, databaseRefuses, livekitSays, town }) {
    const { stan, moda, olga, mona, nick, garden, meadow, lost, channels, invites } = town;
    for (const who of [olga, moda]) await remove(who, `${SERVERS}/${garden}`);
    await remove(stan, `${SERVERS}/${lost}`);
    livekitSays('not_found');
    await remove(stan, `${SERVERS}/${garden}`, undefined, { shaken: true });
    await remove(stan, `${SERVERS}/${garden}`);
    await get(stan, inside(garden));
    await get(stan, said(channels.general));
    for (const who of [olga, nick]) for (const what of ['/guilds', `/channels/${channels.general}/messages`]) await get(who, what);
    await post(nick, `/invites/${invites[0]}`);
    // Nobody waits for the log.
    await databaseRefuses('INSERT ON security_events');
    await remove(stan, `${SERVERS}/${meadow}`, { reason: 'none' });
    await databaseRefuses(null);
    await get(mona, '/guilds');
    await get(stan, `${SERVERS}?q=meadow`);
  },
};

export default [gate, list, looking, deleting] satisfies Story[];
