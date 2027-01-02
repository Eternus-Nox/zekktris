/** Pictures: of people and servers, emojis, stickers, those of events. */
import { fixture, gif, png, scene } from '../../test/helpers/pictures';
import { BOUNDARY, FORM, form, written, type Part } from '../form';
import type { Options, Story } from '../twin';
import { KEY, type Person, type Town, type World } from '../world';
import { clerk, everyone, made } from './small-changes-of-servers';

export const MB = 1024 * 1024;
const small = png(20, 30, scene);
const PNG = 'image/png';

const row = (world: World, table: string, id: string) => world.tables.get(table)!.find((one) => one.id === id)!;
const picture = (is: Buffer | string = small, file = 'a.png', type: string | undefined = PNG): Options => form({ name: 'file', file, type, is });
/** The smallest there is, for what isn't about the picture. */
export const DOT = 'GIF89a\x01\0\x01\0\0\0\0;';
/** Refused for this alone, so it shows what is looked at first. */
const broken: Options = { headers: FORM, raw: Buffer.from('x') };
/** Says nothing of its size. */
const inChunks = ({ headers, raw }: Options): Options => ({
  headers,
  upload: {
    length: null,
    async *parts() {
      for (let at = 0; at < raw!.length; at += MB) yield raw!.subarray(at, at + MB);
    },
  },
});
/** With so many bytes behind its end, where no reader looks. */
export const longer = (file: Buffer, bytes: number) => Buffer.concat([file, Buffer.alloc(bytes)]);
/** Says it is of another size. */
export function claims(file: Buffer, width: number, height: number): Buffer {
  const other = Buffer.from(file);
  if (file[0] === 0x47) {
    other.writeUInt16LE(width, 6);
    other.writeUInt16LE(height, 8);
  } else {
    other.writeUInt32BE(width, 16);
    other.writeUInt32BE(height, 20);
  }
  return other;
}

/** The first frame of a GIF is larger than the whole. */
export function overflowing(file: Buffer, width: number, height: number): Buffer {
  const other = Buffer.from(file);
  const frame = other.indexOf(Buffer.from([0x21, 0xf9])) + 8;
  other.writeUInt16LE(width, frame + 5);
  other.writeUInt16LE(height, frame + 7);
  return other;
}
export const TIFF = Buffer.from('II*\0\x08\0\0\0\x02\0\0\x01\x03\0\x01\0\0\0\x14\0\0\0\x01\x01\x03\0\x01\0\0\0\x1e\0\0\0\0\0\0\0', 'latin1');

/** What people have on their phones, and what others make up. */
export const FILES: Array<[name: string, file: Buffer]> = [
  ['large.png', png(1300, 900, scene)],
  ['see-through.png', png(700, 200, (x, y) => [x & 255, y & 255, 7, x & 128 ? 255 : 90])],
  ['wide.png', png(3000, 20, scene)],
  ['dot.png', png(1, 1)],
  ['flat.jpg', fixture('flat.jpg')],
  ['sideways.jpg', fixture('sideways.jpg')],
  // In colours for print: these are kept as they come.
  ['print.jpg', fixture('print.jpg')],
  ['print-wide.jpg', fixture('print-wide.jpg')],
  ['flat.webp', fixture('flat.webp')],
  ['lossless.webp', fixture('lossless.webp')],
  ['see-through.webp', fixture('see-through.webp')],
  ['one.gif', gif(300, 100, 1)],
  ['moving.gif', gif(640, 480, 5)],
  ['tiny.gif', gif(2, 2, 2)],
  // Another format would only make it larger.
  ['checks.png', png(256, 256, (x, y) => ((x + y) % 2 ? [0, 0, 0] : [255, 255, 255]))],
  // Little to send, much to draw.
  ['endless.gif', claims(gif(4, 4, 1200), 1200, 1200)],
  ['huge.png', claims(png(1, 1), 20_000, 20_000)],
  ['almost.png', claims(png(1, 1), 10_000, 10_000)],
  ['none.png', claims(png(1, 1), 0, 5)],
  ['cut.png', png(400, 300, scene).subarray(0, 900)],
  ['cut.jpg', fixture('flat.jpg').subarray(0, 700)],
  ['cut.gif', gif(30, 20, 9).subarray(0, 900)],
  ['start.png', small.subarray(0, 20)],
  ['photo.heic', Buffer.from('\0\0\0\x18ftypheic\0\0\0\0mif1heic\0\0\0\x14ispe\0\0\0\0\0\0\x0f\xc0\0\0\x0b\xd0', 'latin1')],
  ['old.bmp', Buffer.concat([Buffer.from('BM'), Buffer.alloc(16), Buffer.from([20, 0, 0, 0, 30, 0, 0, 0]), Buffer.alloc(40)])],
  // Whatever it is called, and wherever it says so.
  ['huge.bin', claims(png(1, 1), 20_000, 20_000)],
  ['frame.gif', overflowing(gif(4, 4, 2), 20_000, 20_000)],
  ['frame', overflowing(gif(4, 4, 2), 60_000, 1_000)],
  ['frame-fits.gif', overflowing(gif(4, 4, 2), 40, 30)],
  ['scan.tiff', TIFF],
  ['scan.png', TIFF],
  ['drawn.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>')],
  ['short.png', Buffer.from('short')],
  ['empty.png', Buffer.alloc(0)],
];

const forms: Story = {
  name: 'pictures: forms of every kind',
  async tell({ post, town }) {
    const to = `/guilds/${town.garden}/event-image-uploads`;
    const send = (options: Options) => post(town.olga, to, undefined, options);
    const utf8 = (text: string) => Buffer.from(text).toString('latin1');
    const file = 'Content-Disposition: form-data; name="file"';
    const type = 'Content-Type: image/png';
    // What the file is called.
    for (const name of [
      'filename="a.bin"', `filename="${utf8('ü😀 é.bin')}"`, 'filename="\xfc.bin"', 'filename="a%22b%0D%0A%41%0a.bin"', 'filename="a\\"b.bin"', 'filename="a\\b/c.bin"', 'filename=a b.bin', 'filename=a.bin',
      `filename="x.bin"; filename*=UTF-8''%C3%BC.bin`, `filename*=UTF-8''%C3%BC%2Fa.bin; filename="x.bin"`, "filename*=utf-8'en'x.bin", "filename*=UTF-8''x.bin; name=file", "filename*=latin1''x.bin", 'filename*=UTF-8', "filename*=UTF-8''%C3", 'filename=""', 'filename=',
      'filename="a.bin"; filename="b.bin"', 'filename = "a.bin"', 'filename="a.bin" ', 'filename="a.bin";', 'filename="a.bin";;x="y"', 'filename="a.bin"b', 'filename="a', 'FileName="a.bin"', 'filename=".."', 'filename="..."', 'filename=".a.bin"', 'filename=" a.bin "', 'filename="/"', 'filename="a/"',
      `filename="${'x'.repeat(300)}.png"`, `filename="${utf8('🌷'.repeat(130))}.bin"`, `filename="${utf8('é'.repeat(90))}.bin"`, 'filename="a<b>:c|d?*.bin"', 'filename="a\x01\x02b\x7f.bin"', 'filename="a\tb.bin"', `filename="${utf8('\u00a0a\u3000\ufeff')}"`, `filename="${utf8("a!'()*~&+=%.bin")}"`, 'filename="%2F.bin"', 'filename="a.PNG"', 'filename="a.webp.bin"',
    ]) await send(written([`${file}; ${name}\r\n${type}`, DOT]));
    // The name of the field, and other lines above the file.
    for (const lines of [
      'Content-Disposition: form-data; name=file; filename="a.bin"', 'content-disposition:form-data;name=file;filename=a.bin', 'Content-Disposition: FORM-DATA; NAME="file"; filename="a.bin"', 'Content-Disposition: form-data; filename="a.bin"', 'Content-Disposition: attachment; name="file"; filename="a.bin"',
      'Content-Disposition: form-data; name="File"; filename="a.bin"', 'Content-Disposition: form-data; name="file[]"; filename="a.bin"', 'Content-Disposition: form-data; name=file[]; filename="a.bin"', 'Content-Disposition: form-data; name=files[0]; filename=a.bin', "Content-Disposition: form-data; name*=UTF-8''file; filename=a.bin",
      'Content-Disposition: form-data; name=file; filename=a (1).bin', 'Content-Disposition: form-data; name=file; filename=a (1).bin ; x=y', 'Content-Disposition : form-data; name=file; filename=(1).bin', `X-Name: "\r\n${file}; filename="a.bin"`, `${file}; filename="a.bin"\r\n${file}`, `${file}; filename="a.bin"\r\nX: y\nZ: 1`, `${file}; filename="a.bin"\r\n: y`, `${file}; filename="a.bin"\r\nX`,
      `${file}; filename="a.bin"\r\n${'X: y\r\n'.repeat(50)}X: y`, `${file}; filename=a (2).bin; x="; name=y"`, `${file}; filename=a (2).bin; x="y`, `X-Other: name=x (1); name=y (2)\r\n${file}; filename=a (2).bin`,
    ]) await send(written([lines.includes('Content-Type') ? lines : `${type}\r\n${lines}`, DOT]));
    // What it says it is.
    for (const what of ['', '\r\nContent-Type: image/jpeg', '\r\nContent-Type:IMAGE/PNG  ', '\r\nContent-Type: IMAGE/PNG; Charset=X', '\r\nContent-Type: image/jpg', '\r\nContent-Type: image/\xe9', '\r\nContent-Type: image/\tpng', '\r\nContent-Type:', '\r\nContent-Type: a/b\r\nContent-Type: image/gif', '\r\nContent-Type: image/svg+xml', '\r\nContent-Type: image/webp']) {
      for (const name of ['a.bin', 'a.png', 'a.txt']) await send(written([`${file}; filename="${name}"${what}`, DOT]));
    }
    // Several, and none.
    const [one, other] = [{ name: 'file', file: 'a.bin', type: PNG, is: DOT }, { name: 'file', file: 'b.bin', type: PNG, is: `${DOT}yz` }];
    const lists: Part[][] = [[], [one, other], [one, { name: 'file', is: 'x' }], [{ name: 'file', is: 'x' }, one], [{ name: 'other', is: 'x' }, one, { name: 'other', file: 'c.bin', type: PNG, is: `${DOT}z` }], [{ name: 'file', is: 'x' }], [{ name: 'other', file: 'c.bin', type: PNG, is: `${DOT}z` }]];
    for (const parts of lists) await send(form(...parts));
    // The body as a whole.
    const { raw, headers } = form(one);
    const whole = raw!.toString('latin1');
    const end = `--${BOUNDARY}--\r\n`;
    for (const text of [
      '', ' ', 'x', end, `x\r\n${end}`, `--${BOUNDARY}`, `--${BOUNDARY}\r\n`, `--${BOUNDARY}\r\n\r\nx\r\n${end}`, `before${whole}after`, `before\r\n${whole}after`, whole.slice(0, -2), whole.slice(0, -4), whole.slice(0, -5), whole.slice(0, -20), whole.slice(0, 60), whole.replaceAll('\r\n', '\n'), whole.replace(`\r\n\r\n${DOT}\r\n`, '\r\n\r\n\r\n'),
      whole.replace(`\r\n\r\n${DOT}\r\n`, '\r\n\r\n'), whole.replace(`${DOT}\r\n--`, `${DOT}${BOUNDARY}y\r\n--`), whole.replace(`${DOT}\r\n--`, `${DOT}\r\n--${BOUNDARY}y\r\n--`), whole.replace(`${DOT}\r\n--`, `${DOT}\r\n--\r\n--`), whole.replace(`${BOUNDARY}\r\n`, `${BOUNDARY} \r\n`), whole.replace(`--${BOUNDARY}`, `x--${BOUNDARY}`), `${whole}${whole}`,
    ]) await send({ headers, raw: Buffer.from(text, 'latin1') });
    // And how it is announced.
    const of = (boundary: string) => Buffer.from(whole.replaceAll(BOUNDARY, boundary), 'latin1');
    for (const [announced, body] of [
      [`multipart/form-data; boundary="${BOUNDARY}"`, raw!], [`multipart/form-data;boundary=${BOUNDARY};charset=utf-8`, raw!], [`multipart/form-data; charset=utf-8; BOUNDARY=${BOUNDARY}`, raw!], [`Multipart/Form-Data; boundary=${BOUNDARY}`, raw!], [`multipart/form-data ; boundary=${BOUNDARY}`, raw!], [`multipart/form-data; boundary=${BOUNDARY}; boundary=x`, raw!],
      ['multipart/form-data', raw!], ['multipart/form-data; boundary=', raw!], ['multipart/form-data; boundary=""', raw!], ['multipart/form-data; boundary=other', raw!], [`multipart/form-data; boundary = ${BOUNDARY}`, raw!], [`multipart/form-database; boundary=${BOUNDARY}`, raw!], [`multipart/mixed; boundary=${BOUNDARY}`, raw!], ['application/json', raw!], ['', raw!],
      ['multipart/form-data; boundary=a', of('a')], ['multipart/form-data; boundary=abc', of('abc')], ['multipart/form-data; boundary="a b"', of('a b')], ['multipart/form-data; boundary="a:b=c"', of('a:b=c')], [`multipart/form-data; boundary=${'a'.repeat(70)}`, of('a'.repeat(70))], [`multipart/form-data; boundary=${'a'.repeat(71)}`, of('a'.repeat(71))],
      [`multipart/form-data; boundary=${BOUNDARY}; x=${'y'.repeat(185)}`, raw!], [`multipart/form-data; boundary=${BOUNDARY}; x=${'y'.repeat(200)}`, raw!], [`multipart/form-data; boundary=${BOUNDARY}; x=${'\xe9'.repeat(93)}`, raw!], [`multipart/form-data; boundary=${BOUNDARY}; x=${'\xe9'.repeat(100)}`, raw!],
    ] as Array<[string, Buffer]>) await send({ headers: { 'content-type': announced }, raw: body });
    await post(town.olga, to, undefined, { ...form(one), shaken: true });
    await post(town.olga, to, { file: 'x' });
    await post(town.olga, to);
  },
};

/** Each picture there is, in one place. */
async function every(send: (options: Options) => Promise<unknown>): Promise<void> {
  for (const [name, file] of FILES) await send(picture(file, name));
  // As it is, whatever it says it is.
  for (const type of ['image/jpeg', 'text/html', undefined]) await send(picture(small, 'x', type));
  await send(picture(small, ''));
}

const own: Story = {
  name: 'pictures: everyone has some of their own',
  more(world, town) {
    for (const who of [town.nick, town.nora]) Object.assign(row(world, 'users', who.id), { avatar_url: world.picture(), banner_url: world.picture() });
    // Two have the same.
    row(world, 'users', town.mona.id).avatar_url = row(world, 'users', town.nora.id).avatar_url;
  },
  async tell({ get, post, again, town }) {
    const { nick, nora, mona, olga } = town;
    for (const [n, who] of [...everyone(town), ...Object.values(town.family)].entries()) {
      for (const spot of n % 2 ? ['avatar', 'banner'] : ['banner', 'avatar']) await post(who, `/users/@me/${spot}`, undefined, picture());
      await get(who, '/users/@me');
    }
    for (const spot of ['avatar', 'banner']) {
      await every(async (options) => {
        again('spot-picture');
        await post(nick, `/users/@me/${spot}`, undefined, options);
      });
    }
    again('spot-picture');
    // One after the other, and again; then too often.
    for (let i = 0; i < 24; i++) await post(nora, `/users/@me/${i % 3 ? 'avatar' : 'banner'}`, undefined, picture(png(10 + i, 10)));
    await post(mona, '/users/@me/avatar', undefined, { ...picture(), shaken: true });
    for (const who of [olga, nick]) await get(who, `/users/${nora.id}/profile`);
  },
};

const ofBots: Story = {
  name: 'pictures: those of bots, by whoever made them',
  more(world, town) {
    // One shows what its owner shows too, the other one a file of its own.
    for (const who of [town.nick, town.nora]) row(world, 'users', who.id).avatar_url = world.picture();
    town.bots.forEach((bot, n) => (row(world, 'users', bot.id).avatar_url = n ? world.picture() : row(world, 'users', row(world, 'users', bot.id).bot_owner_id as string).avatar_url));
  },
  async tell({ get, post, patch, delete: remove, again, town }) {
    const { nick, nora, olga, bots } = town;
    const mine = '/users/@me/bots';
    for (const who of everyone(town)) {
      for (const bot of bots) await post(who, `${mine}/${bot.id}/avatar`, undefined, picture());
      // Not a bot, nobody at all, no number: before the picture is looked at.
      for (const id of [nora.id, '7', 'x']) await post(who, `${mine}/${id}/avatar`, undefined, broken);
      await post(who, `${mine}/${bots[0]!.id}/avatar`, undefined, broken);
      await get(who, mine);
    }
    const own = (await post(nick, mine, { username: `seen_${nick.id.slice(-6)}`, displayName: 'Seen' })).json as { bot: { id: string } };
    const its = `${mine}/${own.bot.id}`;
    await every(async (options) => {
      again('spot-picture');
      await post(nick, `${its}/avatar`, undefined, options);
    });
    again('spot-picture');
    // Somewhere it is seen, so that people are told.
    await post(nick, `/guilds/${town.garden}/bots`, { botId: own.bot.id });
    await post(olga, `/guilds/${town.garden}/bots`, { botId: own.bot.id });
    for (let i = 0; i < 3; i++) await post(nick, `${its}/avatar`, undefined, picture(png(10 + i, 10)));
    await patch(nick, its, { displayName: 'Seen by all' });
    await patch(nick, its, { avatarUrl: null });
    await patch(nick, its, {});
    await post(nick, `${its}/avatar`, undefined, { ...picture(), shaken: true });
    await get(olga, `/users/${own.bot.id}/profile`);
    await remove(nick, its);
    await post(nick, `${its}/avatar`, undefined, picture());
  },
};

const sizes: Story = {
  name: 'pictures: large ones',
  async tell({ post, town }) {
    const { nick, olga, garden } = town;
    const moving = gif(2, 2, 2);
    const forPrint = fixture('print.jpg');
    for (const file of [longer(moving, 8 * MB), longer(small, 9 * MB), longer(small, 25 * MB - small.length), longer(small, 25 * MB), longer(forPrint, 8 * MB - forPrint.length), longer(forPrint, 8 * MB)]) {
      for (const spot of ['avatar', 'banner']) await post(nick, `/users/@me/${spot}`, undefined, picture(file, 'large'));
    }
    for (const to of [`/guilds/${garden}/icon`, `/guilds/${garden}/banner`]) await post(olga, to, undefined, picture(longer(small, 25 * MB)));
    // More than a request may have there.
    for (const size of [63, 64, 65]) {
      const large = picture(Buffer.alloc(size * MB));
      for (const one of [large, inChunks(large)]) await post(nick, '/users/@me/avatar', undefined, one);
    }
    const most = 512 * 1024 - small.length;
    for (const size of [most, most + 1, 9 * MB]) {
      for (const [what, name] of [['emojis', 'large'], ['stickers', 'Large'], ['event-image-uploads', 'x']] as const) await post(olga, `/guilds/${garden}/${what}`, undefined, form({ name: 'name', is: `${name}_${size}`.slice(0, 20) }, { name: 'file', file: 'a.png', type: PNG, is: longer(small, size) }));
    }
    for (const size of [100 * MB - small.length, 100 * MB]) await post(olga, `/guilds/${garden}/event-image-uploads`, undefined, picture(longer(small, size)));
    // Going by their names these are films, and there is a limit for those.
    for (const [name, most] of [['a.mp4', 2 * MB], ['a.b.MOV', 2 * MB], ['a.webm', 2 * MB], ['a.mp4.zke', 2 * MB + 1024], ['a.webm.ZKE', 2 * MB + 1024], ['a.mp3', 2 * MB], ['mp4', 2 * MB]] as const) {
      for (const size of [most, most + 1]) await post(olga, `/guilds/${garden}/event-image-uploads`, undefined, picture(longer(Buffer.from(DOT), size - DOT.length), name));
    }
  },
};

const ofServers: Story = {
  name: 'pictures: of servers',
  more(world, town) {
    Object.assign(row(world, 'guilds', town.garden), { icon_url: world.picture(), banner_url: world.picture() });
    row(world, 'users', town.nick.id).avatar_url = row(world, 'guilds', town.garden).banner_url;
  },
  async tell({ get, post, again, town }) {
    const { garden, meadow, lost, olga, mona, nick } = town;
    for (const spot of ['icon', 'banner']) {
      for (const who of everyone(town)) for (const server of [garden, meadow, lost]) await post(who, `/guilds/${server}/${spot}`, undefined, picture());
      await every(async (options) => {
        again('spot-picture');
        await post(olga, `/guilds/${garden}/${spot}`, undefined, options);
      });
      again('spot-picture');
      for (const who of [olga, nick]) await post(who, `/guilds/${garden}/${spot}`, undefined, form({ name: 'file', is: 'x' }));
      await post(olga, `/guilds/7/${spot}`, undefined, picture());
      await post(mona, `/guilds/${meadow}/${spot}`, undefined, { ...picture(), shaken: true });
    }
    for (const who of everyone(town)) await post(who, `/guilds/${garden}/icon`, undefined, broken);
    again('spot-picture');
    for (let i = 0; i < 22; i++) await post(olga, `/guilds/${garden}/${i % 2 ? 'icon' : 'banner'}`, undefined, picture(png(5, 5 + i)));
    for (const who of [olga, nick]) await get(who, `/guilds/${garden}`);
    await get(olga, `/guilds/${garden}/audit-log?limit=100`);
  },
};

const ofOthers: Story = {
  name: 'pictures: what is still shown somewhere stays',
  more(world, { nora, mona, channels, messages, garden, hook }) {
    // Every place there is for a picture, each with one that garden has as well for a while.
    for (const [table, column] of [
      ['users', 'avatar_url'], ['users', 'banner_url'], ['guilds', 'icon_url'], ['guilds', 'banner_url'], ['guild_members', 'avatar_url'], ['webhooks', 'avatar_url'],
      ['guild_emojis', 'url'], ['stickers', 'url'], ['scheduled_events', 'image_url'], ['channels', 'dm_icon_url'],
    ] as const) world.tables.get(table)!.findLast((one) => one.id !== garden)![column] = world.picture();
    const gone = { deleted_at: world.at(-1000) };
    // What a webhook looked like when it wrote.
    for (const more of [{}, gone]) world.message(channels.general, null, 'news', { webhook_id: hook, author_override_name: 'News', author_override_avatar: world.picture(), ...more });
    for (const message of [messages.pictures, world.message(channels.general, nora, 'taken back', gone), world.message(world.channel(garden, 'guild_text', 'closed', gone), mona, 'in there')]) {
      const id = world.id();
      world.attachment(message, 'a.png', { id, url: world.picture(id) });
    }
    world.picture();
  },
  async tell({ get, patch, town, world }) {
    for (const { path } of world.files) {
      await patch(town.olga, `/guilds/${town.garden}`, { iconUrl: `/cdn/${path}` });
      await patch(town.olga, `/guilds/${town.garden}`, { iconUrl: null });
    }
    await get(town.olga, `/guilds/${town.garden}`);
  },
};

/** Anyone may name any address as theirs, and take it back. */
const madeUp: Story = {
  name: 'pictures: addresses that somebody made up',
  more(world) {
    const [id, other] = [world.id(), world.id()];
    for (const place of [`${KEY}/a.png`, `${KEY}/b.png`, `${SECOND}/a.png`, `${THIRD}/ü 🌷.png`, 'a.png', 'b c.png', 'more.png', 'folder/a.png']) world.stored(`${id}/${place}`);
    world.stored(`${other}/a.png`);
  },
  async tell({ patch, town, world }) {
    const [[id], [other]] = [world.files.at(-2)!, world.files.at(-1)!].map(({ path }) => path.split('/')) as [[string], [string]];
    for (const [n, address] of [
      id, `${id}/`, `${id}/.`, `${id}/..`, `${id}/%2e%2e`, `${id}/%2E`, `${id}/x.png`, `${id}/${KEY}`, `${id}/${KEY}/`, `${id}/${KEY}%2Fa.png`, `${id}/${KEY}/a/b`, `${id}//a.png`, `${id}/%`, `${id}/%FF`, `${id}/a.png/`, `${id}/a.png/b`, `${id}/./a.png`, `7/../${id}/a.png`, `7/a.png`, `${id}/..%2F${other}%2Fa.png`,
      `x${id}/a.png`, ` ${id}/a.png`, `${id}/a.png?x`, `${id}/A.PNG`, `99999999999999999999/a.png`, `${id}/${KEY.toLowerCase()}/a.png`, `${id}/${KEY}x/a.png`, `${other}/${KEY}/a.png`,
      // These lead to something.
      `${id}/b%20c.png`, `00${id}/more.png`, `${id}/folder`, `${id}/${KEY}/whatever`, `${id}/${SECOND}/%zz`, `${id}/${THIRD}/%C3%BC%20%F0%9F%8C%B7.png`, `${id}/a.png`, `${other}/a.png`,
    ].entries()) {
      const field = n % 2 ? 'iconUrl' : 'bannerUrl';
      for (const url of [`/cdn/${address}`, null]) await patch(town.olga, `/guilds/${town.garden}`, { [field]: url });
    }
  },
};
const [SECOND, THIRD] = [KEY.replace('A', 'B'), KEY.replace('A', 'C')];

const emojis: Story = {
  name: 'pictures: emojis',
  async tell({ get, post, delete: remove, town }) {
    const { garden, meadow, lost, olga, mona, nick } = town;
    const emoji = (name: Part['is'] | null, is: Buffer | string = small, type: string | undefined = PNG, file = 'e.png') => form(...(name === null ? [] : [{ name: 'name', is: name }]), { name: 'file', file, type, is });
    for (const [n, who] of everyone(town).entries()) for (const server of [garden, meadow, lost]) await post(who, `/guilds/${server}/emojis`, undefined, emoji(`of_${n}`));
    const to = `/guilds/${garden}/emojis`;
    for (const name of [null, '', 'a', 'ab', 'ab', 'AB', 'a b', ' ab', 'é_', '_9', 'x'.repeat(32), 'x'.repeat(33), 'a\n', 'a\u0000b', Buffer.from([0x61, 0xff]), 'bloom', '__proto__']) await post(olga, to, undefined, emoji(name));
    await post(olga, to, undefined, form({ name: 'name', file: 'x', is: 'as_file' }, { name: 'file', file: 'e.png', type: PNG, is: small }));
    await post(olga, to, undefined, form({ name: 'name', is: 'none' }));
    await post(olga, to, undefined, form({ name: 'name', is: 'none' }, { name: 'file', is: 'x' }));
    await post(olga, to, undefined, form({ name: 'name', is: 'first' }, { name: 'name', is: 'second' }, { name: 'file', file: 'e.png', type: PNG, is: small }));
    for (const type of ['image/gif', 'image/webp', 'image/jpeg', 'image/apng', 'image/svg+xml', '', undefined]) await post(olga, to, undefined, emoji(`t_${type?.replace(/\W/g, '')}`.slice(0, 20).toLowerCase(), small, type));
    for (const [n, [name, file]] of FILES.entries()) await post(olga, to, undefined, emoji(`file_${n}`, file, PNG, name));
    for (let n = 0; n < 40; n++) await post(olga, to, undefined, emoji(`more_${n}`));
    // Full.
    await post(olga, to, undefined, emoji('ab'));
    await post(olga, to, undefined, emoji('A'));
    await post(mona, `/guilds/${meadow}/emojis`, undefined, { ...emoji('shaken'), shaken: true });
    for (const who of everyone(town)) await post(who, to, undefined, broken);
    const { json } = await post(mona, `/guilds/${meadow}/emojis`, undefined, emoji('goes'));
    await remove(mona, `/guilds/${meadow}/emojis/${(json as { emoji: { id: string } }).emoji.id}`);
    for (const who of [olga, nick]) await get(who, to);
    await get(olga, `/guilds/${garden}/audit-log?limit=100`);
  },
};

const stickers: Story = {
  name: 'pictures: stickers',
  more(world, town) {
    for (const server of [town.garden, town.meadow]) {
      for (let n = 0; n < 12; n++) world.add('stickers', { id: world.id(), guild_id: server, name: `Old ${n}`, url: n % 3 ? world.picture() : '/cdn/stickers/old.webp', created_at: world.at(n) });
    }
  },
  async tell({ get, post, delete: remove, town, world }) {
    const { garden, meadow, lost, olga, mona, nick } = town;
    const sticker = (name: Part['is'] | null, description: Part['is'] | null = null, is: Buffer | string = small, type: string | undefined = PNG, file = 's.png') =>
      form(...(name === null ? [] : [{ name: 'name', is: name }]), ...(description === null ? [] : [{ name: 'description', is: description }]), { name: 'file', file, type, is });
    for (const [n, who] of everyone(town).entries()) for (const server of [garden, meadow, lost]) await post(who, `/guilds/${server}/stickers`, undefined, sticker(`Of ${n}`));
    const to = `/guilds/${garden}/stickers`;
    for (const name of [null, '', ' ', 'a', ' a ', 'ab', ' ab ', 'AB', 'é "x"', '\ufeffab\u00a0', '🌷', 'x'.repeat(30), 'x'.repeat(31), 'a\nb', Buffer.from([0x61, 0xff]), 'wave']) await post(olga, to, undefined, sticker(name));
    for (const [n, about] of ['', ' ', ' é "x" ', 'x'.repeat(100), 'x'.repeat(101), ` ${'x'.repeat(100)} `, 'a\r\nb', '🌷'.repeat(50), '🌷'.repeat(51)].entries()) await post(olga, to, undefined, sticker(`About ${n}`, about));
    await post(olga, to, undefined, form({ name: 'name', is: 'Two' }, { name: 'description', file: 'x', is: 'a file' }, { name: 'file', file: 's.png', type: PNG, is: small }));
    await post(olga, to, undefined, form({ name: 'name', is: 'None' }));
    for (const type of ['image/gif', 'image/webp', 'image/jpeg', 'image/apng', '', undefined]) await post(olga, to, undefined, sticker(`Type ${type}`, null, small, type));
    for (const [name, file] of [FILES[0]!, FILES[7]!, FILES[10]!, FILES[12]!, FILES.at(-1)!]) await post(olga, to, undefined, sticker(`File ${name}`, null, file, PNG, name));
    for (let n = 0; n < 20; n++) await post(olga, to, undefined, sticker(`More ${n}`));
    await post(olga, to, undefined, sticker('ab'));
    await post(olga, to, undefined, sticker('a'));
    await post(mona, `/guilds/${meadow}/stickers`, undefined, { ...sticker('Shaken', 'And stirred'), shaken: true });
    for (const who of everyone(town)) await post(who, to, undefined, broken);
    const { json } = await post(mona, `/guilds/${meadow}/stickers`, undefined, sticker('Goes'));
    await remove(mona, `/guilds/${meadow}/stickers/${(json as { sticker: { id: string } }).sticker.id}`);
    for (const who of [olga, nick]) await get(who, to);
    // And away with them.
    const [ofGarden, ofMeadow] = [garden, meadow].map((server) => made(world, 'stickers', 'guild_id', server)) as [string[], string[]];
    for (const [n, who] of everyone(town).entries()) {
      await remove(who, `${to}/${ofGarden[n % ofGarden.length]}`);
      await remove(who, `/guilds/${meadow}/stickers/${ofMeadow[n % ofMeadow.length]}`);
    }
    for (const id of [...ofGarden, ofMeadow[0]!, '7']) await remove(olga, `${to}/${id}`);
    await remove(mona, `/guilds/${meadow}/stickers/${ofMeadow.at(-1)}`, undefined, { shaken: true });
    for (const who of [olga, nick]) await get(who, to);
    await get(olga, `/guilds/${garden}/audit-log?limit=100`);
  },
};

const ofEvents: Story = {
  name: 'pictures: of events',
  more(world, town) {
    row(world, 'scheduled_events', town.events.walk).image_url = world.picture();
  },
  async tell({ get, post, patch, delete: remove, town }) {
    const { garden, meadow, lost, events, olga, mona, nick } = town;
    const planner = clerk(town, 'manage_events');
    // One is uploaded, then an event is planned with it.
    const { url } = (await post(planner, `/guilds/${garden}/event-image-uploads`, undefined, picture())).json as { url: string };
    await get(null, url);
    const walk = { name: 'A walk', startAt: '2030-01-01T00:00:00Z', locationKind: 'external', locationText: 'the pond', imageUrl: url };
    const { event } = (await post(planner, `/guilds/${garden}/events`, walk)).json as { event: { id: string } };
    await get(null, url);
    for (const imageUrl of ['/cdn/', url, null, `https://twin.test${url}`]) {
      await patch(planner, `/guilds/${garden}/events/${event.id}`, { imageUrl });
      await get(null, url);
    }
    await patch(planner, `/guilds/${garden}/events/${event.id}`, { imageUrl: url });
    await post(planner, `/guilds/${garden}/events/${event.id}/image`, undefined, picture(png(9, 9)));
    await get(null, url);
    await remove(planner, `/guilds/${garden}/events/${event.id}`);
    for (const who of everyone(town)) {
      for (const server of [garden, meadow, lost]) await post(who, `/guilds/${server}/event-image-uploads`, undefined, picture());
      for (const [server, event] of [[garden, events.walk], [garden, events.club], [meadow, events.meadow], [lost, events.lost]] as const) await post(who, `/guilds/${server}/events/${event}/image`, undefined, picture());
    }
    for (const event of Object.values(events)) for (const who of [olga, planner]) await post(who, `/guilds/${garden}/events/${event}/image`, undefined, picture(png(9, 9)));
    for (const one of [picture(), broken]) await post(olga, `/guilds/${garden}/events/7/image`, undefined, one);
    for (const who of everyone(town)) for (const what of ['event-image-uploads', `events/${events.walk}/image`, `events/${events.club}/image`]) await post(who, `/guilds/${garden}/${what}`, undefined, broken);
    for (const type of ['image/jpg', 'image/avif']) await post(olga, `/guilds/${garden}/event-image-uploads`, undefined, picture(small, 'a.jpg', type));
    for (const to of [`/guilds/${garden}/event-image-uploads`, `/guilds/${garden}/events/${events.walk}/image`]) {
      await every((options) => post(olga, to, undefined, options));
      for (const name of ['a.jpg', 'a.b.PNG', 'png', '.png', 'a.jpeg', 'a.bin', 'a.webp', 'a.gif', 'a.avif']) for (const type of [PNG, 'image/gif']) await post(olga, to, undefined, picture(FILES[0]![1], name, type));
    }
    await post(mona, `/guilds/${meadow}/events/${events.meadow}/image`, undefined, { ...picture(), shaken: true });
    for (const who of [olga, nick]) await get(who, `/guilds/${garden}/events`);
    await get(olga, `/guilds/${garden}/audit-log?limit=100`);
  },
};

export default [forms, own, ofBots, sizes, ofServers, ofOthers, madeUp, emojis, stickers, ofEvents];
