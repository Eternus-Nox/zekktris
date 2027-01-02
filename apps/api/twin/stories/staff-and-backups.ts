/** All servers in one file, and new ones out of it. */
import { fixture, gif, png, scene } from '../../test/helpers/pictures';
import { FORM } from '../form';
import type { Json } from '../json';
import type { Upload } from '../side';
import type { Options, Story, Twin } from '../twin';
import { KEY, type World } from '../world';
import { DOT, MB, longer } from './pictures';
import { everyone } from './small-changes-of-servers';

type Part = { [key: string]: Json };
type Made = Array<{ guildId?: string }>;

const RESTORE = '/admin/backup/restore';
const IN_PIECES: Options = { inPieces: true };
const JSON_TEXT = { 'content-type': 'application/json' };

const EVERYONE: Part = { key: '5', isEveryone: true, name: 'all', color: 0, position: 0, permissions: '6', hoist: false, mentionable: false, selfAssignable: false, description: null };
const MOD: Part = { ...EVERYONE, key: '6', isEveryone: false, name: 'Mod', color: 255, position: 1, permissions: '8', hoist: true };
const TEXT: Part = { key: 'a', type: 'guild_text', name: 'general', topic: 'All of it', position: 1, nsfw: false, rateLimitPerUser: 5, linkUrl: null, parentKey: null };
const LINK: Part = { ...TEXT, key: 'l', type: 'guild_link', name: 'link', linkUrl: 'https://example.test/' };
const MAY: Part = { channelKey: 'a', roleKey: '6', allow: '1024', deny: '2' };
const ABOUT: Part = {
  name: 'Small', description: 'One of everything', afkTimeoutSeconds: 60, welcomeMessageEnabled: true, welcomeMessageTemplate: 'Hi {user}', rulesContent: 'Be kind',
  systemChannelKey: 'a', afkChannelKey: null, welcomeChannelKey: 'a',
};
const NO_PICTURES: Part = { icon: null, banner: null };
/** A server with one of everything, and one with next to nothing. */
const SERVER: Part = {
  format: 'zekktris.guild-backup', version: 1, exportedAt: '2026-12-25T00:00:00.000Z', sourceGuildId: '5', guild: ABOUT,
  roles: [EVERYONE, MOD], channels: [TEXT, LINK], overrides: [MAY], images: NO_PICTURES,
};
const BARE: Part = { ...SERVER, roles: [EVERYONE], channels: [], overrides: [] };
const file = (...guilds: Json[]): Part => ({ format: 'zekktris.instance-backup', version: 1, guilds });
const text = (raw: string | Buffer, headers: Options['headers'] = JSON_TEXT): Options => ({ headers, raw: Buffer.from(raw) });

/** The file that each of them makes of all it has. */
async function whole({ get, town }: Twin, asked = ''): Promise<{ ofA: Json; ofB: Json }> {
  const { json, other } = await get(town.stan, `/admin/backup${asked}`, IN_PIECES);
  return { ofA: json!, ofB: other!.json! };
}
/** Without the envelope that it came in. */
const inside = (said: Json) => (said as { backup: Json }).backup;

const all: Story = {
  name: 'backups: all servers go into a file, and come out of the one that the other has made',
  more(world, { garden, meadow, olga, stan, channels }) {
    const set = (id: string, what: object) => Object.assign(world.tables.get('guilds')!.find((one) => one.id === id)!, what);
    const picture = (name: string, is: Buffer | string, key = `${KEY}/`) => world.stored(`${world.id()}/${key}${encodeURIComponent(name)}`.replace(/%20/g, ' '), is).replaceAll(' ', '%20');
    set(garden, { icon_url: picture('a b.png', png(40, 30, scene)), banner_url: picture('moves.gif', gif(40, 30, 3), ''), system_channel_id: channels.general, afk_channel_id: channels.voice, welcome_channel_id: channels.gone, rules_content: 'Be\nkind "é"' });
    // Just small enough, and too large.
    const weighs = (bytes: number) => longer(Buffer.from(DOT), bytes - DOT.length);
    set(meadow, { icon_url: picture('most.gif', weighs(2.5 * MB)), banner_url: picture('more.gif', weighs(2.5 * MB + 1)) });
    // What is no picture of ours, or is none any more.
    const [ours, theirs] = [world.picture(), world.picture()].map((url) => url.slice('/cdn/'.length)) as [string, string];
    const folder = theirs.split('/')[0]!;
    const inPlaceOfIt = world.id();
    world.stored(`${inPlaceOfIt}/${KEY}/folder.png/inside`);
    const addresses = [
      `/cdn/${world.id()}/${KEY}/lost.png`, '/cdn/7/none.png', 'https://example.test/a.png', '/cdn/meadow', `/cdn/${world.id()}/%FF.png`, `/cdn/${folder}/../${ours}`, `/cdn/${folder}/${encodeURIComponent(`../${ours}`)}`, `/cdn/${inPlaceOfIt}/${KEY}/folder.png`,
      picture('no picture.png', 'of any kind'), picture('flat.JPG', fixture('flat.jpg')), picture('of a kind.of its own', png(5, 5)), '',
    ];
    for (const [n, icon_url] of addresses.entries()) world.guild(`Odd ${n}`, n % 2 ? olga : stan, { icon_url, banner_url: addresses[n + 1] ?? null });
    // What nobody could call a server any more, but somebody did.
    for (const name of ['x', ' ', 'two\nlines', '\u200b', '\u202eab', 'x'.repeat(100), 'é "x" 🌷']) world.guild(name, olga, { description: name, welcome_message_template: name });
  },
  async tell(twin) {
    const { get, post, again, whileLocked, town, world } = twin;
    const { stan, olga, nick, garden } = town;
    const first = await whole(twin);
    const { json } = await post(stan, RESTORE, inside(first.ofB), { bodyForB: inside(first.ofA) });
    const made = (json as { created: Made }).created.map(({ guildId }) => guildId!);
    for (const id of [...made.slice(0, 5), ...made.slice(-7)]) {
      again('guild-export');
      for (const what of ['', '/channels', '/roles', '/members', '/audit-log', '/export']) await get(stan, `/guilds/${id}${what}`);
    }
    // Of each there is another one now, with pictures that the servers have made.
    const second = await whole(twin);
    await post(stan, RESTORE, inside(second.ofB), { bodyForB: inside(second.ofA) });
    const third = await whole(twin, '?includeImages=false');
    await post(stan, RESTORE, inside(third.ofA));
    // The disk won't give one of the pictures.
    const { icon_url } = world.tables.get('guilds')!.find((one) => one.id === garden)!;
    await whileLocked(decodeURIComponent(String(icon_url)).slice('/cdn/'.length), () => whole(twin), 0);
    for (const asked of ['includeImages=true', 'includeImages=', 'includeImages=1', 'includeImages=TRUE', 'includeImages=false&includeImages=true', 'other=1']) await whole(twin, `?${asked}`);
    for (const who of [stan, olga, nick]) await get(who, '/guilds');
    await get(olga, `/guilds/${garden}/channels`);
  },
};

const who: Story = {
  name: 'backups: only admins may have them, and bring them back',
  async tell({ get, post, change, town }) {
    for (const one of [null, ...everyone(town)]) {
      await get(one, '/admin/backup?includeImages=false', IN_PIECES);
      await get(one, '/admin/backup?includeImages=x');
      for (const body of [file(BARE), {}]) await post(one, RESTORE, body);
    }
    // It can be on its way for a while, and they are no admin any more once it is there.
    const { stan } = town;
    const bytes = Buffer.from(JSON.stringify(file(BARE)));
    for (const [now, before] of [['is_admin = false', 'is_admin = true'], ['is_admin = false, is_moderator = true', 'is_admin = true, is_moderator = false'], ["banned_at = '2026-01-01T00:00:00Z'", 'banned_at = NULL']]) {
      let happens: Promise<void> | undefined;
      const upload: Upload = {
        length: bytes.length,
        async *parts() {
          yield bytes.subarray(0, 50);
          await new Promise((done) => setTimeout(done, 1200));
          await (happens ??= change(`UPDATE users SET ${now} WHERE id = ${stan.id}`));
          yield bytes.subarray(50);
        },
      };
      await post(stan, RESTORE, undefined, { headers: JSON_TEXT, upload });
      await change(`UPDATE users SET ${before} WHERE id = ${stan.id}`);
    }
    await post(stan, RESTORE, file(BARE));
  },
};

/** What `format`, `version` and `guilds` can be, as it stands in the file. */
const VERSIONS = ['0', '1.0', '1e0', '10e-1', '2', '1.5', '-0', '1e21', '1e400', '12345678901234567890', 'null', 'true', '"1"', '[1]', '{}', `${'['.repeat(5000)}${']'.repeat(5000)}`];
const FORMATS = ['null', '5', '""', '"zekktris.guild-backup"', '"Zekktris.instance-backup"', '"zekktris.instance-backup "', '"\\u007aekktris.instance-backup"', '["zekktris.instance-backup"]', '{}'];
const LISTS = ['null', '{}', '{"length": 0}', '"text"', '""', '5', 'true', '[ ]', '[[]]'];

const none: Story = {
  name: 'backups: what is none',
  async tell({ post, town: { stan } }) {
    const good = JSON.stringify(file(BARE));
    const send = async (...bodies: Array<string | Buffer>) => {
      for (const body of bodies) await post(stan, RESTORE, undefined, text(body));
    };
    await send('', ' ', '{', '}', 'x', 'null', 'true', '5', '"text"', '[]', `[${good}]`, '{}', `${good}x`, `${good}${good}`, `${good},`, `${good}\n\n `, `\ufeff${good}`, `\ufeff\ufeff${good}`, ` \ufeff${good}`, good.slice(0, -1), good.replace('"guilds"', 'guilds'), good.replaceAll('"', "'"));
    await send(Buffer.from(good.replace('Small', 'Sm\xffall'), 'latin1'), Buffer.from(good.replace('"version"', '"\xff":1,"version"'), 'latin1'), Buffer.from(good, 'utf16le'), good.replace('Small', 'Sm\\ud83call'), good.replace('Small', 'Sm\tall'), good.replace('Small', 'Sm\\u0000all'));
    const open = good.slice(1, -1);
    // The last of two counts.
    await send(`{${open},"guilds":[]}`, `{"guilds":[],${open}}`, `{${open},"version":2}`, `{"version":2,${open}}`, `{${open},"format":null}`, `{"__proto__":{${open}}}`, `{"__proto__":5,${open}}`, `{"backup":${good}}`, `{${open},"more":${'['.repeat(5000)}${']'.repeat(5000)}}`, `{"VERSION":1,${open}}`, good.replace('"version"', '"v\\u0065rsion"'));
    for (const version of VERSIONS) await send(`{"format":"zekktris.instance-backup","version":${version},"guilds":[]}`);
    for (const format of FORMATS) await send(`{"format":${format},"version":1,"guilds":[]}`);
    for (const guilds of LISTS) await send(`{"format":"zekktris.instance-backup","version":1,"guilds":${guilds}}`);
    for (const many of [1000, 1001]) await post(stan, RESTORE, file(...Array<number>(many).fill(0)));
    for (const missing of ['format', 'version', 'guilds']) await post(stan, RESTORE, { ...file(BARE), [missing]: 'no', ...Object.fromEntries([[missing, undefined]]) } as Json);
    // Whatever it is said to be.
    for (const type of ['', 'text/plain', 'application/json; charset=latin1', 'application/x-www-form-urlencoded', FORM['content-type'], 'application/json, application/json']) await post(stan, RESTORE, undefined, text(good, { 'content-type': type }));
    await post(stan, RESTORE);
    await post(stan, RESTORE, undefined, { headers: {}, raw: Buffer.from(good) });
  },
};

const wrong: Story = {
  name: 'backups: one with servers in it that nobody can bring back',
  async tell({ get, post, town: { stan } }) {
    const each = (field: string, ...values: Json[]): Json[] => values.map((value) => ({ ...SERVER, [field]: value }));
    const about = (field: string, ...values: Json[]): Json[] => each('guild', ...values.map((value) => ({ ...ABOUT, [field]: value })));
    const without = (one: Part, field: string): Part => Object.fromEntries(Object.entries(one).filter(([name]) => name !== field));
    const nested = (levels: number): Part => ({ ...BARE, more: JSON.parse('['.repeat(levels) + ']'.repeat(levels)) as Json });
    const TEXTS = ['', ' ', 'x', 'x'.repeat(100), 'x'.repeat(101), '🌷'.repeat(60), 'a\nb', '\u200b', 'a\u0000b', '@everyone', '<b>'];
    const PICTURE: Part = { dataBase64: png(5, 5).toString('base64'), contentType: 'image/png', filename: 'a.png' };
    const servers: Json[] = [
      null, 5, '', 'text', true, [], [SERVER], {}, { backup: SERVER }, ...Object.keys(SERVER).map((field) => without(SERVER, field)),
      ...each('format', null, 'zekktris.instance-backup'), ...each('version', 0, 2, '1', null), ...each('exportedAt', null, 'never', 'x'.repeat(65)),
      ...each('sourceGuildId', 5, null, '', 'x'.repeat(40), 'x'.repeat(41), 'é "x"', {}),
      ...each('guild', null, 5, 'text', [], {}, without(ABOUT, 'name'), without(ABOUT, 'description')),
      ...about('name', null, 5, { no: 'text' }, ...TEXTS), ...['description', 'rulesContent', 'welcomeMessageTemplate'].flatMap((field) => about(field, null, 5, ...TEXTS)),
      ...each('roles', null, {}, [], [MOD], [EVERYONE, EVERYONE], [EVERYONE, { ...MOD, key: '5' }], [EVERYONE, MOD, MOD], [{ ...EVERYONE, permissions: '9223372036854775808' }], [{ ...EVERYONE, permissions: 8 }], [EVERYONE, 5]),
      ...each('channels', null, [TEXT, TEXT], [TEXT, { ...LINK, linkUrl: 'javascript:alert(1)' }], [TEXT, { ...LINK, linkUrl: 'ftp://example.test' }], [{ ...TEXT, type: 'dm' }], [{ ...TEXT, type: 'public_thread' }], [{ ...TEXT, name: 'x'.repeat(201) }]),
      ...each('overrides', null, [MAY, MAY], [{ ...MAY, allow: '-1' }], [{ ...MAY, allow: 'x' }], [{ ...MAY, channelKey: 'nowhere' }]),
      ...each('images', null, {}, { icon: null }, { icon: 'x', banner: null }, { icon: { ...PICTURE, dataBase64: 'x' }, banner: PICTURE }, { icon: { ...PICTURE, filename: '', contentType: '' }, banner: null }, { icon: { ...PICTURE, filename: '../../a.png' }, banner: { ...PICTURE, contentType: 'text/html' } }),
      ...[126, 127, 128].map(nested), { ...nested(128), guild: { ...ABOUT, name: 'Deep' } },
      SERVER,
    ];
    const { json } = await post(stan, RESTORE, file(...servers));
    for (const { guildId } of (json as { created: Made }).created) if (guildId) for (const what of ['', '/channels', '/roles', '/audit-log']) await get(stan, `/guilds/${guildId}${what}`);
    // Nothing in the database can hold this, and the next one comes back all the same.
    await post(stan, RESTORE, file({ ...BARE, sourceGuildId: 'a\u0000b' }, BARE));
    await get(stan, '/guilds');
  },
};

const shaken: Story = {
  name: 'backups: one with something wrong in it',
  async tell({ post, town: { stan } }) {
    await post(stan, RESTORE, file(BARE), { shaken: true });
  },
};

const many: Story = {
  name: 'backups: more servers than go into one',
  async tell(twin) {
    const { post, change, town } = twin;
    const all = `SELECT count(*) FROM guilds WHERE deleted_at IS NULL`;
    const add = (missing: string) => change(`INSERT INTO guilds (id, name, owner_id) SELECT 1000 + n, 'Number ' || n, ${town.stan.id} FROM generate_series(1, ${missing}) n ON CONFLICT DO NOTHING`);
    await add(`1000 - (${all})`);
    await whole(twin, '?includeImages=false');
    await change(`INSERT INTO guilds (id, name, owner_id) VALUES (7, 'One more', ${town.stan.id})`);
    const { ofA, ofB } = await whole(twin);
    // Each of these has lost the role that everyone has.
    await post(town.stan, RESTORE, inside(ofB), { bodyForB: inside(ofA) });
  },
};

const troubled: Story = {
  name: 'backups: while something goes wrong',
  async tell(twin) {
    const { get, post, change, holds, waits, databaseRefuses, town } = twin;
    const { stan, garden, meadow } = town;
    for (const table of ['channels', 'guilds', 'audit_log_entries']) {
      await databaseRefuses(`INSERT ON ${table}`);
      await post(stan, RESTORE, file(SERVER, BARE, 5, { ...SERVER, roles: [] }));
    }
    await databaseRefuses(null);
    await post(stan, RESTORE, file(SERVER, BARE));
    // One is deleted after the others have been counted.
    const release = await holds('LOCK TABLE roles IN ACCESS EXCLUSIVE MODE');
    await Promise.all([
      get(stan, '/admin/backup', IN_PIECES),
      (async () => {
        await waits();
        await change(`UPDATE guilds SET deleted_at = now() WHERE id = ${meadow}`);
        await release();
      })(),
    ]);
    await get(stan, `/guilds/${garden}`);
  },
};

/** A good one, with so much space behind it. */
const roomy = (length: number, declared: boolean): Upload => ({
  length: declared ? length : null,
  async *parts() {
    const good = Buffer.from(JSON.stringify(file(BARE)));
    yield good;
    const space = Buffer.alloc(MB, ' ');
    for (let left = length - good.length; left > 0; left -= space.length) yield space.subarray(0, Math.min(left, space.length));
  },
});

const large: Story = {
  name: 'backups: as large as one may be',
  async tell({ post, town: { stan, nick } }) {
    for (const length of [8 * MB + 1, 100 * MB, 100 * MB + 1]) for (const declared of [true, false]) await post(stan, RESTORE, undefined, { headers: JSON_TEXT, upload: roomy(length, declared) });
    await post(nick, RESTORE, undefined, { headers: JSON_TEXT, upload: roomy(8 * MB + 1, true) });
    // Who hangs up has sent none, however good it is so far.
    for (const length of [2 * MB, null]) await post(stan, RESTORE, undefined, { headers: JSON_TEXT, upload: { ...roomy(MB, true), length, givesUp: true } });
    // No other address of the staff takes that much.
    for (const path of ['/admin/maintenance', `${RESTORE}/`, `${RESTORE}?x=1`, '/admin/backup']) await post(stan, path, undefined, { headers: JSON_TEXT, upload: roomy(8 * MB + 1, true) });
  },
};

export default [all, who, none, wrong, shaken, many, troubled, large] satisfies Story[];
