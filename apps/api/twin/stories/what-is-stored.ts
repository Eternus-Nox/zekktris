/** What is stored: who gets a file, which of them go with a webhook, and with
 *  all that was said in a channel. */
import { gif, png, scene } from '../../test/helpers/pictures';
import { form } from '../form';
import type { Json } from '../json';
import type { Story } from '../twin';
import { KEY, type Town, type World } from '../world';
import { clerk, everyone, made } from './small-changes-of-servers';

const row = (world: World, table: string, id: string) => world.tables.get(table)!.find((one) => one.id === id)!;
const picture = (is: Buffer) => form({ name: 'file', file: 'a.png', type: 'image/png', is });
const at = (id: string, name: string, key: string | null = KEY) => `/cdn/${id}/${key === null ? '' : `${key}/`}${encodeURIComponent(name)}`;

/** One that is there, in every way a file can be. */
const NAMES: Array<[name: string, type: string]> = [
  ['a.png', 'image/png'], ['a b.jpg', 'image/jpeg'], ['ü 🌷.webp', 'image/webp'], ['page.html', 'text/html'], ['page.txt', 'text/html'], ['drawn.svg', 'image/svg+xml'], ['notes.txt', 'text/plain'], ['notes', 'Text/Plain; charset=latin1'], ["it's (1) *new*!.pdf", 'application/pdf'],
  ['say "hi".png', 'image/png'], ['back\\slash.png', 'image/png'], ['a%2Fb.png', 'image/png'], ['a&b=c+d?#e.png', 'image/png'], ['.hidden', 'application/octet-stream'], ['a.mp4', 'video/mp4'], ['a.webm', 'audio/webm'], ['a.bin', ''], ['é'.repeat(100), 'image/gif'],
];

const files: Story = {
  name: 'files: everyone looks at one',
  more(world, { messages, garden, nick, dms, channels, hook }) {
    for (const [n, [filename, content_type]] of NAMES.entries()) {
      const id = world.id();
      const key = n % 3 ? KEY : null;
      world.stored(`${id}/${key ? `${key}/` : ''}${filename}`);
      world.attachment(n % 2 ? messages.pictures : world.message(dms.open, nick, 'look'), filename, { id, content_type, url: at(id, filename, key) });
    }
    for (const [table, column, more] of [
      ['users', 'avatar_url', null], ['users', 'banner_url', null], ['guilds', 'icon_url', null], ['guilds', 'banner_url', null], ['guild_emojis', 'url', { guild_id: garden }], ['stickers', 'url', { guild_id: garden }],
      ['scheduled_events', 'image_url', null], ['webhooks', 'avatar_url', null], ['guild_members', 'avatar_url', null], ['channels', 'dm_icon_url', null], ['messages', 'author_override_avatar', null],
    ] as const) {
      const rows = world.tables.get(table)!;
      for (const [n, name] of ['kept.png', 'kept.JPG', 'a b.gif', 'kept.webp', 'kept.jpeg', 'kept.bin'].entries()) {
        if (!more && !rows[n]) break;
        const id = world.id();
        const key = n % 2 ? KEY : null;
        world.stored(`${id}/${key ? `${key}/` : ''}${name}`);
        if (more) world.add(table, { id: world.id(), ...more, name: `kept${n}`, url: at(id, name, key), created_at: world.at(0) });
        else rows[n]![column] = at(id, name, key);
      }
    }
    world.message(channels.general, null, 'taken back', { webhook_id: hook, author_override_avatar: world.picture(), deleted_at: world.at(-1000) });
    // Anyone may name any address as theirs, also one that leads elsewhere.
    const [[id, key, name]] = world.files.map(({ path }) => path.split('/')).filter((parts) => parts[1] === KEY) as [[string, string, string]];
    for (const way of [`${id}/${key}/../${key}/${name}`, `${world.id()}/${KEY}/../../${id}/${key}/${name}`]) {
      const [folder, ...rest] = way.split('/');
      world.add('stickers', { id: world.id(), guild_id: garden, name: way.slice(0, 30), url: at(folder!, rest.slice(1).join('/'), rest[0]), created_at: world.at(0) });
    }
    // There is a row, and no file any more.
    world.attachment(messages.hello, 'lost.png', { url: at('123456789012345678', 'lost.png') });
    // In the place of a file there is something else.
    const folder = world.id();
    world.stored(`${folder}/${KEY}/folder.png/inside`);
    world.attachment(messages.hello, 'folder.png', { id: folder, url: at(folder, 'folder.png') });
  },
  async tell(twin) {
    const { get, town, world } = twin;
    const { nick } = town;
    const urls = ['attachments', 'users', 'guilds', 'guild_emojis', 'stickers', 'scheduled_events', 'webhooks', 'guild_members', 'channels', 'messages'].flatMap((table) =>
      (world.tables.get(table) ?? []).flatMap((one) => ['url', 'avatar_url', 'banner_url', 'icon_url', 'image_url', 'dm_icon_url', 'author_override_avatar'].map((column) => one[column])),
    );
    for (const url of new Set(urls)) if (typeof url === 'string' && url.startsWith('/cdn/')) await get(null, url.replace(/[^!-~]/gu, encodeURIComponent));
    const own = world.files.map(({ path }) => path.split('/')).filter(([, key]) => key === KEY) as Array<[string, string, string]>;
    for (const [id, key, name] of [own[0]!, own[1]!, own.at(-2)!]) {
      const file = encodeURIComponent(name);
      for (const path of [
        `${id}/${file}`, `${id}/${key}%2F${file}`, `${id}/${key}/${file.replace('.', '%2E')}`, `${id}/${key.replace('A', 'B')}/${file}`, `${id}/short/${file}`, `${id}/${key}x/${file}`, `${id}/${key}`, `${id}/${key}/`, `${id}`, `${id}/`, `${id}/${key}/${file}/more`, `${id}/${key}/../${file}`, `${id}/%2E%2E/${file}`, `${id}/${key}/%2E%2E%2F${file}`,
        `${id}/${key}%2F..%2F${file}`, `${id}/${key}/other.png`, `${id}/${key}/%00`, `${id}/${key}/%FF`, `${id}/${key}/%`, `${id}/${key}/${'x'.repeat(512)}`, `${id}/${key}/${'x'.repeat(513)}`, `${id}/${key}/${file}?download=1`, `7/${key}/${file}`, `0/${file}`, `x/${file}`, `99999999999999999999/${file}`, `${id}1/${key}/${file}`, `${id}%2F${key}/${file}`,
      ]) await get(null, `/cdn/${path}`);
    }
    const [id, key, name] = own[0]!;
    const url = `/cdn/${id}/${key}/${encodeURIComponent(name)}`;
    for (const method of ['HEAD', 'OPTIONS', 'POST', 'DELETE']) await twin.call(null, method, url);
    for (const headers of [{ range: 'bytes=0-3' }, { 'if-none-match': '*' }, { 'if-modified-since': 'Fri, 25 Dec 2099 00:00:00 GMT' }, { origin: 'https://example.test' }, { authorization: 'Bearer x' }] as Array<Record<string, string>>) await get(null, url, { headers });
    await get(nick, url, { shaken: true });
  },
};

const hooks: Story = {
  name: 'files: everyone changes webhooks',
  alone: 'each program looks at the list of words a few times a minute, unless it has changed it itself',
  more(world, town) {
    const { channels, garden, olga, meadow } = town;
    const hook = (channel_id: string, name: string, more = {}) => world.add('webhooks', { id: world.id(), channel_id, guild_id: garden, name, token: `h${world.id()}`, created_by: olga.id, created_at: world.at(0), avatar_url: world.picture(), ...more });
    // Some have written, and what they said is still there, or isn't.
    for (const [n, who] of everyone(town).entries()) {
      const { id, name, avatar_url } = hook(channels.general, `for ${who.name}`);
      if (n % 3) world.message(channels.general, null, 'news', { webhook_id: id, author_override_name: name, author_override_avatar: avatar_url, ...(n % 3 === 1 ? { deleted_at: world.at(-1000) } : {}) });
    }
    for (const channel of [channels.club, channels.voice, channels.gone, channels.fresh, channels.lobby]) hook(channel, 'elsewhere');
    hook(world.channel(meadow, 'guild_text', 'far'), 'far away', { guild_id: meadow });
    // Two have the same picture, and somebody has the picture of a third.
    const all = world.tables.get('webhooks')!;
    all.at(-1)!.avatar_url = all.at(-2)!.avatar_url;
    row(world, 'users', olga.id).avatar_url = all.at(-3)!.avatar_url;
  },
  async tell({ get, patch, post, delete: remove, again, town, world }) {
    const { channels, garden, olga, mona, nick, stan } = town;
    const all = world.tables.get('webhooks')!.map((one) => one.id as string);
    const [first] = all as [string];
    const keeper = clerk(town, 'manage_webhooks');
    for (const [n, who] of everyone(town).entries()) {
      const own = made(world, 'webhooks', 'name', `for ${who.name}`)[0]!;
      await patch(who, `/webhooks/${first}`, n % 2 ? { name: `by ${who.name}` } : { avatarUrl: `https://example.test/${n}.png` });
      await post(who, `/webhooks/${first}/avatar`, undefined, picture(png(30, 20 + n, scene)));
      if (n % 2) await patch(who, `/webhooks/${own}`, { avatarUrl: null });
      await remove(who, `/webhooks/${own}`);
    }
    for (const id of [...all.slice(1, 3), ...all.slice(-6), '7']) {
      for (const who of [keeper, olga, mona]) {
        await patch(who, `/webhooks/${id}`, {});
        await patch(who, `/webhooks/${id}`, { name: `it ${who.name}` });
        await post(who, `/webhooks/${id}/avatar`, undefined, picture(png(5, 5)));
      }
    }
    const own = `/webhooks/${first}`;
    const change = async (...changes: object[]) => {
      for (const one of changes) await patch(keeper, own, one as Json);
    };
    await change(...[' é "x" ', ' ', '', 'x'.repeat(80), 'x'.repeat(81), 'a\u0007b', 'a\nb', ' \n', 'everyone', 'Everyone', ' here ', '@x', 'a\u200bb', '\u200b\u2060', 'weeds', 'some weeds here', 5, null].map((name) => ({ name })));
    const [one, other] = [world.picture(), world.picture()];
    await change(...[null, '', ' ', 'https://example.test/a.png', ' HTTP://example.test/é.png ', one, ` ${one} `, other, other, 'ftp://x', '/CDN/x', 'x'.repeat(1025), `https://${'x'.repeat(1016)}`, 5, null].map((avatarUrl) => ({ avatarUrl })));
    await change({ name: 'both', avatarUrl: one }, { name: 'x'.repeat(81), avatarUrl: 'ftp://x' }, { name: 'both', avatarUrl: 'ftp://x' }, { nothing: 1 });
    // Words nobody may have in a name.
    for (const [word, severity] of [['weeds', 'blocked'], ['nettle', 'watch']] as const) await post(stan, '/admin/security/words', { word, severity });
    await change(...['weeds', 'some WEEDS here', 'seaweeds', 'nettle'].map((name) => ({ name })), { name: 'weeds', avatarUrl: 'ftp://x' });
    for (const file of [png(600, 300, scene), gif(40, 30, 3), Buffer.from('no picture at all')]) await post(keeper, `${own}/avatar`, undefined, picture(file));
    await post(keeper, `${own}/avatar`);
    await patch(olga, own, { name: 'shaken', avatarUrl: 'https://example.test/a.png' }, { shaken: true });
    await post(olga, `${own}/avatar`, undefined, { ...picture(png(5, 5)), shaken: true });
    again('spot-picture');
    for (let n = 0; n < 21; n++) await post(olga, `${own}/avatar`, undefined, picture(png(5, 5 + n)));
    await get(keeper, `/channels/${channels.general}/webhooks`);
    await remove(olga, own, undefined, { shaken: true });
    for (const id of all) for (const who of [keeper, olga]) await remove(who, `/webhooks/${id}`);
    for (const who of [olga, nick]) for (const what of [`/channels/${channels.general}/webhooks`, `/guilds/${garden}/audit-log?limit=100`]) await get(who, what);
  },
};

const places = ({ channels, dms, thread, threads, area }: Town) => [...Object.values(channels), thread, ...Object.values(threads), area, ...Object.values(dms)];

const purging: Story = {
  name: 'files: everyone empties a channel',
  more(world, town) {
    const { channels, nick, thread, threads } = town;
    for (const place of [channels.lobby, channels.club, channels.empty, thread, threads.ofClub]) {
      for (let n = 0; n < 3; n++) {
        const id = world.id();
        world.attachment(world.message(place, nick, `with a file ${n}`), 'a.png', { id, url: world.picture(id) });
      }
      world.message(place, nick, 'your pet is hungry', { type: 'system_pet' });
    }
  },
  async tell({ get, post, town }) {
    const { channels, garden, olga, mona, nick, thread } = town;
    for (const who of everyone(town).filter((one) => ![olga, town.adam].includes(one))) for (const place of [channels.empty, channels.club, town.dms.open]) await post(who, `/channels/${place}/messages/purge`);
    for (const who of [mona, olga]) {
      for (const place of [...places(town), '7']) {
        await post(who, `/channels/${place}/messages/purge`);
        await get(who, `/channels/${place}/messages`);
      }
    }
    await post(olga, `/channels/${thread}/messages/purge`, undefined, { shaken: true });
    for (const who of [olga, nick]) for (const what of ['/channels', '/audit-log?limit=100']) await get(who, `/guilds/${garden}${what}`);
    await get(nick, '/users/@me/read-states');
  },
};

const purgingMuch: Story = {
  name: 'files: more than a thousand messages go',
  more(world, { channels, nick, nora }) {
    for (let n = 0; n < 2005; n++) world.message(channels.empty, n % 2 ? nick : nora, `number ${n}`);
  },
  async tell({ get, post, town }) {
    for (let n = 0; n < 4; n++) await post(town.mona, `/channels/${town.channels.empty}/messages/purge`);
    await get(town.nick, `/channels/${town.channels.empty}/messages`);
  },
};

export default [files, hooks, purging, purgingMuch] satisfies Story[];
