/** A whole server in one file: what goes into it, what comes out of it, and what
 *  becomes of a file with something wrong in it. */
import { gif, png, scene } from '../../test/helpers/pictures';
import { form } from '../form';
import type { Json } from '../json';
import type { Story } from '../twin';
import type { World } from '../world';
import { DOT, TIFF, claims, longer, overflowing } from './pictures';
import { everyone, made } from './small-changes-of-servers';

const row = (world: World, table: string, id: string) => world.tables.get(table)!.find((one) => one.id === id)!;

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

export default [exporting, odd, oddShaken(0), oddShaken(1)] satisfies Story[];
