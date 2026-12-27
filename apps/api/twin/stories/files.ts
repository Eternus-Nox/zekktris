/** Files that go with a message: photos, films, voice messages, encrypted ones. */
import { Permissions as P } from '@zekktris/shared/permissions';
import { gif, png, scene } from '../../test/helpers/pictures';
import { BOUNDARY, form, type Part } from '../form';
import type { Json } from '../json';
import type { Options, Story } from '../twin';
import { inside } from './conversations';
import { DOT, FILES, MB, claims, longer } from './pictures';
import { places, writers } from './writing';

type Body = { [key: string]: Json };

const small = png(20, 30, scene);
const to = (channel: string): string => `/channels/${channel}/messages`;

/** `files[0]` and so on, or a field with another name. */
const part = (at: number | string, is: Buffer | string = DOT, file = 'a.gif', type?: string): Part => ({ name: typeof at === 'number' ? `files[${at}]` : at, file, type, is });
/** What is said, and the files. */
const sent = (says: Json | undefined, ...parts: Part[]): Options => form(...(says === undefined ? [] : [{ name: 'payload_json', is: typeof says === 'string' ? says : JSON.stringify(says) }]), ...parts);
/** An encrypted photo, with the small one that the app has made. */
const sealed = (at = 0, name = `p${at}.jpg.zke`): Part[] => [part(at, `large ${at}`, name), part(`thumbs[${at}]`, `small ${at}`, 'thumb.webp.zke')];
const recording = { durationSeconds: 7, waveform: 'AAEC' };
const voice = (name = 'voice.m4a', type = 'audio/mp4', ...more: Part[]): Options => sent({ voiceMessage: recording }, part(0, 'a voice', name, type), ...more);

const kinds: Story = {
  name: 'files: whatever people have',
  async tell({ get, post, again, town: { nick, nora, channels, dms } }) {
    let n = 0;
    const send = async (...parts: Part[]) => {
      again('dm-send');
      await post(nick, to(n++ % 2 ? dms.open : channels.general), undefined, sent({}, ...parts));
    };
    for (const [name, file] of FILES) await send(part(0, file, name));
    // What it is goes by its name alone, but for one kind.
    for (const name of [
      'a.PNG', 'a.png.exe', 'png', '.png', 'a.gif', 'a.jpeg', 'a.webp', 'a.avif', 'a.svg', 'a.html', 'a.js', 'a.txt', 'a.log', 'a.md', 'a.pdf', 'a.zip', 'a.mp3', 'a.ogg', 'a.oga', 'a.wav', 'a.flac', 'a.aac', 'a.m4a', 'a.mp4', 'a.mov', 'a.webm', 'a.png.zke', 'a.mov.ZKE', '.zke', '', ' ', '..', 'a/b\\c.png', 'ü 😀.gif', `${'🌷'.repeat(90)}.jpg`, 'a"b.gif', 'a\nb.gif',
    ]) await send(part(0, DOT, name));
    for (const type of ['audio/webm', 'AUDIO/WEBM;codecs=opus', 'video/webm', 'image/png', '', 'text/html', 'x']) for (const name of ['a.webm', 'a', 'a.txt']) await send(part(0, DOT, name, type));
    // Several, larger and smaller.
    await send(part(0, png(1300, 900, scene), 'one.png'), part(1, 'x', 'two.txt'), part(2, gif(30, 20, 3), 'three.gif'), part(3, small, 'four.png'));
    for (const who of [nick, nora]) for (const channel of [channels.general, dms.open]) await get(who, `${to(channel)}?limit=100`);
  },
};

const forms: Story = {
  name: 'files: forms of every kind',
  async tell({ post, again, town: { nick, channels, dms } }) {
    const said = (is: Buffer | string): Part => ({ name: 'payload_json', is });
    const one = part(0);
    const forms: Options[] = [
      sent(undefined, one), sent({ content: 'with a file' }, one), sent({ content: 'without one' }), sent(undefined), sent('', one),
      // What isn't JSON, or isn't what it should be.
      ...['{', 'x', '[]', 'null', '"x"', '5', '\ufeff{"content":"after a mark"}', ' {"content":"x"} ', '{"content":5}', '{"content":"\\ud83c"}', `{"x":${'['.repeat(126)}${']'.repeat(126)}}`, `{"x":${'['.repeat(127)}${']'.repeat(127)}}`].map((text) => form(said(text), one)),
      form(said('{"content":"first"}'), one, said('{"content":"last"}')), form(one, said('{"content":"behind"}')), form(said('{"content":"x"}'), { ...said('{"content":"a file"}'), file: 'a.json' }, one), form(said(Buffer.from('{"content":"\xff"}', 'latin1')), one),
      // Which file is which.
      sent({}, part(1, 'b', 'b.txt'), part(0, 'a', 'a.txt')), sent({}, part(5, 'b', 'b.txt'), part(3, 'a', 'a.txt')), sent({}, part(0, 'a', 'a.txt'), part(0, 'b', 'b.txt')), sent({}, part('files', 'a', 'a.txt'), part('files', 'b', 'b.txt')), sent({}, part(0, 'a', 'a.txt'), part('files', 'b', 'b.txt')),
      ...['files[00]', 'files[007]', 'files[999]', 'files[1000]', 'files[-1]', 'files[+1]', 'files[1.0]', 'files[]', 'files[x]', 'files[0]x', ' files[0]', 'Files[0]', 'files[0', 'file', 'files[٠]', 'other', 'constructor', '__proto__'].map((name) => sent({ content: 'where is it' }, part(name))),
      sent({}, { name: 'files[0]', is: 'a text' }), sent({ content: 'a text' }, { name: 'files[0]', is: 'a text' }), sent({}, { name: 'files[0]', is: 'a text' }, one),
      // So many, and too many.
      ...[10, 11].map((many) => sent({}, ...Array.from({ length: many }, (_, i) => part(i, `${i}`, `${i}.txt`)))), sent({ content: 5 }, ...Array.from({ length: 11 }, (_, i) => part(i))), sent({}, ...Array.from({ length: 12 }, (_, i) => part(0, `${i}`, `${i}.txt`))),
      // The small picture that an app has made, and where there is none for it.
      sent({}, ...sealed()), sent({}, ...sealed().toReversed()), sent({}, ...sealed(1), part(0, 'x', 'x.txt')), sent({}, part('thumbs[0]')), sent({}, one, part('thumbs[1]')), sent({}, part(3), part('thumbs[03]', 'x', 'x.zke')), sent({}, one, part('thumbs[0]', small, 'a.png')), sent({}, one, part('thumbs[0]', '', 'empty')), sent({}, one, part('thumbs', 'x', 'x')),
      // How large the pictures are, says the app.
      ...[[{ width: 5, height: 6, hasThumbnail: true }], [{ width: 5 }], [{ height: 100_000 }, { width: 1, height: 1 }], [null, { width: 1, height: 1 }], [], [null], [{}], null, 'x', [{ width: 0 }], [{ width: 1.5 }], [{ width: 100_001 }], [{ width: '5' }], [{ hasThumbnail: 1 }], [5], Array(51).fill(null)]
        .flatMap((attachments) => [sent({ attachments } as Json, ...sealed()), sent({ attachments } as Json, one)]),
      sent({ attachments: [null, { width: 7, height: 8 }] }, part(3, 'x', 'a.zke'), part(1, 'y', 'b.zke')),
    ];
    for (const channel of [channels.general, dms.open]) {
      for (const one of forms) {
        again('dm-send');
        await post(nick, to(channel), undefined, one);
      }
      await post(nick, to(channel), undefined, { ...sent({ content: 'x', nonce: 'one' }, one), shaken: true });
      for (const kind of ['multipart/form-data', 'multipart/form-data; boundary=other', 'application/json', '', 'multipart/mixed']) await post(nick, to(channel), undefined, { ...sent({}, one), headers: { 'content-type': kind } });
      for (const name of ['Multipart/Form-Data', ' multipart/form-data', 'multipart/form-data ', 'multipart/form-database']) {
        await post(nick, to(channel), undefined, { ...sent({ content: name }, one), headers: { 'content-type': `${name}; boundary=${BOUNDARY}` } });
      }
    }
  },
};

const wrong: Story = {
  name: 'files: with one that cannot go, none do',
  async tell({ get, post, again, town: { nick, channels, dms, messages, sticker, thread } }) {
    const empty = part(1, '', 'empty.txt');
    const huge = part(1, claims(png(1, 1), 20_000, 20_000), 'huge.png');
    const good = part(0, png(1300, 900, scene), 'good.png');
    for (const channel of [channels.general, dms.open, dms.group, thread]) {
      for (const options of [
        sent({}, good, empty), sent({}, good, huge), sent({}, { ...empty, name: 'files[0]' }, { ...huge }), sent({}, ...sealed(), empty), sent({}, sealed()[0]!, part('thumbs[0]', '', 'e')), sent({}, good, part(1, 'x', 'x'), part('thumbs[1]', '', 'e'), part(2, 'y', 'y')),
        sent({ replyToId: '5' }, good), sent({ replyToId: messages.hello! }, good), sent({ forwardFromMessageId: messages.hello! }, good), sent({ forwardFromMessageId: '5' }, good), sent({ stickerId: sticker }, good), sent({ stickerId: '5' }, good), sent({ content: 'x'.repeat(4001) }, good),
        sent({ poll: { question: 'Which?', options: ['a', 'b'], durationHours: 1 } }, good), sent({ poll: { question: 'Which?', options: ['a', 'a'], durationHours: 1 } }, good),
      ]) {
        again('dm-send');
        await post(nick, to(channel), undefined, options);
      }
      await get(nick, `${to(channel)}?limit=20`);
    }
  },
};

const sizes: Story = {
  name: 'files: large ones',
  // Node keeps the limits of the story before for a while.
  settings: { MAX_UPLOAD_SIZE_MB: '3' },
  more(world) {
    // A number, more than the server takes, and two that say nothing.
    for (const [tier, value] of [['free', ' 1e0 '], ['scout', '5'], ['guardian', '0'], ['legend', '1.5']] as const) world.add('instance_settings', { key: `upload.cap_mb.${tier}`, value });
  },
  async tell({ post, again, town }) {
    const { nick, adam, olga, kid, pam, channels, dms } = town;
    const file = (size: number, name = 'a.bin') => part(0, Buffer.alloc(size, 'x'), name);
    // Of a child it is as large as its guardian's.
    for (const [who, channel] of [[nick, channels.general], [adam, channels.general], [olga, channels.general], [kid, dms.home], [pam, dms.home]] as const) {
      for (const size of [1, MB, MB + 1, 3 * MB, 3 * MB + 1, 4 * MB]) {
        again('dm-send');
        await post(who, to(channel), undefined, sent({}, file(size)));
      }
    }
    // Going by their names these are films, and there is a limit for those.
    for (const [name, most] of [['a.mp4', 2 * MB], ['a.b.MOV', 2 * MB], ['a.webm', 2 * MB], ['a.mp4.zke', 2 * MB + 1024], ['a.webm.ZKE', 2 * MB + 1024], ['a.mp3', 2 * MB], ['mp4', 2 * MB]] as const) {
      for (const size of [most, most + 1]) await post(olga, to(channels.general), undefined, sent({}, file(size, name)));
    }
    await post(olga, to(channels.general), undefined, sent({}, part(0, longer(Buffer.from(DOT), 3 * MB), 'a.gif')));
    // A small picture may be larger than the one it is of.
    for (const size of [1.5 * MB, 3 * MB + 1]) await post(nick, to(channels.general), undefined, sent({}, part(0, 'x', 'a.zke'), { ...file(size, 'b.zke'), name: 'thumbs[0]' }));
    // As much as may come in all, and more.
    for (const many of [10, 12]) await post(olga, to(channels.general), undefined, sent({}, ...Array.from({ length: many }, (_, i) => ({ ...file(3 * MB), name: `files[${i}]` }))));
  },
};

const voices: Story = {
  name: 'files: voice messages',
  async tell({ get, post, again, town: { nick, nora, channels, dms, messages, sticker } }) {
    for (const channel of [channels.general, dms.open, dms.secret, dms.group]) {
      for (const options of [
        voice(), voice('voice.webm', 'audio/webm;codecs=opus'), voice('voice.webm', 'Audio/WebM'), voice('voice.m4a', 'application/octet-stream'), voice('voice.m4a', ''), voice('voice.txt', 'audio/x'), voice('voice.m4a.zke', 'application/octet-stream'), voice('voice.m4a.ZKE', 'audio/mp4'), voice('voice.mp4', 'video/mp4'),
        voice('voice.m4a', 'audio/mp4', part(1)), sent({ voiceMessage: recording }), voice('voice.m4a', 'audio/mp4', part('thumbs[0]')),
        ...([{ content: 'x' }, { content: ' ' }, { stickerId: sticker }, { forwardFromMessageId: messages.hello! }, { poll: { question: 'Which?', options: ['a', 'b'], durationHours: 1 } }, { replyToId: messages.hello! }, { attachments: [{ width: 5, height: 5 }] }, { content: 'x', poll: { question: 'Which?', options: ['a', 'b'], durationHours: 1 } }] as Body[])
          .map((more) => sent({ voiceMessage: recording, ...more }, part(0, 'a voice', 'voice.m4a', 'audio/mp4'))),
        ...([{ durationSeconds: 0 }, { durationSeconds: 301 }, { durationSeconds: 1.5 }, { durationSeconds: 300, waveform: 'x'.repeat(2048) }, { waveform: '' }, { waveform: 'x'.repeat(2049) }, { waveform: null }] as Body[])
          .map((more) => sent({ voiceMessage: { ...recording, ...more } }, part(0, 'a voice', 'voice.m4a', 'audio/mp4'))),
        voice('voice.m4a', 'audio/mp4', { name: 'files[0]', file: 'photo.png', type: 'image/png', is: small }), sent({ voiceMessage: recording }, part(0, '', 'voice.m4a', 'audio/mp4')),
      ]) {
        again('dm-send');
        await post(nick, to(channel), undefined, options);
      }
      for (const who of [nick, nora]) await get(who, `${to(channel)}?limit=50`);
    }
  },
};

const everywhere: Story = {
  name: 'files: everyone sends them everywhere',
  more(world, { garden, kid, family }) {
    world.override(world.channel(garden, 'guild_text', 'words only'), 'role', garden, 0n, P.ATTACH_FILES);
    world.member(garden, family.kim);
    world.add('child_watch_words', { child_id: kid.id, word: 'gif' });
  },
  async tell({ get, post, again, world, town }) {
    const recipients = world.tables.get('dm_recipients')!;
    const only = String(world.tables.get('channels')!.find(({ name }) => name === 'words only')!.id);
    const what: Array<() => Options> = [() => sent({ content: 'look' }, part(0)), () => sent({}, ...sealed()), () => sent({}, part(0, 'x', 'x.zke')), () => sent({ content: 'zkE2EE/2:AA' }, part(0)), () => sent({ content: 'zkE2EE/2:AA' }, ...sealed()), () => sent({}, part(0), part(1, 'x', 'x.zke')), () => sent({}, part(0, 'x', 'x.jpg'), part('thumbs[0]', 'x', 't.webp'))];
    let n = 0;
    for (const channel of [...places(town).filter((one) => !recipients.some((row) => row.channel_id === one)), only]) {
      for (const who of writers(town)) await post(who, to(channel), undefined, what[n++ % what.length]!());
      await get(town.nick, `${to(channel)}?limit=30`);
    }
    for (const [dm, people] of inside(town)) {
      for (const who of people) {
        for (const options of what) {
          again('dm-send');
          await post(who, to(dm), undefined, options());
        }
      }
      for (const who of people) await get(who, `${to(dm)}?limit=30`);
    }
  },
};

const heard: Story = {
  name: 'files: who hears of them',
  more(world, { nora, dms, channels }) {
    world.add('dm_notification_prefs', { user_id: nora.id, channel_id: dms.group, show_content: true });
    world.tables.get('channels')!.find(({ id }) => id === channels.lobby)!.nsfw = true;
  },
  async tell({ get, post, atOnce, again, town: { nick, nora, otto, channels, dms } }) {
    const photo = (at: number) => part(at, png(600, 400, scene), `p${at}.png`);
    const sets: Options[] = [
      sent({}, photo(0)), sent({ content: 'one' }, photo(0)), sent({}, photo(0), photo(1)), sent({}, photo(0), part(1, 'x', 'a.mov')), sent({}, part(0, 'x', 'a.mov')), sent({}, part(0, 'x', 'a.mov'), part(1, 'x', 'b.mp4')), sent({}, part(0, 'x', 'a.txt')), sent({}, part(0, 'x', 'a.txt'), part(1, 'x', 'b.txt')), sent({ content: 'x'.repeat(300) }, photo(0)),
      sent({}, part(0, 'no picture', 'a.png')), sent({}, part(0, 'no picture', 'a.png'), photo(1)), voice(), voice('voice.m4a.zke', 'audio/mp4'),
      sent({}, ...sealed()), sent({}, ...sealed(), ...sealed(1)), sent({ content: `zkE2EE/2:${'A'.repeat(200)}` }, ...sealed()), sent({ content: `zkE2EE/2:${'A'.repeat(3250)}` }, ...sealed()), sent({}, part(0, 'x', 'a.jpg.zke')), sent({ content: 'readable' }, ...sealed()), sent({}, ...sealed(), photo(1)), sent({}, photo(0), ...sealed(1)),
    ];
    for (const channel of [channels.general, channels.lobby, dms.open, dms.secret, dms.group]) {
      for (const [n, options] of sets.entries()) {
        again('dm-send');
        await post(n % 3 && channel !== dms.secret ? nora : nick, to(channel), undefined, options);
      }
    }
    await get(otto, `${to(dms.group)}?limit=50`);
    // The same once more: the files of the second go away again.
    for (const channel of [channels.general, dms.open]) {
      again('dm-send');
      for (let i = 0; i < 2; i++) await post(nick, to(channel), undefined, sent({ content: 'once', nonce: 'a file' }, photo(0)));
      await atOnce(3, nick, 'POST', to(channel), undefined, sent({ nonce: 'three' }, part(0)));
      await get(nora, `${to(channel)}?limit=5`);
    }
  },
};

export default [kinds, forms, wrong, sizes, voices, everywhere, heard];
