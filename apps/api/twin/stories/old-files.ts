/** What the server does with stored files by itself (src/jobs.ts). */
import { fixture, gif, png, scene } from '../../test/helpers/pictures';
import { form } from '../form';
import type { Row } from '../side';
import type { Story } from '../twin';
import { KEY, type World } from '../world';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Nothing can make a picture of this smaller. */
const noise = (x: number, y: number): [number, number, number] => {
  const n = Math.imul(Math.imul(x + 1, 7919) ^ (y * 104729), 2654435761);
  return [n & 255, (n >>> 8) & 255, (n >>> 16) & 255];
};

const row = (w: World, table: string, id: string): Row => w.tables.get(table)!.find((one) => one.id === id)!;

/** A file in a message, and what it is in the database. */
function sent(w: World, message: string, name: string, is: string | Buffer, more: Row = {}): Row {
  const id = w.id();
  w.stored(`${id}/${KEY}/${name}`, is, 2 * HOUR);
  w.attachment(message, name, { id, url: `/cdn/${id}/${KEY}/${encodeURIComponent(name)}`, size: is.length, ...more });
  return row(w, 'attachments', id);
}

const unused: Story = {
  name: 'tidying up: files that nothing shows',
  more(w, { nick, channels }) {
    // More than go in one step.
    for (let n = 0; n < 53; n++) w.stored(`${w.id()}/${n % 3 ? `${KEY}/` : ''}lost${n}.png`, 'lost', 61 * MINUTE);
    w.stored(`${w.id()}/${KEY}/new.png`, 'new', 59 * MINUTE);
    w.stored(`${w.id()}/`, '', DAY);
    // Older than all there is.
    w.stored(`${w.id(-400 * DAY)}/${KEY}/older.png`, 'of another database', DAY);
    w.stored('somebody/else.txt', 'not ours', DAY);
    sent(w, w.message(channels.general, nick, 'with a file'), 'sent.png', 'sent');
    sent(w, w.message(channels.general, nick, 'taken back', { deleted_at: w.at(-HOUR) }), 'back.png', 'taken back');
    row(w, 'users', nick.id).avatar_url = w.stored(`${w.id()}/${KEY}/me.png`, 'me', DAY);
  },
  async tell({ job, whileLocked, world }) {
    const one = world.files.find(({ path }) => path.endsWith('lost1.png'))!.path;
    await whileLocked(one.slice(0, one.lastIndexOf('/')), () => job('unused-files'));
    await job('unused-files');
    await job('unused-files');
  },
};

/** What was sent so many days ago, with a smaller picture and without one. `first`:
 *  so many that nothing can be done about come first. */
const longAgo = (name: string, settings?: Record<string, string>, first = 0): Story => ({
  name: `tidying up: files from long ago${name}`,
  settings,
  more(w, { nick, nora, channels, dms }) {
    const on = (days: number, more: Row = {}, channel = channels.general) => w.message(channel, nick, `${days} days ago`, { created_at: w.at(-days * DAY), ...more });
    const small = (message: string, more: Row = {}) => sent(w, message, 'thumb.webp', 'small', { is_thumbnail: true, ...more }).url;
    const both = (message: string, name = 'large.jpg', more: Row = {}) => {
      sent(w, message, name, 'large', { thumbnail_url: small(message), ...more });
      sent(w, message, `only-${name}`, 'the only copy', more);
    };
    for (const days of [91, 89, 31, 29]) both(on(days));
    both(on(400, {}, dms.open), 'p.jpg.zke', { content_type: 'application/octet-stream' });
    both(on(400, { pinned: true }), 'pinned.jpg');
    both(on(400, { deleted_at: w.at(-HOUR) }), 'back.jpg');
    both(on(400), 'gone.jpg', { blob_expired_at: w.at(-DAY) });

    // There is an address, but nothing is at it.
    const message = on(300);
    for (const thumbnail_url of [`/cdn/${w.id()}/${KEY}/thumb.webp`, '/cdn/x/thumb.webp', '/cdn/99999999999999999999/thumb.webp', 'https://example.test/a.png', '', small(message, { blob_expired_at: w.at(-DAY) })]) {
      sent(w, message, 'without.jpg', 'large', { thumbnail_url });
    }
    // That of another message does as well, and one without a key.
    sent(w, message, 'passed-on.jpg', 'large', { thumbnail_url: small(on(5)) });
    const old = w.attachment(message, 'thumb.webp', { is_thumbnail: true });
    sent(w, message, 'older.jpg', 'large', { thumbnail_url: `/cdn/${old}/thumb.webp` });
    // Nothing lies there any more.
    w.attachment(message, 'missing.jpg', { thumbnail_url: small(message) });
    // More than go in one step.
    const many = w.message(channels.general, nora, 'many', { created_at: w.at(-200 * DAY) });
    for (let n = 0; n < 55; n++) sent(w, many, `${n}.jpg`, 'large', { thumbnail_url: small(many) });
  },
  async tell({ job, get, change, whileLocked, world, town: { nick, channels, dms } }) {
    const old = world.tables.get('messages')!.find(({ content }) => content === '91 days ago')!.id;
    const small = world.tables.get('attachments')!.find(({ message_id, is_thumbnail }) => message_id === old && is_thumbnail)!.url;
    // With the last of a thousand there is something to do, and with the first after it.
    await change(`INSERT INTO attachments (id, message_id, filename, content_type, size, url, created_at, thumbnail_url)
      SELECT ${world.number * 10_000} + n, ${old}, 'a.zip', 'application/zip', 5, '/cdn/' || ${world.number * 10_000} + n || '/a.zip', '${world.at(-HOUR)}', CASE WHEN n % 1000 < 2 THEN '${small}' END FROM generate_series(1, ${first}) n`);
    const one = world.files.find(({ path }) => path.endsWith('/7.jpg'))!.path;
    await whileLocked(one.slice(0, one.lastIndexOf('/')), () => job('old-files'));
    await job('old-files');
    for (const channel of [channels.general, dms.open]) await get(nick, `/channels/${channel}/messages?limit=100`);
    await get(null, `/cdn/${one}`);
    await job('old-files');
  },
});

/** Each with what its row says: of that size or more it is worth the work. */
const LARGE = 100_000;

const smaller: Story = {
  name: 'tidying up: pictures written once more',
  settings: { IMAGE_COMPRESS_QUALITY: '60' },
  more(w, { nick, channels }) {
    const message = w.message(channels.general, nick, 'pictures');
    const old = (name: string, is: string | Buffer, more: Row = {}, days = 8) => sent(w, message, name, is, { content_type: 'image/jpeg', created_at: w.at(-days * DAY), ...more });
    const photo = fixture('sideways.jpg');
    old('photo.jpg', photo, { size: LARGE });
    old('drawn.png', png(700, 500, scene), { content_type: 'image/png' });
    old('ü 😀 "1".webp', fixture('see-through.webp'), { content_type: 'image/webp', size: LARGE });
    old('print.jpg', fixture('print.jpg'), { size: LARGE });
    old('lossless.webp', fixture('lossless.webp'), { content_type: 'image/webp', size: LARGE });
    old('just-large.jpg', photo, { size: 64 * 1024 });
    old('just-small.jpg', photo, { size: 64 * 1024 - 1 });
    // Its row is wrong, and it can't get as small as that.
    old('wrong.png', png(300, 200, noise), { content_type: 'image/png', size: 64 * 1024 });
    for (const content_type of ['image/gif', 'IMAGE/JPEG', 'image/avif', 'video/mp4', 'application/octet-stream']) old('another.jpg', photo, { content_type, size: LARGE });
    old('moves.webp', gif(200, 100, 5), { content_type: 'image/webp' });
    old('half.png', png(700, 500, scene).subarray(0, 90_000), { content_type: 'image/png' });
    old('text.jpg', 'x'.repeat(LARGE));
    old('yesterday.jpg', photo, { size: LARGE }, 6);
    old('done.jpg', photo, { size: LARGE, compressed_at: w.at(-DAY) });
    old('expired.jpg', photo, { size: LARGE, blob_expired_at: w.at(-DAY) });
    // From before there were keys, and one that is gone.
    const keyless = w.id();
    w.stored(`${keyless}/older.jpg`, photo, 2 * HOUR);
    for (const id of [keyless, w.id()]) w.attachment(message, 'older.jpg', { id, content_type: 'image/jpeg', size: LARGE, created_at: w.at(-9 * DAY) });
    // Somebody is giving this one a key, or had begun to.
    const moving = w.id();
    w.stored(`${moving}/${KEY}/moving.jpg`, photo, 2 * HOUR);
    w.attachment(message, 'moving.jpg', { id: moving, content_type: 'image/jpeg', size: LARGE, created_at: w.at(-9 * DAY) });
  },
  async tell({ job, get, change, whileLocked, world, town: { nick, channels } }) {
    const all = world.files.map(({ path }) => path).filter((path) => /\.(jpg|png|webp)$/.test(path));
    const see = async () => {
      for (const path of all) await get(null, `/cdn/${path.split('/').map(encodeURIComponent).join('/')}`);
      await get(nick, `/channels/${channels.general}/messages?limit=5`);
    };
    const locked = all.find((path) => path.endsWith('just-large.jpg'))!;
    await whileLocked(locked.slice(0, locked.lastIndexOf('/')), () => job('compress-pictures'));
    await see();
    await job('compress-pictures');
    // As many as go at once are older, so a photo has to wait for its turn. Of
    // the oldest there is only a smaller picture left.
    for (const [days, expired] of [[300, 'NULL'], [310, 'now()']] as const) await change(`INSERT INTO attachments (id, message_id, filename, content_type, size, url, created_at, blob_expired_at)
      SELECT ${world.id()} + n, message_id, 'a.zip', 'application/zip', ${LARGE}, 'x', '${world.at(-days * DAY)}', ${expired} FROM attachments, generate_series(1, 50) n WHERE filename = 'done.jpg' AND message_id = (SELECT max(message_id) FROM attachments WHERE filename = 'done.jpg')`);
    await change(`UPDATE attachments SET created_at = '${world.at(-10 * DAY)}' WHERE filename = 'yesterday.jpg'`);
    for (let n = 0; n < 2; n++) {
      await job('compress-pictures');
      await see();
    }
  },
};

const fitted: Story = {
  name: 'tidying up: pictures from before they were fitted',
  more(w, { nick, nora, olga, mona, bea, garden, meadow, lost, channels }) {
    const scenery = png(1300, 900, scene);
    const have = (table: string, id: string, column: string, name: string, is: string | Buffer, key = `${KEY}/`): string => {
      const file = w.id();
      w.stored(`${file}/${key}${name}`, is, 3 * HOUR);
      return (row(w, table, id)[column] = `/cdn/${file}/${key}${encodeURIComponent(name)}`) as string;
    };
    have('users', nick.id, 'avatar_url', 'me at the beach.png', scenery);
    have('users', nick.id, 'banner_url', 'banner.gif', gif(200, 100, 5), '');
    have('guilds', garden, 'icon_url', 'icon.png', png(1900, 1400, scene));
    have('guilds', garden, 'banner_url', 'wide.jpg', fixture('sideways.jpg'));
    have('guilds', lost, 'icon_url', 'of-a-deleted-one.png', png(600, 600, scene));
    // These stay as they are: damaged, no picture, not there, in a message, elsewhere.
    have('users', nora.id, 'avatar_url', 'half.png', scenery.subarray(0, 5000));
    have('users', nora.id, 'banner_url', 'words.png', 'not a picture');
    row(w, 'users', olga.id).avatar_url = `/cdn/${w.id()}/${KEY}/missing.png`;
    row(w, 'users', olga.id).banner_url = sent(w, w.message(channels.general, olga, 'look'), 'mine.png', scenery).url;
    const other = w.id();
    w.stored(`${other}/${KEY}/other.png`, scenery, 3 * HOUR);
    row(w, 'users', mona.id).avatar_url = `/cdn/${other}/..%2F${other}%2F${KEY}%2Fother.png`;
    row(w, 'users', mona.id).banner_url = '/cdn/99999999999999999999999999/a.png';
    row(w, 'guilds', meadow).icon_url = `/cdn/${other}/${KEY}/`;
    have('users', bea.id, 'avatar_url', 'later.png', png(600, 400, scene));
  },
  async tell({ job, get, change, meanwhile, world, town: { nick, nora, olga, bea, garden, meadow } }) {
    const since = (id: string | null) => change(`INSERT INTO instance_settings (key, value) VALUES ('pictures.fitted_since', ${id && `'${id}'`}) ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
    const see = async () => {
      for (const who of [nick, nora, olga, bea]) await get(who, '/users/@me');
      for (const guild of [garden, meadow]) await get(olga, `/guilds/${guild}`);
    };
    // Somebody else changes each of them at the same moment.
    await since(world.id());
    await meanwhile('UPDATE ON users', 'RETURN NULL', () => job('fit-old-pictures'));
    await see();
    // One came later than that.
    await since(row(world, 'users', bea.id).avatar_url!.toString().split('/')[2]!);
    await job('fit-old-pictures');
    await see();
    await change("DELETE FROM instance_settings WHERE key = 'pictures.fitted_since'");
    await job('fit-old-pictures');
    await see();
    // The old ones stay for a while, also if nothing shows them.
    await job('unused-files');
    await job('fit-old-pictures');
    // As somebody has it who has looked at the settings.
    await since(null);
    await job('fit-old-pictures');
  },
};

/** From before there were keys. Once it is done both wait for new ones only, and so
 *  the servers start anew for it: Node would do it by itself after half a minute. */
const guessable: Story = {
  name: 'tidying up: addresses that could be guessed',
  settings: { ATTACHMENT_RETENTION_DAYS: '90' },
  more(w, { nick, nora, channels, dms }) {
    row(w, 'users', nora.id).avatar_url = w.stored(`${w.id()}/me.png`, 'me', DAY);
    const old = (message: string, name: string, more: Row = {}, lies = [name]) => {
      const id = w.attachment(message, name, { url: '', ...more });
      for (const path of lies) w.stored(`${id}/${path}`, `${name} at ${path}`, DAY);
      return Object.assign(row(w, 'attachments', id), { url: more.url ?? `/cdn/${id}/${encodeURIComponent(name)}` });
    };
    const message = w.message(channels.general, nick, 'from before');
    old(message, 'locked.png');
    const small = old(message, 'thumb.webp', { is_thumbnail: true });
    const large = old(message, 'ü 😀 "1".png', { thumbnail_url: small.url }, ['ü 😀 "1".png', '.ü.tmp', 'a/else.png']);
    old(message, 'only-a-row.png', { thumbnail_url: small.url });
    old(message, 'A'.repeat(22));
    sent(w, message, 'has-one.png', 'has one', { thumbnail_url: small.url });
    old(message, 'of-another.png', { url: large.url });
    old(message, 'far.png', { url: 'https://example.test/cdn/1/far.png' });
    // Two that were begun: once the file had been moved, and once it hadn't.
    old(message, 'begun.png', {}, [`${KEY}/begun.png`, `${KEY.toLowerCase()}/x.png`]);
    old(message, 'hardly-begun.png', {}, ['hardly-begun.png', `${KEY}/`]);
    old(w.message(dms.open, nora, ''), 'p.jpg.zke', { content_type: 'application/octet-stream' });
    // It goes with whatever was passed on.
    const passed = (more: Row[]) => w.message(channels.general, nora, '', { forwarded_from_message_id: message, forwarded_attachments: more });
    passed([{ id: large.id, url: large.url, thumbnailUrl: small.url, filename: 'ü 😀 "1".png', contentType: null, size: 5 }, { id: '1', url: `${large.url}x`, filename: 'x', contentType: null, size: 5 }]);
    passed([{ id: small.id, url: small.url, filename: 'thumb.webp', contentType: null, size: 5 }]);
  },
  async tell({ job, get, change, whileLocked, world, town: { nick, channels, dms } }) {
    const all = world.tables.get('attachments')!;
    const locked = all.find(({ filename }) => filename === 'locked.png')!;
    await change(`UPDATE instance_settings SET value = '${world.number * 10_000}' WHERE key = 'cdn.attachment_rekey_v1.covered_below'`);
    // More than are looked at in one step, and with most of them there is nothing to do.
    await change(`INSERT INTO attachments (id, message_id, filename, content_type, size, url)
      SELECT ${world.number * 10_000} + n, ${locked.message_id}, 'a.zip', 'application/zip', 5, '/cdn/' || CASE WHEN n >= 300 THEN ${world.number * 10_000} + n ELSE 1 END || '/a.zip' FROM generate_series(0, 303) n`);
    await whileLocked(String(locked.id), () => job('old-links'));
    const see = async () => {
      const { json } = await get(nick, `/channels/${channels.general}/messages?limit=3`);
      const { messages } = json as { messages: Array<{ attachments: Array<{ url: string }> }> };
      const now = messages.flatMap(({ attachments }) => attachments.map(({ url }) => url)).filter((url) => url.startsWith('/') && !url.endsWith('.zip'));
      for (const url of new Set([...now, ...all.filter(({ message_id }) => message_id === locked.message_id).map(({ url }) => String(url))])) if (url.startsWith('/')) await get(null, url);
      await get(nick, `/channels/${dms.open}/messages?limit=1`);
    };
    await see();
    await job('old-links');
    await see();
    await job('old-links');
  },
};

/** Of what they find there, nothing may be changed that would be wrong once it is back. */
const away: Story = {
  name: 'tidying up: the folder for uploads is not there',
  more(w, { nick, channels }) {
    const message = w.message(channels.general, nick, 'from before', { created_at: w.at(-100 * DAY) });
    const old = (name: string, more: Row = {}) => sent(w, message, name, png(700, 500, scene), { size: LARGE, created_at: w.at(-100 * DAY), ...more });
    const guessable = old('guessable.png');
    guessable.url = `/cdn/${guessable.id}/guessable.png`;
    old('large.png', { thumbnail_url: old('thumb.webp', { is_thumbnail: true }).url });
    row(w, 'users', nick.id).avatar_url = w.stored(`${w.id()}/${KEY}/me.png`, png(700, 500, scene), DAY);
  },
  async tell(twin) {
    const { job, get, post, change, world, town: { nick, channels } } = twin;
    await change(`UPDATE instance_settings SET value = '0' WHERE key = 'cdn.attachment_rekey_v1.covered_below'`);
    await change(`INSERT INTO instance_settings (key, value) VALUES ('pictures.fitted_since', '${world.id()}') ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
    await twin.loseUploads();
    for (const name of ['old-links', 'unused-files', 'fit-old-pictures', 'compress-pictures', 'old-files']) await job(name);
    // Then there is one again, but not with what was in it.
    await post(nick, `/channels/${channels.general}/messages`, undefined, form({ name: 'files[0]', file: 'a.txt', type: 'text/plain', is: 'new' }));
    await job('old-links');
    await get(nick, `/channels/${channels.general}/messages?limit=2`);
    await get(nick, '/users/@me');
  },
};

export default [
  unused,
  guessable,
  away,
  longAgo(': the only copies as well', { ATTACHMENT_RETENTION_REAP_UNTHUMBED: 'true', ATTACHMENT_RETENTION_DAYS: '30' }),
  longAgo(': only said', { ATTACHMENT_RETENTION_DRY_RUN: 'yes' }),
  // The last one: whatever it leaves there the others would find, too.
  longAgo('', undefined, 1100),
  smaller,
  fitted,
];
