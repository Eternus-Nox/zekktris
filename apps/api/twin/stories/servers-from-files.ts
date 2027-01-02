/** A server goes into a file, and another one comes out of it. */
import { png, scene } from '../../test/helpers/pictures';
import type { Json } from '../json';
import type { Answer } from '../side';
import type { Story } from '../twin';
import { everyone } from './small-changes-of-servers';

type Part = Record<string, Json>;
const LIMITS = ['guild-create', 'guild-export'];
const SMALL = png(20, 30, scene);
const PICTURE = { dataBase64: SMALL.toString('base64'), contentType: 'image/png', filename: 'a.png' };

const role = (key: string, more: Part = {}): Part => ({ key, isEveryone: false, name: key, color: 0, position: 1, permissions: '0', hoist: false, mentionable: false, selfAssignable: false, description: null, ...more });
const channel = (key: string, type: string, more: Part = {}): Part => ({ key, type, name: key, topic: null, position: 0, nsfw: false, rateLimitPerUser: 0, linkUrl: null, parentKey: null, ...more });
const EVERYONE = role('all', { isEveryone: true, name: 'everyone', position: 0, permissions: '1024' });
const TEXT = channel('text', 'guild_text', { parentKey: 'area', topic: 'All of it' });
const ABOUT: Part = {
  name: 'Out of a file', description: 'é "x"', afkTimeoutSeconds: 300, welcomeMessageEnabled: true, welcomeMessageTemplate: 'Hello {user}', rulesContent: 'Be kind',
  systemChannelKey: 'text', afkChannelKey: 'voice', welcomeChannelKey: 'text',
};
const FILE: Part = {
  format: 'zekktris.guild-backup', version: 1, exportedAt: '2026-01-01T00:00:00.000Z', sourceGuildId: '5',
  guild: ABOUT,
  roles: [EVERYONE, role('mods', { color: 255, permissions: '8', hoist: true, mentionable: true, selfAssignable: true, description: 'Help' })],
  channels: [channel('area', 'guild_category'), TEXT, channel('voice', 'guild_voice', { position: 1 })],
  overrides: [{ channelKey: 'text', roleKey: 'mods', allow: '1024', deny: '2048' }],
  images: { icon: PICTURE, banner: null },
};
const SHORT: Part = { ...FILE, roles: [EVERYONE], channels: [], overrides: [], images: { icon: null, banner: null } };

const about = (...changes: Part[]) => changes.map((change) => ({ ...FILE, guild: { ...ABOUT, ...change } }));
const roles = (...lists: Part[][]) => lists.map((list) => ({ ...FILE, roles: list }));
const channels = (...lists: Part[][]) => lists.map((list) => ({ ...FILE, channels: list }));
const mods = (...changes: Part[]) => roles(...changes.map((change) => [EVERYONE, role('mods', change)]));
/** What no route would take, or what doesn't fit together. */
const ODD: Part[] = [
  ...about({ afkChannelKey: 'text' }, { systemChannelKey: 'voice', welcomeChannelKey: 'area' }, { systemChannelKey: 'nowhere', afkChannelKey: 'nowhere' }),
  ...about(...[0, 59, 86_400, 86_401].map((afkTimeoutSeconds) => ({ afkTimeoutSeconds }))),
  ...about(...['x'.repeat(4000), '🌷'.repeat(1000), ' \n ', 'a\u202eb\u200b'].map((description) => ({ description }))),
  ...about({ welcomeMessageTemplate: 'x'.repeat(1001) }, { rulesContent: 'x'.repeat(10_001) }, { rulesContent: '' }, { rulesContent: ' ' }, { name: ' x ' }, { name: '\u200b\u200b' }),
  ...roles([], [role('a')], [EVERYONE, { ...EVERYONE, key: 'again' }], [EVERYONE, EVERYONE], [EVERYONE, role('a'), role('a')]),
  ...roles([role('mods', { permissions: '9223372036854775807' }), { ...EVERYONE, permissions: '8', selfAssignable: true, color: 16_777_215, hoist: true, description: 'x'.repeat(201) }]),
  ...mods(...['4', '8', '32', '1024', '268435456', '9223372036854775808', '-1', '007'].map((permissions) => ({ permissions, selfAssignable: true }))),
  ...mods(...[' ', '\u200b', ' é ', '@everyone', 'everyone', 'x'.repeat(100), 'x'.repeat(101), '🌷'.repeat(50), 'a\nb'].map((name) => ({ name }))),
  // A role that anybody may take, and that can do something in one channel.
  ...['4', '8', '32', '1024', '8192', '268435456'].map((allow) => ({ ...FILE, roles: [EVERYONE, role('mods', { selfAssignable: true })], overrides: [{ channelKey: 'text', roleKey: 'mods', allow, deny: '0' }] })),
  ...channels(...[null, '', ' ', 'A B', 'é!', 'x'.repeat(101), 'x'.repeat(201), '\u200b', 'a\nb'].map((name) => ['guild_text', 'guild_voice', 'guild_category', 'guild_link'].map((type, n) => channel(`${n}`, type, { name })))),
  ...channels([], [TEXT, TEXT], [channel('text', 'dm')], [channel('text', 'guild_forum'), channel('voice', 'guild_stage')]),
  ...channels([channel('area', 'guild_category', { parentKey: 'area' }), channel('text', 'guild_text', { parentKey: 'text' }), channel('b', 'guild_text', { parentKey: 'nowhere' }), channel('voice', 'guild_voice', { parentKey: 'text' })]),
  ...channels([channel('text', 'guild_text', { position: 5 }), channel('b', 'guild_text', { position: -5 }), channel('a', 'guild_text', { position: -5, rateLimitPerUser: 86_400, topic: 'x'.repeat(4000) })]),
  ...channels(...['https://example.test/a', ' http://example.test ', 'javascript:alert(1)', 'example.test', 'HTTPS://EXAMPLE.test/é', 'https://', 'https://a b'].map((linkUrl) => [channel('link', 'guild_link', { linkUrl }), channel('text', 'guild_text', { linkUrl })])),
  { ...FILE, overrides: [{ channelKey: 'nowhere', roleKey: 'mods', allow: '1', deny: '1' }, { channelKey: 'text', roleKey: 'nobody', allow: '1', deny: '1' }, { channelKey: 'text', roleKey: 'all', allow: '0', deny: '1024' }] },
  { ...FILE, overrides: [{ channelKey: 'text', roleKey: 'mods', allow: '1', deny: '1' }, { channelKey: 'text', roleKey: 'mods', allow: '2', deny: '2' }] },
  ...[{ dataBase64: '' }, { dataBase64: 'no picture' }, { contentType: '', filename: '' }, { contentType: 'text/html', filename: 'a.html' }, { dataBase64: SMALL.toString('base64url'), contentType: 'image/PNG', filename: '../../é "x".png' }].map((change) => ({ ...FILE, images: { icon: { ...PICTURE, ...change }, banner: { ...PICTURE, ...change } } })),
];
const NAMES = ['', ' ', 'x', 'xy', ' é "x" ', 'x'.repeat(100), 'x'.repeat(101), '🌷', '\u200b\u200b', 'a\nb'];
const made = ({ json }: Answer): string | undefined => (json as { guild?: { id: string } } | undefined)?.guild?.id;

const files: Story = {
  name: 'servers: everyone makes one out of a file',
  more(world, town) {
    Object.assign(world.tables.get('guilds')!.find((one) => one.id === town.garden)!, { icon_url: world.picture(), banner_url: '/cdn/7/nothing.png', rules_content: 'Be kind' });
  },
  async tell({ get, post, again, meanwhile, databaseRefuses, town }) {
    const { garden, meadow, lost, olga, nick, mona, nora } = town;
    for (const who of [null, ...everyone(town)]) for (const server of [garden, meadow, lost, '7']) await get(who, `/guilds/${server}/export`);
    again(...LIMITS);
    for (let n = 0; n < 11; n++) await get(olga, `/guilds/${garden}/export`);
    again(...LIMITS);
    const theirs = (await get(olga, `/guilds/${garden}/export`)).json!;
    for (const who of [null, ...everyone(town)]) for (const file of [FILE, theirs]) {
      const id = made(await post(who, '/guilds/import', file));
      if (id) for (const what of ['', '/channels', '/roles', '/members', '/audit-log', '/export']) await get(who, `/guilds/${id}${what}`);
    }
    for (const file of ODD) {
      again(...LIMITS);
      const id = made(await post(nick, '/guilds/import', file));
      if (id) for (const what of ['/channels', '/roles', '/export']) await get(nick, `/guilds/${id}${what}`);
    }
    for (const name of NAMES) {
      again(...LIMITS);
      await post(mona, `/guilds/import?name=${encodeURIComponent(name)}`, FILE);
    }
    await post(mona, '/guilds/import?name=Shaken', SHORT, { shaken: true, fresh: LIMITS });
    for (let n = 0; n < 21; n++) await post(nora, '/guilds/import', SHORT);
    again(...LIMITS);
    for (const table of ['guilds', 'audit_log_entries']) {
      await databaseRefuses(`INSERT ON ${table}`, '53100');
      await post(nora, '/guilds/import', FILE);
    }
    await databaseRefuses(null);
    await meanwhile('INSERT ON guilds', 'UPDATE users SET deleted_at = now() WHERE id = NEW.owner_id; RETURN NEW', () => post(nora, '/guilds/import', FILE));
    for (const who of [nick, mona, nora]) await get(who, '/guilds');
  },
};

export default [files] satisfies Story[];
