// What Node lets phones and browsers say of a new message, for the test of
// crates/zk-app/src/messages/notify.rs. In apps/api, with DATABASE_URL, JWT_SECRET, JWT_REFRESH_SECRET and PUBLIC_URL:
//   node --import @zekktris/tsconfig/run ../../rust/tools/push-vectors.mjs ../../rust/crates/zk-app/tests/vectors/pushes.json [how many at random] [seed]
import { deepStrictEqual } from 'node:assert';
import { writeFileSync } from 'node:fs';

const from = (service) => import(new URL(`../../apps/api/src/services/${service}.ts`, import.meta.url).href);
const { buildMessagePush, E2EE_PUSH_MAX } = await from('messagePush');
const [{ buildApnsPayload }, { buildFcmMessage }, { webPushBody }] = [await from('apns'), await from('fcm'), await from('push')];
const [file, many = '120', seed = '1'] = process.argv.slice(2);
let state = Number(seed);
const random = (below) => (state = (state * 48271) % 2147483647) % below;
const one = (list) => list[random(list.length)];

const site = 'https://chat.example.com';
const long = (n, end) => `/cdn/123456789012345678/${'n'.repeat(n)}${end}`;
const wide = '\u{1d504}';

const places = {
  dm: { kind: 'dm' }, trip: { kind: 'group_dm', name: 'Weekend' }, unnamed: { kind: 'group_dm' }, wide: { kind: 'group_dm', name: wide.repeat(100) },
  general: { kind: 'guild_text', guild: '3', name: 'general' }, nameless: { kind: 'guild_text', guild: '3' }, nsfw: { kind: 'guild_text', guild: '3', name: 'late', nsfw: true },
  long: { kind: 'guild_text', guild: '3', name: '\u{1f337}'.repeat(95) }, thread: { kind: 'public_thread', guild: '9223372036854775807', name: 'a "thread"\n\\' },
};
const authors = { ari: ['Ari', '/cdn/1/avatar.webp'], plain: ['"Quote"\\ \u2028', null], wide: [wide.repeat(32), long(120, '.webp')] };

const file_ = (filename, contentType, url, thumbnailUrl = null, isSealed = false) => ({ filename, contentType, url, thumbnailUrl, isSealed });
const photo = (n, more = {}) => ({ ...file_(`IMG_${n}.webp`, 'image/webp', `/cdn/10${n}/IMG_${n}.webp`, `/cdn/20${n}/thumb.webp`), ...more });
const sealed = (n, more = {}) => ({ ...file_(`IMG_${n}.jpg.zke`, 'application/octet-stream', `/cdn/30${n}/IMG_${n}.jpg.zke`, `/cdn/40${n}/thumb.webp.zke`, true), ...more });
const film = (n) => file_(`clip${n}.mp4`, 'video/mp4', `/cdn/6${n}/clip${n}.mp4`);
const paper = (n) => file_(`${n}.pdf`, 'application/pdf', `/cdn/9${n}/${n}.pdf`);
const files = {
  none: [], photo: [photo(1)], bare: [photo(1, { thumbnailUrl: null })], photos: [photo(1), photo(2), photo(3)], loud: [photo(1, { contentType: 'IMAGE/PNG' })], drawing: [file_('a.svg', 'image/svg+xml', '/cdn/7/a.svg')], strange: [file_('imag', 'imag', '/cdn/7/imag')],
  voice: [file_('voice.ogg', 'audio/ogg', '/cdn/8/voice.ogg')], sealedVoice: [file_('voice-message.m4a.zke', 'application/octet-stream', '/cdn/501/voice-message.m4a.zke')], sound: [file_('song.mp3', 'audio/mpeg', '/cdn/8/song.mp3')],
  film: [film(1)], films: [film(1), film(2)], paper: [paper(1)], papers: [paper(1), paper(2)], mixed: [paper(1), film(1), photo(2), sealed(1)], filmAndPhoto: [film(1), photo(1)],
  sealed: [sealed(1)], sealeds: [sealed(1), sealed(2)], unsealed: [sealed(1, { isSealed: false, thumbnailUrl: null, filename: 'X.ZKE' })], zkeImage: [photo(1, { filename: 'a.webp.zkE' })], lost: [sealed(1, { thumbnailUrl: null }), sealed(2)], onlyLost: [sealed(1, { thumbnailUrl: null })],
  far: [sealed(1, { thumbnailUrl: long(150, '.webp.zke') })], farPhoto: [photo(1, { thumbnailUrl: long(3000, '.webp') })],
};
const beside = (address) => E2EE_PUSH_MAX - (site.length + address.length + 24);
const cipher = (length) => [['zkE2EE/3:', 1], ['Q', length - 9]];
/** Pieces, and how often each. */
const texts = {
  nothing: [], hi: [['look at this', 1]], spaces: [[' \n', 1]], odd: [['"a"\\\t\u0001\u007f\u2028\ufeff', 1]], fits: [['x', 230]], tooLong: [['x', 231]], flowers: [['\u{1f337}', 130]], flowersAt: [['x', 1], ['\u{1f337}', 130]], short: [['long ', 9]], hidden: [['the end: ||the cook did it|| and ||more||', 1]], hiddenLater: [['x', 224], ['||the cook did it||', 1]], hiddenLong: [['||', 1], ['x', 300], ['||', 1]],
  sealed: cipher(129), looksSealed: [['zkE2EE/', 1]], sealedLater: [[' zkE2EE/3:AA', 1]], upper: [['ZKE2EE/3:AA', 1]], full: cipher(E2EE_PUSH_MAX), over: cipher(E2EE_PUSH_MAX + 1),
  besideOne: cipher(beside('/cdn/401/thumb.webp.zke')), overOne: cipher(beside('/cdn/401/thumb.webp.zke') + 1), besideFar: cipher(beside(long(150, '.webp.zke'))), overFar: cipher(beside(long(150, '.webp.zke')) + 1),
};

const cases = [];
const add = (place, author, text, which, isPrivate = false) => cases.push([place, author, text, which, isPrivate]);
for (const text of Object.keys(texts)) for (const which of ['none', 'photo', 'sealed']) add('dm', 'ari', text, which);
for (const which of Object.keys(files)) for (const text of ['nothing', 'hi', 'sealed']) for (const place of ['dm', 'general']) add(place, 'ari', text, which);
for (const place of Object.keys(places)) for (const text of ['hi', 'fits', 'tooLong', 'flowers']) add(place, 'plain', text, 'photo', true);
for (const text of ['besideFar', 'overFar', 'full', 'flowers']) for (const which of ['far', 'farPhoto', 'none']) add('wide', 'wide', text, which);
for (let n = 0; n < Number(many); n++) add(one(Object.keys(places)), one(Object.keys(authors)), one(Object.keys(texts)), one(Object.keys(files)), random(2) === 1);

const [channelId, messageId, authorId] = [123456789012345678n, 9223372036854775807n, 5n];
const badge = 9999;
const written = cases.map(([place, author, text, which, conversationE2ee]) => {
  const { kind, guild, name = null, nsfw = false } = places[place];
  const content = texts[text].map(([piece, times]) => piece.repeat(times)).join('');
  const [authorName, authorAvatarUrl] = authors[author];
  const say = buildMessagePush({
    isDM: !guild, isGroupDM: kind === 'group_dm', channelId, guildId: guild ? BigInt(guild) : null, channelName: name, nsfw, messageId, authorId, authorName, authorAvatarUrl, content, conversationE2ee, publicUrl: site,
    voiceMessage: /voice/i.test(which), attachments: files[which].map(({ isSealed, ...file }) => ({ ...file, encryptedThumbnail: isSealed })),
  });
  const [shown, hidden, usual] = [{ showPreview: true }, { showPreview: false }, {}].map((r) => say({ ...r, badge }));
  const isShown = JSON.stringify(usual) === JSON.stringify(shown);
  if (!isShown) deepStrictEqual(usual, hidden);
  const { isE2EE } = shown.data;
  const { url, tag, kind: is, collapseId } = shown;
  if (!guild) deepStrictEqual(hidden, { title: 'New message', body: 'Open app to see message.', url, tag, kind: is, collapseId, badge, data: { channelId: tag, messageId: `${messageId}`, isE2EE } });
  const { data } = buildFcmMessage(shown, 'a phone');
  // How long each is says that nothing else is different.
  const sizes = [buildApnsPayload(shown), JSON.stringify(data), webPushBody(shown)].map((json) => Buffer.byteLength(json));
  const kept = [JSON.parse(buildApnsPayload(shown)), data].map((all) => Object.keys(shown.data).filter((key) => key in all).length);
  if (shown.data.e2ee) shown.data.e2ee = 'the text';
  return [place, author, text, which, conversationE2ee, { shown, isShown, sizes, kept }];
});

const lines = (list) => `[\n${list.map((entry) => JSON.stringify(entry)).join(',\n')}\n]`;
writeFileSync(file, `{"site": ${JSON.stringify(site)}, "places": ${JSON.stringify(places)}, "authors": ${JSON.stringify(authors)},\n"texts": ${JSON.stringify(texts)},\n"files": ${JSON.stringify(files)},\n"cases": ${lines(written)}}\n`);
process.exit(0);
