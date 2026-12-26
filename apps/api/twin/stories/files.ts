/** What is stored: who gets a file, what goes with a message or a webhook, and
 *  a whole server in one file. */
import { gif, png, scene } from '../../test/helpers/pictures';
import { form } from '../form';
import type { Json } from '../json';
import type { Story } from '../twin';
import { KEY, type Person, type Town, type World } from '../world';
import { DOT, TIFF, claims, longer, overflowing } from './pictures';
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
      world.files.push(`${id}/${key ? `${key}/` : ''}${filename}`);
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
        world.files.push(`${id}/${key ? `${key}/` : ''}${name}`);
        if (more) world.add(table, { id: world.id(), ...more, name: `kept${n}`, url: at(id, name, key), created_at: world.at(0) });
        else rows[n]![column] = at(id, name, key);
      }
    }
    world.message(channels.general, null, 'taken back', { webhook_id: hook, author_override_avatar: world.picture(), deleted_at: world.at(-1000) });
    // Anyone may name any address as theirs, also one that leads elsewhere.
    const [[id, key, name]] = world.files.map((file) => file.split('/')).filter((parts) => parts[1] === KEY) as [[string, string, string]];
    for (const way of [`${id}/${key}/../${key}/${name}`, `${world.id()}/${KEY}/../../${id}/${key}/${name}`]) {
      const [folder, ...rest] = way.split('/');
      world.add('stickers', { id: world.id(), guild_id: garden, name: way.slice(0, 30), url: at(folder!, rest.slice(1).join('/'), rest[0]), created_at: world.at(0) });
    }
    // There is a row, and no file any more.
    world.attachment(messages.hello, 'lost.png', { url: at('123456789012345678', 'lost.png') });
    // In the place of a file there is something else.
    const folder = world.id();
    world.files.push(`${folder}/${KEY}/folder.png/inside`);
    world.attachment(messages.hello, 'folder.png', { id: folder, url: at(folder, 'folder.png') });
  },
  async tell(twin) {
    const { get, town, world } = twin;
    const { nick } = town;
    const urls = ['attachments', 'users', 'guilds', 'guild_emojis', 'stickers', 'scheduled_events', 'webhooks', 'guild_members', 'channels', 'messages'].flatMap((table) =>
      (world.tables.get(table) ?? []).flatMap((one) => ['url', 'avatar_url', 'banner_url', 'icon_url', 'image_url', 'dm_icon_url', 'author_override_avatar'].map((column) => one[column])),
    );
    for (const url of new Set(urls)) if (typeof url === 'string' && url.startsWith('/cdn/')) await get(null, url.replace(/[^!-~]/gu, encodeURIComponent));
    const own = world.files.map((file) => file.split('/')).filter(([, key]) => key === KEY) as Array<[string, string, string]>;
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

type Backup = { guild: Record<string, Json>; roles: Array<Record<string, Json>>; channels: Array<Record<string, Json>>; overrides: Array<Record<string, Json>>; images: Record<string, Json> } & Record<string, Json>;
const image = (is: Buffer, filename = 'a.png', contentType = 'image/png'): Json => ({ dataBase64: is.toString('base64'), contentType, filename });

/** A small server in a file, with one of everything. */
const backup = (more: Partial<Record<string, Json>> = {}): Backup => ({
  format: 'zekktris.guild-backup', version: 1, exportedAt: '2026-12-25T00:00:00.000Z', sourceGuildId: '5',
  guild: { name: 'Small', description: 'One of everything', afkTimeoutSeconds: 60, welcomeMessageEnabled: true, welcomeMessageTemplate: 'Hi {user}', rulesContent: 'Be kind', systemChannelKey: 'a', afkChannelKey: 'v', welcomeChannelKey: 'a' },
  roles: [
    { key: '5', isEveryone: true, name: 'all', color: 0, position: 0, permissions: '6', hoist: false, mentionable: false, selfAssignable: false, description: null },
    { key: '6', isEveryone: false, name: 'Mod', color: 255, position: 1, permissions: '17179869183', hoist: true, mentionable: true, selfAssignable: true, description: 'Looks after it' },
  ],
  channels: [
    { key: 'a', type: 'guild_text', name: 'general', topic: 'All of it', position: 1, nsfw: true, rateLimitPerUser: 5, linkUrl: null, parentKey: 'c' },
    { key: 'v', type: 'guild_voice', name: 'Talk', topic: null, position: 2, nsfw: false, rateLimitPerUser: 0, linkUrl: null, parentKey: 'c' },
    { key: 'c', type: 'guild_category', name: 'Inside', topic: null, position: 0, nsfw: false, rateLimitPerUser: 0, linkUrl: null, parentKey: null },
    { key: 'l', type: 'guild_link', name: 'link', topic: null, position: 3, nsfw: false, rateLimitPerUser: 0, linkUrl: 'https://example.test/', parentKey: null },
  ],
  overrides: [{ channelKey: 'a', roleKey: '6', allow: '1024', deny: '2' }],
  images: { icon: image(png(20, 20, scene)), banner: null },
  ...more,
});

const exporting: Story = {
  name: 'files: a server goes into a file, and another comes out of it',
  more(world, town) {
    const { garden, meadow, nora, channels } = town;
    Object.assign(row(world, 'guilds', garden), { icon_url: world.picture(), banner_url: world.picture(), system_channel_id: channels.general, afk_channel_id: channels.voice, welcome_channel_id: channels.gone, rules_content: 'Be kind' });
    row(world, 'channels', channels.general).nsfw = true;
    const pond = world.guild('Pond with a picture', nora, { icon_url: '/cdn/7/none.png', banner_url: 'https://example.test/a.png' });
    world.override(world.channel(pond, 'guild_text', 'general'), 'role', world.role(meadow, 'elsewhere', 0n, 1), 0n, 1n);
    Object.assign(row(world, 'guilds', meadow), { icon_url: '/cdn/meadow', banner_url: `/cdn/${world.id()}/%FF.png` });
    // Into another folder: from one that is there, and from none.
    const [ours, theirs] = [world.picture(), world.picture()].map((url) => url.slice('/cdn/'.length)) as [string, string];
    const folder = theirs.split('/')[0]!;
    world.guild('Astray', nora, { icon_url: `/cdn/${folder}/../${ours}`, banner_url: `/cdn/${folder}/${encodeURIComponent(`../${ours}`)}` });
    world.guild('Astray from nowhere', nora, { icon_url: `/cdn/${world.id()}/../${ours}`, banner_url: `/cdn/./${ours}` });
  },
  async tell({ get, post, patch, again, town, world }) {
    const { garden, meadow, lost, olga, nora, mona, nick, family } = town;
    for (const who of everyone(town)) for (const server of [garden, meadow, lost, '7']) await get(who, `/guilds/${server}/export`);
    for (const name of ['Pond with a picture', 'Astray', 'Astray from nowhere']) await get(nora, `/guilds/${made(world, 'guilds', 'name', name)[0]}/export`);
    // Too often.
    for (let n = 0; n < 12; n++) await get(olga, `/guilds/${garden}/export`);
    for (const who of [olga, nick]) await get(who, `/guilds/${meadow}/export`);
    again('guild-export');
    const { json } = await get(olga, `/guilds/${garden}/export`, { shaken: true, fresh: ['guild-export'] });
    for (const [n, who] of everyone(town).entries()) {
      const answer = await post(who, `/guilds/import${n % 2 ? '?name=%20%C3%A9%20%22x%22%20' : ''}`, json!);
      const id = (answer.json as { guild?: { id: string } } | undefined)?.guild?.id;
      if (id) for (const what of ['', '/channels', '/roles', '/members', '/audit-log', '/export']) await get(who, `/guilds/${id}${what}`);
    }
    // What it is to be called is looked at before the file is.
    for (const file of [{}, backup({ version: 2 })]) for (const name of ['', 'x', 'xy']) await post(nick, `/guilds/import?name=${name}`, file);
    for (const name of [
      '', '%20', 'x', 'x'.repeat(100), 'x'.repeat(101), `${'x'.repeat(99)}%F0%9F%8C%B7`, '%FF', 'a&name=b', '%0A', '%20x%20', '%20xy%09', 'a%0Ab', 'a%E2%80%A8b', '%E2%80%8B', '%E2%80%8B%E2%80%8B', '%E2%80%8Bxy%E2%80%8B', 'x%E2%80%8B', '%E2%A0%80%E2%A0%80', '%CC%81%CC%81', `${'%20'.repeat(600)}xy`, `xy${'%E2%80%8B'.repeat(1100)}`,
      'xy&name=', '&name=xy', 'xy&other=x',
    ]) {
      again('guild-create');
      await post(nick, `/guilds/import?name=${name}`, backup());
    }
    for (let n = 0; n < 12; n++) await post(mona, '/guilds/import', backup());
    for (const who of [family.kim, olga]) await get(who, '/guilds');
    // Pictures that are too large for a file, and just small enough.
    const upload = async (bytes: number) => ((await post(olga, `/guilds/${garden}/event-image-uploads`, undefined, form({ name: 'file', file: 'a.gif', type: 'image/gif', is: longer(Buffer.from(DOT), bytes - DOT.length) }))).json as { url: string }).url;
    const most = 2.5 * 1024 * 1024;
    await patch(olga, `/guilds/${garden}`, { iconUrl: await upload(most + 1), bannerUrl: await upload(most) });
    again('guild-export');
    await get(olga, `/guilds/${garden}/export`);
  },
};

/** Names, and other texts, that nobody could give anything in an app. */
const TEXTS = ['', ' ', '\n', '\u200b', '\u200b\n\u2800', ' \u202eab\u2066 ', 'a\nb\r\n\tc\u2028d', 'a\u0000b\u0007', '\u0301', '🌷', 'é "x"'];

const odd: Story = {
  name: 'files: odd files of a server',
  async tell({ get, post, patch, again, town }) {
    const { nick } = town;
    // Little to send, much to hold. The largest number of things that is read, and one more.
    for (const text of [...[299_998, 299_999].map((many) => `{"a":[${'0,'.repeat(many)}0]}`), '['.repeat(300_001), `"${','.repeat(300_001)}"`, `{"description":"${',['.repeat(150_001)}"}`]) {
      const options = { headers: { 'content-type': 'application/json' }, raw: Buffer.from(text) };
      for (const path of ['/users/@me', `/guilds/${town.garden}`]) await patch(town.olga, path, undefined, options);
    }
    const send = async (...changes: Array<(b: Backup) => void>) => {
      for (const change of changes) {
        const one = backup();
        change(one);
        again('guild-create', 'guild-export');
        const id = ((await post(nick, '/guilds/import', one)).json as { guild?: { id: string } } | undefined)?.guild?.id;
        if (id) await get(nick, `/guilds/${id}/export`);
      }
    };
    await send(
      (b) => { b.roles = []; },
      (b) => { b.roles[0]!.isEveryone = false; },
      (b) => { b.roles[1]!.isEveryone = true; },
      (b) => { b.roles[1]!.key = '5'; },
      (b) => { b.roles.push({ ...b.roles[1]!, key: '7' }); },
      (b) => { b.channels = []; },
      (b) => { b.channels[1]!.key = 'a'; },
      (b) => { b.channels[0]!.parentKey = 'v'; },
      (b) => { b.channels[2]!.parentKey = 'c'; },
      (b) => { b.channels[0]!.parentKey = 'nowhere'; },
      (b) => { b.channels.push({ ...b.channels[0]!, key: 'b', position: 1 }, { ...b.channels[0]!, key: '10', position: 1 }, { ...b.channels[0]!, key: '9', position: 1 }, { ...b.channels[0]!, key: 'first', position: -5 }); },
      // Where one lands among equals: by key, in JavaScript's order of text.
      (b) => { b.channels = [...b.channels.slice(1), ...['b', '10', '9'].map((key) => ({ ...b.channels[0]!, key, name: `the ${key}` }))]; },
      (b) => { b.channels = [...b.channels.slice(1), ...['\uffee', '\u{1f337}'].map((key, n) => ({ ...b.channels[0]!, key, name: `the ${n}` }))]; },
      (b) => { b.channels.shift(); },
      (b) => { b.guild.afkChannelKey = 'a'; },
      (b) => { Object.assign(b.guild, { afkChannelKey: 'x', systemChannelKey: null, welcomeChannelKey: 'c' }); },
      (b) => { Object.assign(b.guild, { afkChannelKey: null, systemChannelKey: null, welcomeChannelKey: null, rulesContent: null }); },
      ...[0, 20_000, 20_001].map((most) => (b: Backup) => { b.guild.rulesContent = 'x'.repeat(most); }),
      (b) => { b.overrides.push({ ...b.overrides[0]!, roleKey: '5' }, { ...b.overrides[0]!, channelKey: 'nowhere' }, { ...b.overrides[0]!, roleKey: 'nobody' }); },
      (b) => { b.overrides.push(b.overrides[0]!); },
      ...[20_000, 20_001].map((most) => (b: Backup) => { b.overrides = Array.from({ length: most }, (_, n) => ({ ...b.overrides[0]!, channelKey: `nowhere ${n}` })); }),
      (b) => { b.overrides[0]!.allow = '9223372036854775808'; },
      // One that anybody may take.
      (b) => { Object.assign(b.roles[1]!, { permissions: '3514862062' }); },
      (b) => { Object.assign(b.roles[1]!, { permissions: '1024' }); b.overrides = []; },
      (b) => { Object.assign(b.roles[1]!, { permissions: '3514862062' }); b.overrides[0]!.allow = '2048'; },
      (b) => { Object.assign(b.roles[1]!, { permissions: '3514862062' }); b.overrides[0]!.deny = '1024'; b.overrides[0]!.allow = '2'; },
      (b) => { b.roles[1]!.permissions = '9223372036854775807'; },
      // What no app would take is put right.
      ...TEXTS.map((text) => (b: Backup) => { b.roles[1]!.name = text; }),
      ...[...TEXTS, null].map((text) => (b: Backup) => {
        b.channels[0]!.name = b.channels[0]!.topic = b.channels[2]!.name = text;
        b.roles[1]!.description = text;
        Object.assign(b.guild, { description: text, welcomeMessageTemplate: text, rulesContent: text });
      }),
      ...[
        [100, 1024, 200, 1000, 10_000], [101, 1025, 201, 1001, 10_001], [200, 4000, 4000, 4000, 20_000],
      ].flatMap(([name, topic, role, welcome, rules]) => ['x', '🌷'].map((letter) => (b: Backup) => {
        const text = (most: number) => ` ${letter.repeat(most - 2)}\u200b`;
        b.channels[0]!.name = text(name!);
        b.channels[0]!.topic = text(topic!);
        b.roles[1]!.name = text(Math.min(name!, 100));
        b.roles[1]!.description = text(role!);
        Object.assign(b.guild, { description: text(topic!), welcomeMessageTemplate: text(welcome!), rulesContent: text(rules!) });
      })),
      (b) => { b.channels[0]!.name = `${'x'.repeat(99)} y`; },
      ...[-1, 0, 0xffffff, 0x1000000, 2 ** 31 - 1, 2 ** 31, 1.5, '1', null].map((color) => (b: Backup) => { b.roles[1]!.color = color; }),
      ...[0, 59, 60, 3600, 3601, 21_600, 21_601, 86_400, 86_401, -1].flatMap((seconds) => [(b: Backup) => { b.guild.afkTimeoutSeconds = seconds; }, (b: Backup) => { b.channels[0]!.rateLimitPerUser = seconds; }]),
      ...['HTTPS://example.test', ' https://example.test/a b ', 'http:example.test', 'javascript:alert(1)', 'ftp://example.test', 'https://', '', 'x'.repeat(2100)].map((linkUrl) => (b: Backup) => { b.channels[3]!.linkUrl = linkUrl; }),
      ...[
        image(gif(40, 30, 3), 'moving.gif'), image(png(2000, 10, scene), ''), image(png(5, 5), '../../a.png'), image(png(5, 5), 'a.txt', 'IMAGE/PNG'), image(Buffer.from('x'), 'a.svg'), image(Buffer.alloc(0)), { dataBase64: '====', contentType: '', filename: 'a.png' }, { dataBase64: 'YW-_\n YQ==YQ==', contentType: 'a/b', filename: 'odd.bin' }, { dataBase64: 'Y', contentType: 'a/b', filename: 'odd.bin' },
        { dataBase64: `${Buffer.from(`${DOT}\xff\xfe\xfb`, 'latin1').toString('base64').replaceAll('/', '_').replaceAll('+', '-').replace('A', '\n A')}=YQ==`, contentType: 'IMAGE/GIF', filename: 'odd.gif' },
        image(TIFF), image(TIFF, 'a.tiff', 'image/tiff'), image(claims(png(1, 1), 20_000, 20_000), 'a.bin', 'a/b'), image(claims(png(1, 1), 10_000, 10_000), 'a.bin', 'a/b'), image(overflowing(gif(4, 4, 2), 20_000, 20_000), 'a.gif', 'image/gif'), image(claims(gif(4, 4, 101), 1000, 1000), 'a.gif', 'image/gif'),
      ].flatMap((one) => [(b: Backup) => { b.images = { icon: one, banner: null }; }, (b: Backup) => { b.images = { icon: null, banner: one }; }]),
    );
  },
};

const oddShaken = (half: 0 | 1): Story => ({
  name: `files: a server's file with something wrong in it (${half + 1})`,
  async tell({ post, town }) {
    const { images, channels, roles, overrides, guild } = backup();
    const one = half
      ? backup({ channels: channels.slice(0, 1), roles: roles.slice(0, 1), overrides: [], images: { icon: null, banner: null } })
      : backup({ channels: channels.slice(3), roles: [{ ...roles[0]! }], overrides, images, guild: { ...guild, name: 'Half' } });
    await post(town.nora, '/guilds/import', one, { shaken: true, fresh: ['guild-create'] });
  },
});

export default [files, hooks, purging, purgingMuch, exporting, odd, oddShaken(0), oddShaken(1)] satisfies Story[];
