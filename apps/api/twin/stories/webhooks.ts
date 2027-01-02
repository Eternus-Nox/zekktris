/**
 * What webhooks write. Nobody signs in for that: the secret is in the address.
 */
import type { Json } from '../json';
import type { Row } from '../side';
import type { Story } from '../twin';
import type { Person, World } from '../world';
import { everyone } from './small-changes-of-servers';

const HOUR = 3_600_000;
export const LIMITS = ['webhook-burst', 'webhook-sustained'];

export function hook(world: World, guild: string, channel: string, by: Person | null, name = 'Hook', more: Row = {}): void {
  const id = world.id();
  world.add('webhooks', { id, channel_id: channel, guild_id: guild, name, token: `token-${id}`, created_by: by?.id ?? null, created_at: world.at(-HOUR), ...more });
}

export const address = (world: World, is: Row): string => {
  const row = world.tables.get('webhooks')!.find((one) => Object.entries(is).every(([key, value]) => one[key] === value))!;
  return `/api/webhooks/${String(row.id)}/${String(row.token)}`;
};

const CARD: Record<string, Json> = {
  title: ' Deployed ',
  description: 'to *production*',
  url: 'https://ci.test/1',
  color: 0x00ff00,
  timestamp: '2026-12-26T10:00:00Z',
  author: { name: 'CI', icon_url: 'https://ci.test/i.png', url: 'https://ci.test' },
  footer: { text: 'v1.2', iconUrl: 'https://ci.test/f.png' },
  image: { url: 'https://ci.test/big.png', width: 5 },
  thumbnail: { url: 'HTTPS://ci.test/small.png' },
  fields: [{ name: 'Branch', value: 'main', inline: true }, { name: '', value: '' }, { name: 'a', value: 'b', inline: null }],
  provider: { name: 'x' },
};
const fields = (length: number) => Array.from({ length }, (_, n) => ({ name: `${n}`.padEnd(256, 'n'), value: '🌷'.repeat(500) }));
const long = 'x'.repeat(1999);

const SENT: Json[] = [
  { content: 'Built in 3 minutes' }, { content: '  padded \n' }, { content: ' ' }, { content: '' }, {}, { content: null }, [], 'text', null, { content: 7 }, { content: `${long}x` }, { content: `${long}xx` }, { content: '🌷'.repeat(1001) },
  { content: 'see https://93-184-216-34.test/' }, { content: 'x', embeds: [], more: 'of it' },
  { content: 'x', username: 'Builder' }, { content: 'x', username: null }, { content: 'x', username: ' \u200b ' }, { content: 'x', username: 'a\u202eb\nc' }, { content: 'x', username: 'n'.repeat(81) }, { content: 'x', username: '' },
  { content: 'x', avatar_url: 'https://ci.test/a.png' }, { content: 'x', avatarUrl: 'https://ci.test/b.png' }, { content: 'x', avatar_url: null, avatarUrl: 'https://ci.test/b.png' }, { content: 'x', avatar_url: 'https://ci.test/a.png', avatarUrl: 7 },
  { content: 'x', avatar_url: '' }, { content: 'x', avatar_url: 'javascript:alert(1)' }, { content: 'x', avatar_url: '/cdn/1/a.png' },
  // The same with this server's name in front of it, and what only looks like it.
  ...['https://twin.test/cdn/1/a.png?w=1#x', ' https://TWIN.test:443//cdn/1/a.png ', 'https://twin.test/cdn/../x', 'https://twin.test/x/cdn/1/a.png', 'http://twin.test/cdn/1/a.png', 'https://twin.test.evil.test/cdn/1/a.png'].map((avatar_url) => ({ content: 'x', avatar_url })),
  { content: 'x', avatar_url: `https://ci.test/${'a'.repeat(1010)}` },
  // Cards.
  { embeds: [CARD] }, { content: 'with one', embeds: [CARD, {}, { title: ' ' }, { description: 'Second' }] }, { embeds: [{}] }, { embeds: [{ color: 5, url: 'https://ci.test' }], text: 'instead' }, { embeds: null, text: 'none' }, { content: ' ', embeds: [{ title: 'only' }] },
  ...['title', 'description', 'author', 'footer', 'image', 'thumbnail', 'fields'].map((only) => ({ embeds: [{ [only]: CARD[only]!, color: 0 }] })),
  ...['javascript:alert(1)', 'data:text/html,x', ' https://padded.test/a ', '//ci.test/x', 'http://', 'ftp://ci.test', '', null, 'https:/x'].map((url) => ({
    embeds: [{ title: 'links', url, image: { url }, thumbnail: { url }, author: { name: 'a', icon_url: url, iconUrl: 'https://ci.test/i.png' }, footer: { text: 'f', icon_url: url } }],
  })),
  { embeds: [{ author: { name: ' ', icon_url: 'https://ci.test/i.png' }, footer: { icon_url: 'https://ci.test/f.png' }, title: 'nobody' }] }, { embeds: [{ author: null, footer: null, image: null, thumbnail: null, fields: null, title: 'nothing' }] },
  { embeds: [{ title: 'when', timestamp: 'yesterday' }, { title: 'colour', color: -1 }] }, { embeds: [{ title: 'x', color: 1.5 }] }, { embeds: [{ title: 'x', color: 2 ** 60 }] },
  { embeds: [{ fields: fields(25) }, { title: 'dropped', fields: fields(25) }, { title: 'and what comes after it' }] }, { embeds: [{ fields: fields(26) }] }, { embeds: Array.from({ length: 10 }, (_, n) => ({ title: `${n}` })) }, { embeds: Array.from({ length: 11 }, (_, n) => ({ title: `${n}` })) },
  // From those who know nothing of ours.
  { msg: '[Site] ✅ Up', monitor: { name: 'Site', id: 5 }, heartbeat: { status: 1, msg: 'ok', time: 'now' } }, { msg: ' ', text: 'Slack' }, { text: 'Slack' }, { title: 'Title', text: 'Slack' }, { title: ' ', msg: 'm' }, { title: 'alone' }, { msg: 'm', text: 't' }, { content: ' ', msg: ' first ' },
  { msg: `${long}🌷` }, { title: 't'.repeat(300), msg: 'm'.repeat(4000) }, { msg: 'm'.repeat(4001) }, { title: 't'.repeat(301), msg: 'm' },
  { monitor: { name: 'Site' }, heartbeat: { status: 1 } }, { monitor: { name: 'Site' }, heartbeat: { status: 0, msg: 'timed out' } }, { monitor: { name: null }, heartbeat: { status: 2, msg: '' } }, { monitor: {} }, { heartbeat: {} }, { monitor: { name: '' }, heartbeat: null }, { monitor: null, heartbeat: null },
  { monitor: { name: `${long}🌷` } }, { heartbeat: { status: '1' } }, { monitor: { name: 5 } }, { monitor: 'x' },
];

const payloads: Story = {
  name: 'webhooks: what is sent to them',
  more: (world, { garden, channels, adam }) => hook(world, garden, channels.general, adam, 'Sender', { avatar_url: 'https://ci.test/own.png' }),
  async tell({ post, get, again, world, town: { nick, channels } }) {
    const to = address(world, { name: 'Sender' });
    for (const sent of SENT) {
      again(...LIMITS);
      await post(null, to, sent);
    }
    again(...LIMITS);
    await post(null, to, { content: 'x', username: 'u', avatar_url: 'https://ci.test/a.png', embeds: [CARD], monitor: { name: 'Site' }, heartbeat: { status: 1, msg: 'ok' } }, { shaken: true, fresh: LIMITS });
    await get(nick, `/channels/${channels.general}/messages?limit=100`);
  },
};

const whose: Story = {
  name: 'webhooks: whose they are, and where',
  more(world, town) {
    const { garden, area, channels, thread, threads, adam, nick, ban, dan, hush, mute, bob, kid, family } = town;
    const by = (who: Person | null, name: string, channel = channels.general) => hook(world, garden, channel, who, name);
    for (const who of everyone(town)) by(who, `of ${who.name}`);
    for (const [name, owner] of Object.entries({ ban, dan, hush, mute, nick, bob, kid, unsaid: family.unsaid })) by(world.person(`bot of ${name}`, { is_bot: true, bot_owner_id: owner.id }), `of a bot of ${name}`);
    // Thrown out of this server alone.
    const out = world.person('out');
    for (const who of [out, world.person('bot of out', { is_bot: true, bot_owner_id: out.id })]) by(who, `of ${who.name}`);
    world.add('bans', { guild_id: garden, user_id: out.id, created_at: world.at(-HOUR) });
    // A guardian keeps them out, but for one who is in all the same, and one who is 18.
    for (const who of [kid, family.unsaid, family.grown, nick]) world.add('child_blocked_guilds', { child_id: who.id, guild_id: garden });
    by(null, 'of nobody');
    for (const [name, channel] of Object.entries({ area, thread, ...threads, ...channels })) by(adam, `in ${name}`, channel);
  },
  async tell({ post, again, world }) {
    for (const { id } of world.tables.get('webhooks')!) for (const _ of [1, 2]) await post(null, address(world, { id }), { content: 'hello' });
    const [, id, token] = /webhooks\/(\d+)\/(.*)/.exec(address(world, { name: 'of olga' }))!;
    for (const to of [`${id}/${token}x`, `${id}/${token!.slice(1)}`, `${id}/short`, `${id}/${'x'.repeat(64)}`, `${id}/${'x'.repeat(65)}`, `7/${token}`, `x/${token}`, `${id}/${token}/x`, `${id}`, `${id}/`, `${'9'.repeat(20)}/${token}`]) await post(null, `/api/webhooks/${to}`, { content: 'hello' });
    // As some libraries put it together. That leads nowhere, and the key is a right one.
    for (const version of ['v1', 'v10']) await post(null, `/api/${version}/webhooks/${id}/${token}`, { content: 'hello' });
    // First what is wrong with it, and then whether it exists.
    await post(null, `/api/webhooks/${id}/unknown-token`, {});
    await post(null, `/api/webhooks/${id}/unknown-token`, { content: 'x', username: ' ' });
    again(...LIMITS);
  },
};

const mentioning: Story = {
  name: 'webhooks: whom they mention',
  more: (world, { garden, channels: { general, club }, adam }) => [general, club].forEach((channel) => hook(world, garden, channel, adam, 'Caller')),
  async tell({ post, get, again, world, town: { olga, adam, nick, nora, ban, dan, stan, garden, roles, channels } }) {
    const texts = [
      `<@${nick.id}>`, `<@!${nick.id}> and <@${nick.id}>`, `<@${adam.id}> <@${olga.id}>`, `<@${ban.id}> <@${dan.id}> <@${stan.id}> <@7>`, `<@&${roles.club}> <@&${garden}> <@&7>`, `<@${nora.id}> <@${nick.id}>`, '@everyone', 'x @here', 'x@here',
    ];
    for (const text of texts) {
      const [open, club] = [channels.general, channels.club].map((channel_id) => address(world, { name: 'Caller', channel_id }));
      for (const to of [open!, club!]) await post(null, to, { content: text });
      await post(null, open!, { embeds: [{ title: text }] });
      again(...LIMITS);
    }
    for (const who of [nick, adam, nora]) for (const channel of [channels.general, channels.club]) await get(who, `/channels/${channel}/messages?limit=30`);
    await get(nick, '/users/@me/mentions');
  },
};

const tooMany: Story = {
  name: 'webhooks: too many at once',
  more: (world, { garden, channels, adam }) => ['one', 'other'].forEach((name) => hook(world, garden, channels.general, adam, name)),
  async tell({ post, again, world }) {
    const [one, other] = ['one', 'other'].map((name) => address(world, { name }));
    for (let n = 1; n <= 12; n++) await post(null, one!, { content: `message ${n}` });
    await post(null, other!, { content: 'not this one' });
    // Those with a wrong secret count, too.
    again(...LIMITS);
    for (let n = 1; n <= 10; n++) await post(null, one!.replace('token', 'taken'), { content: 'x' });
    await post(null, one!, { content: 'x' });
    again(...LIMITS);
    for (let n = 1; n <= 61; n++) {
      if (n % 10 === 1) again('webhook-burst');
      await post(null, one!, { content: `message ${n}` });
    }
  },
};

export default [payloads, whose, mentioning, tooMany] satisfies Story[];
