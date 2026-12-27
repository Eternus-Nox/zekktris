/**
 * What may not be said: words that nobody may use anywhere, and the rules a
 * server makes for itself. Tried by every way to say something.
 */
import type { Json } from '../json';
import type { Row } from '../side';
import type { Story, Twin } from '../twin';
import type { Person, Town, World } from '../world';
import { LIMITS, address, hook } from './webhooks';

const DAY = 24 * 3_600_000;
const words = (patterns: string[], more: Row = {}): Row => ({ rule_type: 'word_blocklist', patterns, ...more });
const links = (patterns: string[], more: Row = {}): Row => ({ rule_type: 'link_filter', patterns, ...more });
const NOTES = { action: 'log_only' };
const LONG = 'x'.repeat(199);

/** Of each server its rules, the oldest first, and what is said there. */
const HOUSES: Record<string, { rules: Row[]; says: string[] }> = {
  words: {
    rules: [
      words(['daisy', 'weed'], NOTES),
      words([' weed ', '', '  ', 'two words', 'a.b', 'straße', 'ΣΑΣ', 'ﬅ', 'é "x"', '🌷', LONG, 'kelvin']),
      words(['nettle'], { action: 'block_and_timeout', timeout_seconds: 60 }),
      words(['thorn'], { action: 'block_and_timeout' }),
      words(['off'], { enabled: false }),
    ],
    says: [
      'a daisy', 'a weed', 'WEED!', 'seaweeds', 'a daisy and a weed', 'a daisy and a nettle', 'a nettle', 'a thorn', 'off', 'two  words', '(TWO WORDS)', 'a.b', 'axb', 'STRASSE', 'Straẞe', 'σας', 'σασ', 'ﬆ',
      'É "X"?', 'e\u0301 "x"', 'a 🌷 b', 'a🌷b', LONG, `${LONG}x`, 'weed\u0301', 'we\u00aded', 'weed_', 'ｗｅｅｄ', '\u212aelvin', `${'🌷'.repeat(39)}xx weed`, '🌷🌷', '\u0130 weed',
    ],
  },
  links: {
    rules: [links(['bad.test', ' Worse.Test ', 'x.co', '']), links(['ZK:invite '], { name: 'invites' }), links(['com'], NOTES)],
    says: [
      'see https://bad.test/x', 'BAD.TEST', 'sub.bad.test.', 'notbad.test', 'bad.test:80', 'sam@bad.test', 'https://good.test/?to=https://bad.test', 'https://good.test/a bad.test', 'x.co', 'ax.co', 'WORSE.test', '..-bad.test', '..-.test',
      'bad.test.good.test', 'bad.test1', 'bad.t', 'here.test/invite/a', 'https://here.test/a/INVITE/', 'here.test/a /invite/b', 'here.test/invites/', 'a.com', 'münchen.com', 'bäd.test', 'bad.tést', `${'a'.repeat(300)}.bad.test`, `${'b.'.repeat(200)}bad.test`,
    ],
  },
  mentions: {
    rules: [
      { rule_type: 'mention_spam', threshold: null }, { rule_type: 'mention_spam', threshold: 0 }, { rule_type: 'mention_spam', threshold: 3 }, { rule_type: 'mention_spam', threshold: 2, ...NOTES },
    ],
    says: ['<@1>', '<@1> <@2>', '<@1> <@2> <@3>', '<@!1><@&2>@here', '@everyone @here @everyone', 'x@heres@here', '<@1> <@> <@&x> <@2>', '@Everyone @HERE <@1> <@1>', '@everyone'],
  },
  repeats: {
    rules: [
      { rule_type: 'repeat_message', threshold: 3, window_seconds: null }, { rule_type: 'repeat_message', threshold: null, window_seconds: 60 },
      { rule_type: 'repeat_message', threshold: 4, window_seconds: 60 }, { rule_type: 'repeat_message', threshold: 3, window_seconds: 60, ...NOTES },
    ],
    says: ['Again', 'AGAIN\n', 'something else', '', ' ', 'ÄGAIN', 'three times', 'long ago'],
  },
  /** One is one too many, if anything else was said. */
  silence: { rules: [{ rule_type: 'repeat_message', threshold: 1, window_seconds: 60 }], says: ['a', 'b', ' '] },
  /** Mona may, and in the back everyone. */
  friendly: { rules: [words(['weed'], { exempt: true }), words(['weed'], { ...NOTES, exempt: true }), words(['nettle'])], says: ['a weed', 'a nettle'] },
  /** Only the oldest are looked at. */
  many: { rules: Array.from({ length: 27 }, (_, n) => words([`w${n}`])), says: ['w0', 'w24', 'w25', 'w26 w24'] },
};

/** In a server that everyone who says something here is in. */
function passedOn(world: World, { olga, nick, mona, bea }: Town): void {
  const guild = world.guild('anything goes', olga);
  for (const who of [nick, mona, bea]) world.member(guild, who);
  world.message(world.channel(guild, 'guild_text', 'here'), olga, 'to be passed on');
}

/** In each: olga's, with nick, mona who helps, bea, who is in a call, and nora, who has never said anything. */
const built: Story['more'] = (world, town) => {
  const { olga, nick, nora, mona, bea } = town;
  passedOn(world, town);
  for (const [name, { rules }] of Object.entries(HOUSES)) {
    const guild = world.guild(name, olga);
    const helper = world.role(guild, 'Helper', 0n, 1);
    for (const who of [nick, nora, bea]) world.member(guild, who);
    world.member(guild, mona, [helper]);
    const front = world.channel(guild, 'guild_text', 'front');
    const back = world.channel(guild, 'guild_text', 'back');
    world.channel(guild, 'guild_forum', 'posts');
    if (name === 'words') world.talks(bea, world.channel(guild, 'guild_voice', 'talk'));
    for (const channel of [front, back]) {
      world.message(channel, olga, 'to hang a thread on');
      for (const who of [nick, mona, bea]) {
        world.message(channel, who, 'to be edited', { created_at: world.at(DAY) });
        hook(world, guild, channel, who);
      }
    }
    for (const [i, content] of [' again ', 'AGAIN', 'ägain', 'ÄGAIN', 'three times', 'Three Times', 'THREE TIMES'].entries()) {
      world.message(i % 2 ? front : back, nick, content, { created_at: world.at(DAY), ...(content === 'Three Times' ? { deleted_at: world.at(DAY) } : content === 'THREE TIMES' ? { deleted_at: world.at(DAY + 1) } : {}) });
    }
    for (let n = 0; n < 4; n++) world.message(front, nick, 'long ago', { created_at: world.at(-DAY) });
    for (const { exempt, ...rule } of rules) {
      const except = exempt ? { exempt_role_ids: [world.id(), helper], exempt_channel_ids: [back] } : {};
      world.add('automod_rules', { id: world.id(), guild_id: guild, name: `No ${String(rule.rule_type)}`, created_at: world.at(-DAY), updated_at: world.at(-DAY), ...except, ...rule });
    }
  }
};

/** Says it by every way there is, in a server or in a channel of it. */
async function say({ patch, post, again, change, world }: Twin, who: Person, { guild, channel }: { guild: string; channel: string }, text: string): Promise<void> {
  const find = (table: string, is: Row) => String(world.tables.get(table)!.find((row) => Object.entries(is).every(([key, value]) => row[key] === value))!.id);
  const [place, posts] = [find('channels', { guild_id: guild, name: channel }), find('channels', { guild_id: guild, name: 'posts' })];
  const may = () => change(`UPDATE guild_members SET communication_disabled_until = NULL WHERE guild_id = ${guild}`);
  const messages = `/channels/${place}/messages`;
  again('message-edit');
  await patch(who, `${messages}/${find('messages', { channel_id: place, author_id: who.id, content: 'to be edited' })}`, { content: text });
  await may();
  await post(who, messages, { content: text });
  await may();
  await post(who, messages, { poll: { question: 'Which?', options: ['this', text.slice(0, 80) || 'that'], durationHours: 1 } });
  await may();
  // Said by somebody else, where nobody minded.
  const elsewhere = find('messages', { content: 'to be passed on' });
  await change(`UPDATE messages SET content = '${text.replaceAll("'", "''")}' WHERE id = ${elsewhere}`);
  await post(who, messages, { forwardFromMessageId: elsewhere });
  await may();
  if (text) await post(who, `${messages}/${find('messages', { channel_id: place, content: 'to hang a thread on' })}/threads`, { name: text });
  await may();
  if (text) await post(who, `/channels/${posts}/posts`, { title: 'A post', content: text });
  await may();
  if (text && text.length <= 100) await post(who, `/channels/${posts}/posts`, { title: text, content: `about it, ${text.length}` });
  await may();
  const theirs = address(world, { channel_id: place, created_by: who.id });
  again(...LIMITS);
  if (text) await post(null, theirs, { content: text });
  await post(null, theirs, { content: 'a card', embeds: [{ title: text.slice(0, 256), fields: [{ name: '', value: text.slice(-1024) }] }, { image: { url: `https://${text}` } }] });
}

const rules: Story = {
  name: 'rules: what each server lets nobody say',
  more: built,
  async tell(twin) {
    const { post, again, world, town: { nick, nora, mona, bea } } = twin;
    for (const [name, { says }] of Object.entries(HOUSES)) {
      const guild = String(world.tables.get('guilds')!.find((row) => row.name === name)!.id);
      for (const text of says) await say(twin, nick, { guild, channel: 'front' }, text);
      if (name === 'friendly') for (const text of says) for (const who of [mona, nick]) for (const channel of ['front', 'back']) await say(twin, who, { guild, channel }, text);
      if (name === 'words') await say(twin, bea, { guild, channel: 'front' }, 'a nettle');
      const hers = (who: Person) => address(world, { created_by: who.id, channel_id: String(world.tables.get('channels')!.find((row) => row.guild_id === guild && row.name === 'front')!.id) });
      if (name === 'links') {
        // A card has several, and any of them can be the only one that is no good.
        const url = 'https://bad.test/i.png';
        for (const card of [{ url }, { image: { url } }, { thumbnail: { url } }, { author: { name: 'x', url } }, { author: { name: 'x', icon_url: url } }, { footer: { text: 'x', icon_url: url } }] as Array<{ [key: string]: Json }>) {
          again(...LIMITS);
          await post(null, hers(nick), { embeds: [{ title: 'x', ...card }] });
        }
      }
      if (name === 'repeats') {
        // What her webhook says again and again doesn't count for her.
        for (let n = 0; n < 5; n++) {
          again(...LIMITS);
          await post(null, hers(mona), { content: 'over and over' });
        }
        await say(twin, mona, { guild, channel: 'front' }, 'over and over');
      }
      if (name === 'silence') {
        const posts = String(world.tables.get('channels')!.find((row) => row.guild_id === guild && row.name === 'posts')!.id);
        await say(twin, bea, { guild, channel: 'front' }, 'said for the first time');
        for (const content of ['her first words', 'her second ones']) await post(nora, `/channels/${posts}/posts`, { title: 'A post', content });
      }
    }
  },
};

const listed: Story['more'] = (world, town) => {
  const { garden, nick, mona, channels } = town;
  passedOn(world, town);
  const list = { slug: 'blocked', snail: 'watch', 'zwei wörter': 'blocked', 'a.b': 'blocked', 'çà': 'watch', worm: 'unknown', '🐌': 'blocked', 'snail and slug': 'watch', 'snail shell': 'watch' };
  for (const [word, severity] of Object.entries(list)) world.add('security_banned_words', { word, severity });
  world.message(channels.general, null, 'to hang a thread on');
  for (const who of [nick, mona]) {
    world.message(channels.general, who, 'to be edited', { created_at: world.at(DAY) });
    hook(world, garden, channels.general, who);
  }
  world.channel(garden, 'guild_forum', 'posts');
};

const LISTED = [
  'a slug here', 'SLUG!', 'slugs', 'éslug', 'slug\u0301', '_slug', 'sl\u00adug', 'ｓｌｕｇ', '\u017flug', 'a snail', 'Snail and SLUG', 'a snail and a slug', 'slug a.b', 'Snail Shell', 'zwei  wörter', 'ZWEI WÖRTER', 'a.b', 'aXb', 'ÇÀ', 'c\u0327a\u0300', 'the worm', 'a🐌b', 'a snail with a weed',
  `${'🌷'.repeat(249)}x snail`, `${'🌷'.repeat(249)}xy slug`, 'zkE2EE/1:slug', 'snail', '',
];

const nobody: Story = {
  name: 'rules: words that nobody may say anywhere',
  // The servers look at the list a few times a minute. Now they start anew.
  settings: { TWIN_STORY: 'words' },
  more: listed,
  async tell(twin) {
    const { change, get, post, patch, again, world, town: { nick, mona, garden, dms } } = twin;
    for (const text of LISTED) await say(twin, nick, { guild: garden, channel: 'general' }, text);
    await say(twin, mona, { guild: garden, channel: 'general' }, 'a slug');
    // Nobody reads along here.
    const inDm = String(world.tables.get('messages')!.find((row) => row.channel_id === dms.open && row.content === 'read')!.id);
    await change(`UPDATE messages SET created_at = '${world.at(DAY)}' WHERE id = ${inDm}`);
    again('message-edit');
    await patch(nick, `/channels/${dms.open}/messages/${inDm}`, { content: 'a slug' });
    await post(nick, `/channels/${dms.open}/posts`, { title: 'a slug', content: 'a snail' });
    await get(nick, `/channels/${dms.open}/messages`);
    await change('DELETE FROM security_banned_words');
  },
};

const unlisted: Story = {
  name: 'rules: words when nobody looks for them',
  settings: { TWIN_STORY: 'no words' },
  more: listed,
  async tell(twin) {
    const { change, town: { nick, garden } } = twin;
    await change('UPDATE security_config SET word_filter_enabled = false');
    for (const text of ['a slug here', 'a snail', 'a weed']) await say(twin, nick, { guild: garden, channel: 'general' }, text);
    await change('UPDATE security_config SET word_filter_enabled = true; DELETE FROM security_banned_words');
  },
};

const tooMuch: Story = {
  name: 'rules: too much at once',
  settings: { TWIN_STORY: 'too much' },
  alone: 'each program counts for itself how much somebody writes',
  more: built,
  async tell(twin) {
    const { change, post, patch, again, world, town: { nick, nora, bea, mona } } = twin;
    await change('UPDATE security_config SET spam_enabled = true, spam_max_messages = 3, spam_window_seconds = 20, spam_cooldown_seconds = 100');
    const guild = String(world.tables.get('guilds')!.find((row) => row.name === 'many')!.id);
    const [front, posts] = ['front', 'posts'].map((name) => String(world.tables.get('channels')!.find((row) => row.guild_id === guild && row.name === name)!.id));
    const anchor = String(world.tables.get('messages')!.find((row) => row.channel_id === front && row.content === 'to hang a thread on')!.id);
    const own = String(world.tables.get('messages')!.find((row) => row.channel_id === front && row.author_id === nick.id && row.content === 'to be edited')!.id);
    for (let n = 1; n <= 6; n++) {
      again('message-edit');
      // An edit isn't one more.
      await patch(nick, `/channels/${front}/messages/${own}`, { content: `edit ${n}` });
      if (n % 2) await post(nick, `/channels/${front}/messages/${anchor}/threads`, { name: `about ${n}` });
      else await post(nick, `/channels/${posts}/posts`, { title: `Post ${n}`, content: 'x' });
      // What is refused for its words counts all the same.
      await post(bea, `/channels/${posts}/posts`, { title: 'w1', content: 'x' });
    }
    await post(mona, `/channels/${posts}/posts`, { title: 'Everyone for themselves', content: 'x' });
    // The same send again is no other one, also if it was refused.
    for (const nonce of ['one', 'one', 'one', 'one', 'two', 'three', 'four']) await post(nora, `/channels/${front}/messages`, { content: nonce === 'one' ? 'w1' : nonce, nonce });
    await change('UPDATE security_config SET spam_enabled = false, spam_max_messages = 8, spam_window_seconds = 10, spam_cooldown_seconds = 600');
  },
};

export default [rules, nobody, unlisted, tooMuch] satisfies Story[];
