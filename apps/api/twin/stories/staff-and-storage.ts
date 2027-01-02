/** What lies on the disk, as those who run the server see it, and what they do with it. */
import { fixture, png, scene } from '../../test/helpers/pictures';
import type { Story, Twin } from '../twin';
import { KEY, type Town, type World } from '../world';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The servers remember what they have measured, so each story has some of its own. */
const anew = (name: string, more: Record<string, string> = {}) => ({ name: `storage: ${name}`, settings: { STORY: name, ...more } });
const MEASURED_APART = 'each of the two has a measurement of its own';

/** What each file in a story is called, and its id. */
const ids = new WeakMap<World, Map<string, string>>();
const idOf = ({ world }: Twin, name: string): string => {
  const id = ids.get(world)!.get(name);
  if (!id) throw new Error(`no file ${name}`);
  return id;
};

/** Puts files with names of their own there. They give back their addresses. */
function filesOf(world: World) {
  const known = new Map<string, string>();
  ids.set(world, known);
  const put = (name: string, is: number | Buffer, { keyless = false, ago = 2 * HOUR, id = world.id(), as = name } = {}) => {
    known.set(name, id);
    const inside = as.split('/').map(encodeURIComponent).join('/');
    world.stored(`${id}/${keyless ? '' : `${KEY}/`}${as}`, typeof is === 'number' ? Buffer.alloc(is) : is, ago);
    return { id, url: `/cdn/${id}/${keyless ? '' : `${KEY}/`}${inside}` };
  };
  const send = (channel: string, who: Parameters<World['message']>[1], name: string, is: number | Buffer, more: Parameters<typeof put>[2] & { deleted?: boolean; row?: object } = {}) => {
    const message = world.message(channel, who, '', more.deleted ? { deleted_at: world.at(-1000) } : {});
    const { id, url } = put(name, is, more);
    world.attachment(message, name, { id, url, size: typeof is === 'number' ? is : is.length, ...more.row });
    return { id, url, message };
  };
  return { put, send };
}

/** Something of everything, also of what should not be. */
function filled(world: World, town: Town): void {
  const { put, send } = filesOf(world);
  const { bea, channels, dan, dms, events, garden, hook, lost, meadow, mona, nick, nora, olga, otto, pete, sticker, timo } = town;
  const set = (table: string, column: string, url: string, of: (row: Record<string, unknown>) => boolean) => {
    world.tables.get(table)!.find(of)![column] = url;
  };
  const is = (id: string) => (row: Record<string, unknown>) => row.id === id;

  // ── In messages ──
  const sent = send(channels.general, nick, 'sent.png', 5000);
  send(channels.general, nora, 'old.PNG', 4000, { keyless: true, ago: 300 * DAY });
  send(dms.shy, nick, 'direct.jpg', 9000, { ago: 3 * HOUR });
  send(dms.group, nora, 'group.mp4', 30_000);
  send(channels.general, nick, 'taken back.jpeg', 700, { deleted: true });
  send(dms.open, nora, 'secretly.avif', 800, { deleted: true });
  send(world.channel(garden, 'guild_text', 'closed', { deleted_at: world.at(-1000) }), mona, 'closed.gif', 900);
  send(channels.general, nick, 'thumb.webp', 60, { row: { is_thumbnail: true } });
  send(channels.general, null, 'hook.tiff', 1100);
  // Of nobody and nowhere that is known.
  const nowhere = world.channel(world.id(), 'guild_text', 'nowhere');
  const nobody = { ...nick, id: world.id() };
  send(nowhere, nobody, 'lost.bin', 1200);
  // Of two in one place the one that was there first.
  for (const [name, n] of [['a', 10], ['b', 11], ['c', 10]] as const) send(channels.general, olga, `same ${name}.png`, 2000 + (n % 2), { ago: n * HOUR });
  for (let n = 0; n < 60; n++) send(channels.busy, n % 2 ? olga : mona, `n${n}.txt`, 100, { ago: (n % 7) * DAY });

  // ── As pictures ──
  set('users', 'avatar_url', put('avatar.webp', 300).url, is(nick.id));
  set('users', 'banner_url', put('banner.webp', 310).url, is(nick.id));
  set('users', 'avatar_url', put('deleted.webp', 320).url, is(dan.id));
  // Anybody may take the address of a photo, and two may have the same picture.
  set('users', 'avatar_url', sent.url, is(pete.id));
  const shared = put('shared.webp', 330).url;
  for (const { id } of [timo, otto]) set('users', 'avatar_url', shared, is(id));
  set('users', 'banner_url', `/cdn/00${world.id()}/x.png`, is(otto.id));
  set('users', 'avatar_url', put('guessed.png', 340).url.replace(`${KEY}/`, ''), is(bea.id));
  set('guilds', 'icon_url', put('icon.png', 350).url, is(garden));
  set('guilds', 'banner_url', put('garden.png', 360, { keyless: true }).url, is(garden));
  set('guilds', 'icon_url', put('lost.png', 370).url, is(lost));
  set('guild_members', 'avatar_url', put('member.png', 380).url, (row) => row.guild_id === garden && row.user_id === nora.id);
  set('scheduled_events', 'image_url', put('walk.png', 390).url, is(events.walk));
  set('scheduled_events', 'image_url', put('past.png', 395).url, is(events.past));
  for (const name of ['bloom', 'wilt']) set('guild_emojis', 'url', put(`${name}.gif`, 400).url, (row) => row.name === name);
  set('stickers', 'url', put('wave.webp', 410).url, is(sticker));
  set('webhooks', 'avatar_url', put('news.png', 420).url, is(hook));
  set('channels', 'dm_icon_url', put('three.png', 430).url, is(dms.group));
  for (const [name, more] of [['wrote', {}], ['wrote too', {}], ['took back', { deleted_at: world.at(-1000) }]] as const) {
    const author_override_avatar = put(`${name}.png`, 440).url;
    for (let n = 0; n < 2; n++) world.message(channels.general, null, 'news', { webhook_id: hook, author_override_name: 'News', author_override_avatar, ...more });
  }
  world.message(channels.general, null, 'news', { webhook_id: hook, author_override_name: 'News', author_override_avatar: 'https://example.test/cdn/1/a.png' });

  // ── What nothing shows, and what nobody would put there ──
  put('unused.png', 500);
  put('new.png', 510, { ago: 0 });
  put('without a dot', 1);
  put('ends with one.', 2);
  put('é ÀÉ 🌷.TAR.Gz', 3);
  put('nothing.png', 0);
  put('small.png', 4);
  const odd = world.id();
  for (const [path, bytes] of [['b.png', 1], ['a.webp', 2], [`${KEY}/0.png`, 4], ['.half.png', 8], [`${KEY}/.half.png`, 16], ['other/a.png', 32], [`${KEY}/deep/a.png`, 64]] as const) world.stored(`${odd}/${path}`, Buffer.alloc(bytes), HOUR);
  const half = world.id();
  for (const path of ['.a.png', `${KEY}/.b.png`, 'no-key/c.png']) world.stored(`${half}/${path}`, Buffer.alloc(3), HOUR);
  world.stored(`${world.id()}/`, '', 5 * DAY);
  world.stored(world.id(), 'no folder');
  for (const path of ['12x/a.png', '-7/a.png', 'notes.txt', '.hidden/a.png']) world.stored(path);

  // ── Who is active ──
  const day = (n: number, more = 0) => ({ id: world.id(more - n * DAY) });
  for (const id of [day(30, -60_000), day(30, HOUR), day(29), day(1, 10 * HOUR), day(0, HOUR), day(400)]) world.message(channels.lobby, nora, 'hello', id);
  world.message(channels.lobby, nora, 'hello', { ...day(3), deleted_at: world.at(-1000) });
  world.message(dms.open, nora, 'hello', day(2));
  // Two in one millisecond.
  const [first, second] = [olga, mona].map(({ id }) => world.tables.get('users')!.find(is(id))!);
  first!.last_seen_at = second!.last_seen_at = null;
  for (const [who, time] of [[olga, '123456'], [mona, '123789']] as const) world.message(channels.lobby, who, 'now', { created_at: world.at(0).replace(/\d{3}Z$/, `${time}Z`) });
  // The last that somebody wrote may be one that they have taken back.
  world.message(channels.lobby, olga, 'never mind', { created_at: world.at(500), deleted_at: world.at(600) });
  world.tables.get('guilds')!.find(is(meadow))!.name = '100%_Meadow\\';
  for (let n = 0; n < 60; n++) world.guild(`Field ${n}`, olga);
  world.add('guilds', { id: world.id(), name: 'Field without anybody', owner_id: olga.id });
}

/** Asks so often that in a mixed run both that may answer begin with it, and waits until
 *  they are done: or whoever is asked first would take longer to answer than the other. */
const measured = async ({ get, post, town: { stan } }: Twin): Promise<void> => {
  for (let n = 0; n < 12; n++) await post(stan, '/admin/storage/measure');
  await new Promise((done) => setTimeout(done, 2000));
  await get(stan, '/admin/storage');
};

const others = ({ town }: Twin) => [null, town.nick, town.moda, town.lena, town.ban];

const door: Story = {
  ...anew('for nobody but admins'),
  more: filled,
  async tell(twin) {
    const { town } = twin;
    const id = idOf(twin, 'unused.png');
    for (const [method, path] of [
      ['GET', ''], ['GET', '/items'], ['DELETE', `/items/${id}`], ['POST', `/items/${id}/compress`], ['GET', '/weights?of=users'], ['GET', '/weights'], ['POST', '/measure'], ['POST', '/gc'],
    ] as const) for (const who of others(twin)) await twin.call(who, method, `/admin/storage${path}`);
    await twin.call(town.stan, 'GET', `/admin/storage/items?q=${id}`);
  },
};

const files: Story = {
  ...anew('what lies there, and whose it is'),
  more: filled,
  async tell(twin) {
    const { get, town } = twin;
    const { bea, dan, garden, lost, meadow, mona, nick, nora, olga, pete, stan, timo } = town;
    await get(stan, '/admin/storage', { shaken: true });
    const items = (query: string) => get(stan, `/admin/storage/items${query}`);
    await get(stan, '/admin/storage/items?page=2', { shaken: true });
    for (const page of ['1', '3', '4', '999999', '1000000', '0', '00002', '2.0', '%202', '2&page=1', '&page=2']) await items(`?page=${page}`);
    for (const kind of ['all', 'attachment', 'avatar', 'banner', 'emoji', 'sticker', 'other', 'unused', 'Unused', '', 'constructor', 'unused&category=all']) await items(`?category=${kind}`);
    for (const sort of ['size', 'smallest', 'recent', 'largest', 'Recent', '']) await items(`?sort=${sort}`);
    for (const q of ['png', 'PNG', '%20png%20', '+png', '%C3%A9%20%C3%A0', '%C3%89', '%F0%9F%8C%B7', 'a.webp', KEY.slice(3, 12), `${KEY}/s`, '/', '.', 'deep', 'half', '%', '%25', '%FF', '%00', '_', idOf(twin, 'direct.jpg'), idOf(twin, 'nothing.png').slice(0, 9), 'x'.repeat(3000)]) await items(`?q=${q}`);
    for (const id of [garden, meadow, lost, '1', '0', `00${garden}`, `+${garden}`, '99999999999999999999', 'x', '', `${garden}&guildId=${lost}`]) await items(`?guildId=${id}`);
    for (const id of [nick, nora, olga, mona, bea, dan, pete, timo]) await items(`?userId=${id.id}`);
    for (const more of ['category=attachment', 'category=unused', 'category=avatar', 'q=direct', `q=${idOf(twin, 'direct.jpg').slice(4)}`, 'q=sent', 'sort=recent', 'sort=smallest&page=2', `guildId=${garden}`, `guildId=${meadow}`]) await items(`?userId=${nick.id}&${more}`);
    for (const more of ['category=attachment', 'category=emoji', 'q=png', 'q=png&category=other', 'page=2']) await items(`?guildId=${garden}&${more}`);
    // Somebody who has sent something in a server that isn't there, and is nobody.
    const { json } = await items('?q=lost.bin');
    const { guildId } = (json as { items: Array<{ guildId: string }> }).items[0]!;
    await items(`?guildId=${guildId}`);
  },
};

const weights: Story = {
  ...anew('who weighs how much'),
  more: filled,
  async tell(twin) {
    const { get, town: { stan } } = twin;
    await measured(twin);
    for (const whom of ['servers', 'users']) {
      const list = (query: string) => get(stan, `/admin/storage/weights?of=${whom}${query}`);
      for (const sort of ['largest', 'smallest', 'active', 'quiet']) for (const page of [1, 2, 3]) await list(`&sort=${sort}&page=${page}`);
      for (const q of ['', 'gar', 'GARDEN', 'i', 'nick', 'NICK_', '%25', '_', '%5C', '0%25_', 'deleted', 'Deleted%20ACCOUNT', 'server', '%20gar%20', '%20', '%00', 'g%00ar', '%C3%A9', 'x'.repeat(100), 'x'.repeat(101), '%F0%9F%8C%B7'.repeat(50), '%F0%9F%8C%B7'.repeat(51), 'a&q=b', '%FF']) await list(`&q=${q}`);
      await list('&q=deleted&sort=quiet');
      for (const page of ['1000000', '1000001', '9007199254740993']) await list(`&page=${page}`);
    }
    await get(stan, '/admin/storage/weights?of=users&sort=active&q=a&page=1', { shaken: true });
    for (const query of ['', '?of=', '?of=Users', '?of=users&of=servers', '?of=users&sort=size', '?of=users&sort=', '?sort=x&page=x&q=' + 'x'.repeat(101)]) await get(stan, `/admin/storage/weights${query}`);
  },
};

/** The servers read some thousand rows at a time. What is looked for here comes after
 *  those. */
const many: Story = {
  ...anew('of more than are read at once'),
  more: filled,
  async tell(twin) {
    const { change, get, town: { channels, garden, stan, messages }, world } = twin;
    const first = world.id(-3 * HOUR);
    await change(`
      INSERT INTO users (id, email, username, display_name, password_hash, avatar_url, banner_url)
        SELECT ${first} + n, n || '.${first}@example.test', 'u${first}_' || n, 'Somebody', 'x', '/cdn/7/a.png', '/cdn/8/a.png' FROM generate_series(1, 5200) n;
      INSERT INTO guilds (id, name, owner_id, icon_url, banner_url) SELECT ${first} + n, 'Of many', ${stan.id}, '/cdn/7/a.png', '/cdn/8/a.png' FROM generate_series(1, 5200) n;
      INSERT INTO guild_members (guild_id, user_id, avatar_url) SELECT ${garden}, ${first} + n, '/cdn/7/a.png' FROM generate_series(1, 5200) n;
      INSERT INTO attachments (id, message_id, filename, content_type, size, url) SELECT ${first} + n, ${messages.hello}, 'x', 'x', 1, '/cdn/' || ${first} + n || '/x' FROM generate_series(1, 5200) n;
      INSERT INTO guild_emojis (id, guild_id, name, url) SELECT ${first} + n, ${garden}, 'e' || n, '/cdn/7/a.png' FROM generate_series(1, 5200) n;
      INSERT INTO channels (id, type, dm_icon_url) SELECT ${first} + n, 'group_dm', '/cdn/7/a.png' FROM generate_series(1, 5200) n;
      INSERT INTO messages (id, channel_id, author_id, content) SELECT ${first} + n, ${channels.lobby}, ${first} + n, 'x' FROM generate_series(1, 5200) n`);
    await measured(twin);
    for (const path of ['/items', '/items?page=2', '/items?category=avatar', '/items?category=other']) await get(stan, `/admin/storage${path}`);
    for (const whom of ['servers', 'users']) for (const page of [1, 2, 105, 106, 107]) for (const sort of ['largest', 'smallest', 'active']) await get(stan, `/admin/storage/weights?of=${whom}&page=${page}&sort=${sort}`);
  },
};

/** What goes while it is measured is gone in the end. */
const underWay: Story = {
  ...anew('while it is being measured'),
  alone: MEASURED_APART,
  more: filled,
  async tell(twin) {
    const { delete: remove, get, holds, post, town: { stan } } = twin;
    const look = async () => {
      for (const path of ['', '/items?category=attachment', '/weights?of=servers', '/weights?of=users']) await get(stan, `/admin/storage${path}`);
    };
    // Nothing but the measurement wants to know about events here. So it stands still after
    // it has read the disk.
    let goOn = await holds('LOCK TABLE scheduled_events');
    await get(stan, '/admin/storage/weights?of=servers');
    await get(stan, '/admin/storage/weights?of=users&sort=active');
    await post(stan, '/admin/storage/measure');
    await remove(stan, `/admin/storage/items/${idOf(twin, 'sent.png')}`);
    await goOn();
    await look();

    goOn = await holds('LOCK TABLE scheduled_events');
    await post(stan, '/admin/storage/measure');
    await look();
    for (const name of ['direct.jpg', 'icon.png', 'direct.jpg']) {
      await remove(stan, `/admin/storage/items/${idOf(twin, name)}`);
      await look();
    }
    await goOn();
    await look();
    await post(stan, '/admin/storage/measure');
    await post(stan, '/admin/storage/measure', undefined, { shaken: true });
    await look();
  },
};

const deleting: Story = {
  ...anew('one that goes'),
  alone: MEASURED_APART,
  more: filled,
  async tell(twin) {
    const { change, delete: remove, get, holds, stores, town, waits, whileLocked, world } = twin;
    const { nick, stan } = town;
    const item = (name: string) => `/admin/storage/items/${idOf(twin, name)}`;
    const look = (q: string) => get(stan, `/admin/storage/items?q=${encodeURIComponent(q)}`);
    // Before anything is measured.
    for (const name of ['wilt.gif', 'taken back.jpeg', 'taken back.jpeg', 'nothing.png']) await remove(stan, `${item(name)}?unused=1`);
    await remove(stan, item('wilt.gif'));
    await get(stan, '/admin/storage');

    // Shown or not, if nobody was told that it isn't.
    for (const name of ['sent.png', 'sent.png', 'unused.png', 'unused.png', 'old.PNG']) {
      await remove(stan, item(name));
      await look(name);
    }
    for (const name of ['avatar.webp', 'banner.webp', 'member.png', 'bloom.gif', 'wave.webp', 'news.png', 'three.png', 'wrote.png', 'hook.tiff', 'n1.txt', 'secretly.avif', 'took back.png', 'new.png']) await remove(stan, `${item(name)}?unused=1`);
    for (const query of ['?unused=0', '?unused=true', '?unused', '?unused=0&unused=1', '?unused=1&unused=0', '?UNUSED=1']) await remove(stan, item('n2.txt') + query);
    await look('');

    // They come into use after all.
    for (const [name, sql] of [
      ['closed.gif', (id: string) => `UPDATE messages SET content = 'x' WHERE id = ${id}`],
      ['without a dot', (id: string) => `UPDATE users SET banner_url = '/cdn/${id}/x' WHERE id = ${nick.id}`],
      ['é ÀÉ 🌷.TAR.Gz', (id: string) => `INSERT INTO messages (id, channel_id, webhook_id, content, author_override_avatar, created_at) VALUES (${world.id()}, ${town.channels.general}, ${town.hook}, 'x', '/cdn/${id}/a b.png', now())`],
    ] as const) {
      await change(sql(idOf(twin, name)));
      await remove(stan, `${item(name)}?unused=1`);
      await look(name);
      await remove(stan, `${item(name)}?unused=1`);
      await remove(stan, item(name));
      await look(name);
    }
    // And one while it is about to go.
    const late = idOf(twin, 'ends with one.');
    const goOn = await holds(`SELECT pg_advisory_xact_lock(hashtextextended('cdnfile:${late}', 0))`);
    const goes = remove(stan, `${item('ends with one.')}?unused=1`);
    await waits();
    await change(`UPDATE users SET banner_url = '/cdn/${late}/x' WHERE id = ${nick.id}`);
    await goOn();
    await goes;
    await look('ends with one.');

    // And one that won't go.
    await whileLocked(`${idOf(twin, 'small.png')}/${KEY}`, () => remove(stan, item('small.png')));
    await look('small.png');

    // What the measurement doesn't know.
    const [unknown, place] = [world.id(), world.id()];
    await stores({ path: `${unknown}/a.png`, is: 'x', ago: 0 }, { path: place, is: 'no folder', ago: 0 });
    for (const id of [unknown, place]) for (const query of ['?unused=1', '']) await remove(stan, `/admin/storage/items/${id}${query}`);
    await remove(stan, `${item('shared.webp')}?unused=1`, undefined, { shaken: true });
    await get(stan, '/admin/storage');
  },
};

const swept: Story = {
  ...anew('whatever nothing shows'),
  alone: MEASURED_APART,
  more(world, town) {
    filled(world, town);
    const unused = world.stored(`${world.id()}/a.png`, 'x', 61 * 60_000);
    ids.get(world)!.set('came back', unused.split('/')[2]!);
    world.stored(`${world.id()}/a.png`, 'x', 55 * 60_000);
    // Of another database, perhaps: only who is asked may say that it goes.
    world.stored(`${world.id(-400 * DAY)}/a.png`, 'x', DAY);
  },
  async tell(twin) {
    const { change, get, holds, post, stores, town: { nick, stan }, waits, whileLocked, world } = twin;
    const gc = () => post(stan, '/admin/storage/gc');
    // Somebody takes one of them as their picture while it is about to go.
    const late = idOf(twin, 'came back');
    const goOn = await holds(`SELECT pg_advisory_xact_lock(hashtextextended('cdnfile:${late}', 0))`);
    const goes = gc();
    await waits();
    await change(`UPDATE users SET banner_url = '/cdn/${late}/a.png' WHERE id = ${nick.id}`);
    await whileLocked(`${idOf(twin, 'small.png')}/${KEY}`, async () => {
      await goOn();
      await goes;
      await get(stan, '/admin/storage');
      await gc();
    });
    await gc();
    await change(`UPDATE users SET banner_url = NULL WHERE id = ${nick.id}; UPDATE messages SET deleted_at = now() WHERE channel_id = ${twin.town.channels.busy}`);
    await gc();
    await get(stan, '/admin/storage');
    for (let n = 0; n < 120; n++) await stores({ path: `${world.id()}/${KEY}/a.png`, is: 'x', ago: 2 * HOUR });
    await get(stan, '/admin/storage');
    await post(stan, '/admin/storage/gc', undefined, { shaken: true });
    await get(stan, '/admin/storage/items');
  },
};

/** What others take away is out of the numbers at once. */
const told: Story = {
  ...anew('what goes another way'),
  alone: MEASURED_APART,
  more: filled,
  async tell(twin) {
    const { delete: remove, get, patch, town } = twin;
    const { channels, garden, nick, olga, stan } = town;
    const look = async () => {
      await get(stan, '/admin/storage');
      await get(stan, '/admin/storage/items?category=avatar');
    };
    await look();
    await patch(nick, '/users/@me', { avatarUrl: null, bannerUrl: null });
    await look();
    await patch(olga, `/guilds/${garden}`, { iconUrl: null });
    await look();
    const { json } = await get(olga, `/guilds/${garden}/emojis`);
    const emojis = (json as { emojis: Array<{ id: string }> }).emojis;
    for (const { id } of emojis) await remove(olga, `/guilds/${garden}/emojis/${id}`);
    await look();
    await remove(olga, `/channels/${channels.busy}`);
    await remove(stan, `/admin/users/${town.nora.id}`);
    await look();
    await get(stan, '/admin/storage/items?category=unused');
    await get(stan, '/admin/storage/weights?of=users');
  },
};

const PHOTO = png(300, 200, scene);

/** As long as a name can be on a disk. */
const LONGEST = `${'x'.repeat(250)}.png`;

const smaller: Story = {
  ...anew('a picture made smaller'),
  alone: MEASURED_APART,
  more(world, town) {
    const { put, send } = filesOf(world);
    const { bea, channels, dms, events, garden, hook, mona, nick, nora, olga, pete } = town;
    const set = (table: string, column: string, url: string, id: string) => void (world.tables.get(table)!.find((row) => row.id === id)![column] = url);
    const sent = send(channels.general, nick, 'photo.png', PHOTO);
    // All who show it get the new address. Not those who only know its number.
    set('users', 'avatar_url', sent.url, pete.id);
    set('users', 'banner_url', `/cdn/${sent.id}/photo.png`, bea.id);
    set('guilds', 'icon_url', sent.url, garden);
    set('scheduled_events', 'image_url', `${sent.url}?x`, events.walk);
    set('webhooks', 'avatar_url', sent.url, hook);
    set('channels', 'dm_icon_url', sent.url, dms.group);
    for (const more of [{}, {}, { deleted_at: world.at(-1000) }]) world.message(channels.general, null, 'news', { webhook_id: hook, author_override_name: 'News', author_override_avatar: sent.url, ...more });
    send(channels.general, nora, 'old one.PNG', PHOTO, { keyless: true });
    send(channels.general, nora, 'é "🌷" 100%_.a.jpeg', PHOTO);
    send(channels.general, olga, 'wide.png', png(2400, 100, scene));
    send(channels.general, olga, 'high.png', png(40, 2000, scene));
    send(channels.general, olga, 'same.webp', PHOTO);
    send(dms.shy, nick, 'direct.png', PHOTO, { deleted: true });
    // Sent by a program of somebody's own, which has made the small one too.
    const little = put('little.png', PHOTO);
    const { message } = send(channels.general, nora, 'large.png', PHOTO, { row: { thumbnail_url: little.url } });
    world.attachment(message, 'little.png', { id: little.id, url: little.url, size: PHOTO.length, is_thumbnail: true });
    put(LONGEST, PHOTO);
    put('at once.png', PHOTO);
    put('late.png', PHOTO);
    put('sideways.jpg', fixture('sideways.jpg'));
    put('print.jpg', fixture('print-wide.jpg'));
    put('small already.webp', fixture('flat.webp'));
    put('see-through.webp', fixture('see-through.webp'));
    put('tiny.png', png(1, 1));
    put('broken.png', PHOTO.subarray(0, 900));
    put('text.png', Buffer.from('no picture'));
    put('empty.png', 0);
    for (const name of ['film.mp4', 'moves.gif', 'vector.svg', 'no dot', 'dot.']) put(name, PHOTO);
    put('png', PHOTO);
    set('users', 'banner_url', put('mine.png', PHOTO).url, mona.id);
    const two = world.id();
    ids.get(world)!.set('two', two);
    for (const name of ['b.png', 'a.png', '.0.png', `${KEY}/a.png`]) world.stored(`${two}/${name}`, PHOTO);
    const half = world.id();
    ids.get(world)!.set('half', half);
    world.stored(`${half}/${KEY}/.a.png`, PHOTO);
  },
  async tell(twin) {
    const { atOnce, databaseRefuses, get, holds, post, stores, town: { stan }, waits, world } = twin;
    const make = (name: string) => post(stan, `/admin/storage/items/${idOf(twin, name)}/compress`);
    // Before anything is measured.
    await make('photo.png');
    await get(stan, '/admin/storage/items');
    for (const name of ['photo.png', 'little.png', LONGEST, 'old one.PNG', 'é "🌷" 100%_.a.jpeg', 'wide.png', 'high.png', 'same.webp', 'direct.png', 'sideways.jpg', 'print.jpg', 'small already.webp', 'see-through.webp', 'tiny.png', 'broken.png', 'text.png', 'empty.png', 'film.mp4', 'moves.gif', 'vector.svg', 'no dot', 'dot.', 'png', 'two', 'half']) {
      await make(name);
    }
    await get(stan, '/admin/storage/items');
    await make('two');
    await atOnce(4, stan, 'POST', `/admin/storage/items/${idOf(twin, 'at once.png')}/compress`);
    // Somebody has one for themselves that long, and puts another in its place.
    const late = idOf(twin, 'late.png');
    const goOn = await holds(`SELECT pg_advisory_xact_lock(hashtextextended('cdnfile:${late}', 0))`);
    const made = make('late.png');
    await waits();
    await stores({ path: `${late}/${KEY}/late.png`, is: png(600, 400, scene), ago: 0 });
    await goOn();
    await made;
    await databaseRefuses('UPDATE ON users');
    await make('mine.png');
    await databaseRefuses(null);
    await get(stan, '/admin/storage/items?q=mine');
    await make('mine.png');
    await get(stan, '/admin/storage/items?sort=smallest');
    await post(stan, `/admin/storage/items/${world.id()}/compress`);
    await post(stan, `/admin/storage/items/${idOf(twin, 'tiny.png')}/compress`, undefined, { shaken: true });
  },
};

/** Nobody has put the program there that makes pictures smaller. */
const unable: Story = {
  ...anew('without zk-media', { ZK_MEDIA: '/nowhere/zk-media' }),
  more(world) {
    const { put } = filesOf(world);
    for (const name of ['a.png', 'a.gif']) put(name, PHOTO);
  },
  async tell(twin) {
    for (const name of ['a.png', 'a.gif']) await twin.post(twin.town.stan, `/admin/storage/items/${idOf(twin, name)}/compress`);
  },
};

/** That don't wait for the disk, or do something with it. */
const REST = [['GET', '/weights?of=servers'], ['POST', '/measure'], ['POST', '/gc'], ['DELETE', '/items/123456789012345678'], ['POST', '/items/123456789012345678/compress']] as const;
const lost: Story = {
  ...anew('when the disk is gone'),
  alone: MEASURED_APART,
  async tell(twin) {
    await twin.loseUploads();
    for (const [method, path] of [['GET', ''], ['GET', '/items'], ...REST, ['GET', '']] as const) await twin.call(twin.town.stan, method, `/admin/storage${path}`);
  },
};
const unreadable: Story = {
  ...anew('when it cannot be read'),
  alone: MEASURED_APART,
  async tell(twin) {
    await twin.loseUploads({ isFile: true });
    for (const [method, path] of REST) await twin.call(twin.town.stan, method, `/admin/storage${path}`);
    // For a while nobody tries again by themselves.
    await twin.loseUploads();
    for (const path of ['/weights?of=users', '', '/weights?of=users']) await twin.get(twin.town.stan, `/admin/storage${path}`);
  },
};

export default [door, files, weights, many, underWay, deleting, swept, told, smaller, unable, lost, unreadable];
