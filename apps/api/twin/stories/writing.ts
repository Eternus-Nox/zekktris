/**
 * What people write apart from sending a message: edits, threads, posts. They
 * have to pass the same gates.
 */
import { Permissions as P } from '@zekktris/shared/permissions';
import type { Story } from '../twin';
import type { Person, Town, World } from '../world';

const HOUR = 3_600_000;
export const SITE = 'https://site.93-184-216-34.test';
const FRESH = 'only just written';

export const writers = ({ olga, adam, mona, nick, nora, pete, timo, otto, bea, kid, stan, mute, hush, lena, bob, family }: Town) =>
  [olga, adam, mona, nick, nora, pete, timo, otto, bea, kid, stan, mute, hush, lena, bob, family.kim, family.unsaid];

export const places = ({ channels, thread, threads, area, dms }: Town) => [...Object.values(channels), thread, ...Object.values(threads), area, ...Object.values(dms)];

/** They wrote it a moment ago, however long the run takes. */
function writeFresh(world: World, whoever: Person[], where: string[]): void {
  for (const channel of where) for (const who of whoever) world.message(channel, who, FRESH, { created_at: world.at(24 * HOUR) });
}

/** The address of one's fresh message in a channel. */
const fresh = (world: World, who: Person, channel: string): string =>
  `/channels/${channel}/messages/${String(world.tables.get('messages')!.find((row) => row.content === FRESH && row.author_id === who.id && row.channel_id === channel)?.id)}`;

/** Things to say that mean something to the server. */
export const texts = ({ mona, nick, nora, bea, ban, dan, pete, kid, roles, garden, meadow, channels }: Town): string[] => [
  'now it says this',
  `<@${nick.id}> <@!${mona.id}><@${nick.id}> <@${bea.id}> <@${ban.id}> <@${dan.id}> <@${pete.id}> <@${kid.id}> <@${nora.id}>`,
  `<@&${roles.club}> <@&${roles.quiet}> <@&${garden}> <@&${meadow}> <@&${roles.club}> <@0> <@99999999999999999999> <@123456789012345678901> <@&1> <@-5> <@ 5> <#${channels.general}>`,
  'look, @everyone',
  'here.@here, x@everyone, @ everyone, @hereby',
  'zkE2EE/1:AAAA',
  '',
  ' \n ',
  '\u00a0@here\u00e9',
  '\u200b@everyone',
  '\ufeff@everyone_else @here',
  `see ${SITE}/card, <${SITE}/title> and ${SITE}/none`,
  'zkE2EE/x:AAAA',
  'It says roses',
];

const everywhere: Story = {
  name: 'writing: everyone edits what they have just written',
  more(world, town) {
    world.member(town.garden, town.family.kim);
    writeFresh(world, writers(town), places(town));
    for (const word of ['roses', 'says']) world.add('child_watch_words', { child_id: town.kid.id, word });
  },
  async tell({ get, patch, page, again, world, town }) {
    page(`${SITE}/card`, { headers: { 'content-type': 'text/html' }, body: '<title>A card</title><meta property="og:image" content="/i.png">' });
    page(`${SITE}/title`, { headers: { 'content-type': 'text/html' }, body: '<title>Only a title</title>' });
    const says = texts(town);
    let n = 0;
    const inside = world.tables.get('dm_recipients')!;
    for (const channel of places(town)) {
      const isDm = inside.some((row) => row.channel_id === channel);
      // Into a DM of others comes one, to see that they can't.
      for (const who of writers(town).filter((one) => !isDm || one === town.mona || inside.some((row) => row.channel_id === channel && row.user_id === one.id))) {
        again('message-edit');
        const path = fresh(world, who, channel);
        const { status } = await patch(who, path, { content: says[n++ % says.length]! });
        if (status === 200 && n % 3 === 0) await patch(who, path, { content: says[(n * 5) % says.length]! });
      }
      await get(town.nick, `/channels/${channel}/messages?limit=30`);
    }
    // Some of them are encrypted, and in some a guardian reads along.
    for (const { channel_id, user_id } of inside) {
      const who = writers(town).find((one) => one.id === user_id);
      if (!who) continue;
      again('message-edit');
      await patch(who, fresh(world, who, String(channel_id)), { content: 'zkE2EE/2:BBBB' });
    }
  },
};

const whose: Story = {
  name: "writing: nobody edits others' words, nor their own from an hour ago",
  more(world, { olga, adam, mona, nick, nora, stan, bob, kid, channels, dms }) {
    writeFresh(world, [olga, adam, mona, nick, nora, stan, bob, kid], [channels.general, dms.open, dms.child]);
    for (const more of [{ type: 'system_call' }, { type: 'reply' }, { deleted_at: world.at(0) }, { expires_at: world.at(0), expire_after_seconds: 5 }]) {
      world.message(dms.open, nick, `new, ${JSON.stringify(more)}`, { created_at: world.at(24 * HOUR), ...more });
    }
  },
  async tell({ get, patch, change, again, world, town }) {
    const { olga, adam, mona, nick, nora, stan, bob, kid, channels, dms } = town;
    const all = world.tables.get('messages')!;
    for (const who of [olga, adam, mona, nick, nora, stan, bob]) {
      for (const channel of [channels.general, channels.club, channels.gone, dms.open, dms.shy]) {
        for (const { id } of all.filter((row) => row.channel_id === channel && row.content !== FRESH).slice(0, 45)) {
          again('message-edit');
          await patch(who, `/channels/${channel}/messages/${id}`, { content: 'better' });
        }
      }
      // Somewhere else than where it is.
      await patch(who, fresh(world, who, channels.general).replace(channels.general, channels.lobby), { content: 'over there' });
    }
    // For a minute, and longer for whoever looks after a server, but only there.
    for (const [who, channel] of [[nick, channels.general], [mona, channels.general], [adam, channels.general], [olga, channels.general], [stan, channels.general], [nick, dms.open], [nora, dms.open], [kid, dms.child]] as const) {
      const path = fresh(world, who, channel);
      for (const ago of [50, 70]) {
        await change(`UPDATE messages SET created_at = '${new Date(Date.now() - ago * 1000).toISOString()}' WHERE id = ${path.split('/').at(-1)}`);
        await patch(who, path, { content: `after ${ago} seconds` });
      }
    }
    await get(nick, `/channels/${dms.open}/messages`);
  },
};

const wrong: Story = {
  name: 'writing: edits with something wrong',
  more(world, { nick, channels, dms }) {
    writeFresh(world, [nick], [channels.general, dms.open]);
  },
  async tell({ patch, world, town: { nick, channels, dms } }) {
    const path = fresh(world, nick, channels.general);
    await patch(nick, path, { content: 'what I meant' }, { shaken: true, fresh: ['message-edit'] });
    for (const length of [3999, 4000, 4001]) await patch(nick, path, { content: 'é'.repeat(length) });
    await patch(nick, path, { content: '🌷'.repeat(2000) });
    await patch(nick, path, { content: '🌷'.repeat(2001) });
    // More than anyone changes their mind.
    for (let n = 0; n < 34; n++) await patch(nick, fresh(world, nick, dms.open), { content: `no, ${n}` });
  },
};

const previews: Story = {
  name: 'writing: the previews of an edited message',
  more(world, { garden, nick, dms, channels }) {
    const plain = world.channel(garden, 'guild_text', 'no previews');
    world.override(plain, 'role', garden, 0n, P.EMBED_LINKS);
    writeFresh(world, [nick], [plain, channels.general, dms.open]);
  },
  async tell({ get, patch, page, world, town: { nick, channels, dms } }) {
    const at = (path: string) => `${SITE}${path}`;
    page(at('/card'), { headers: { 'content-type': 'text/html' }, body: '<title>A "card"</title><meta property="og:description" content="What it is about"><meta property="og:image" content="/i.png">' });
    page(at('/film'), { headers: { 'content-type': 'text/html' }, body: '<title>A film</title><meta property="og:video" content="/v.mp4"><meta property="og:image" content="https://10-0-0-1.test/i.png">' });
    page(at('/nothing'), { headers: { 'content-type': 'text/html' }, body: '<p>…</p>' });
    const plain = String(world.tables.get('channels')!.find(({ name }) => name === 'no previews')!.id);
    for (const channel of [channels.general, dms.open, plain]) {
      for (const content of [
        `a link: ${at('/card')}`, `the same, and one more: ${at('/card')} ${at('/film')}`, `twice ${at('/card')} ${at('/card')}`, 'none any more', '',
        `${at('/nothing')} and ${at('/none')}`, `${at('/film')} last`, `${at('/nothing')} first, ${at('/card')} then`,
        [1, 2, 3, 4, 5, 6].map((n) => at(`/card?${n}`)).join(' '), 'http://10-0-0-1.test/ and https://localhost/',
      ]) {
        await patch(nick, fresh(world, nick, channel), { content });
      }
      await get(nick, `/channels/${channel}/messages?limit=5`);
    }
  },
};

/** Ones to hang a thread on, or not. */
const anchors: Story['more'] = (world, { nick, mona, garden, family, channels }) => {
  world.member(garden, family.kim);
  for (const [content, more] of [
    ['about roses\n\n  and \u00a0\u200b tulips\t', {}], [`${'x'.repeat(49)}🌷 and more`, {}], [`${'é'.repeat(48)}🌷🌷`, {}], [' \n ', {}], ['', {}],
    ['a word @everyone <@1>', {}], ['deleted since', { deleted_at: world.at(0) }], ['too late since', { expires_at: world.at(0), expire_after_seconds: 5 }],
  ] as const) world.message(channels.general, nick, content, more);
  world.message(channels.club, mona, 'for the club');
};

const threads: Story = {
  name: 'writing: threads',
  more: anchors,
  async tell({ get, post, atOnce, world, town }) {
    const { nick, mona, adam, garden, channels, dms, messages, thread } = town;
    const all = world.tables.get('messages')!;
    const newest = (channel: string, back = 1) => String(all.filter((row) => row.channel_id === channel).at(-back)?.id ?? messages.hello);
    let n = 0;
    for (const who of writers(town)) {
      for (const channel of places(town)) await post(who, `/channels/${channel}/messages/${newest(channel)}/threads`, n++ % 2 ? {} : { name: `about ${n}` });
    }
    // What it is called when nobody says.
    for (let back = 1; back <= 10; back++) await post(nick, `/channels/${channels.general}/messages/${newest(channels.general, back)}/threads`, {});
    for (const id of [...Object.values(messages), newest(channels.lobby), newest(channels.gone)]) await post(mona, `/channels/${channels.general}/messages/${id}/threads`, {});
    for (const name of ['x', 'x'.repeat(100), 'x'.repeat(101), `${'x'.repeat(98)}🌷`, ' ', '\n', '🌷'.repeat(50), 'a\u0000b']) {
      await post(adam, `/channels/${channels.empty}/messages/${messages.hello}/threads`, { name });
      await post(adam, `/channels/${channels.busy}/messages/${newest(channels.busy, 70 - name.length % 60)}/threads`, { name });
    }
    await post(nick, `/channels/${thread}/messages/${newest(thread)}/threads`, {});
    await post(nick, `/channels/${dms.open}/messages/${newest(dms.open)}/threads`, {});
    await atOnce(4, nick, 'POST', `/channels/${channels.lobby}/messages/${newest(channels.lobby, 2)}/threads`, { name: 'who is first' });
    await post(nick, `/channels/${channels.lobby}/messages/${newest(channels.lobby, 2)}/threads`, { name: 'too late' }, { shaken: true });
    await get(nick, `/guilds/${garden}/channels`);
  },
};

const posts: Story = {
  name: 'writing: posts in a forum',
  more(world, { garden, roles, family }) {
    world.member(garden, family.kim);
    const club = world.channel(garden, 'guild_forum', 'for the club');
    world.override(club, 'role', garden, 0n, P.VIEW_CHANNEL);
    world.override(club, 'role', roles.club, P.VIEW_CHANNEL | P.MENTION_EVERYONE, 0n);
  },
  async tell({ get, post, change, world, town }) {
    const { nick, mona, nora, olga, garden, channels, dms } = town;
    const club = String(world.tables.get('channels')!.find(({ name }) => name === 'for the club')!.id);
    const says = texts(town);
    let n = 0;
    for (const channel of [channels.forum, club, channels.general, channels.voice, channels.gone, channels.link, channels.club, town.thread, dms.open, dms.group]) {
      for (const who of writers(town)) await post(who, `/channels/${channel}/posts`, { title: `Post ${n}`, content: says[n++ % says.length]! || 'x' });
    }
    for (const content of says) for (const who of [mona, nora]) await post(who, `/channels/${club}/posts`, { title: 'Said here', content });
    for (const autoArchiveMinutes of [60, 1440, 4320, 10080, 0, 61, '60', null]) await post(nick, `/channels/${channels.forum}/posts`, { title: 'For how long', content: 'x', autoArchiveMinutes });
    for (const title of ['', ' ', 'x'.repeat(100), 'x'.repeat(101), `${'x'.repeat(98)}🌷`, '@everyone', '🌷'.repeat(51)]) await post(nick, `/channels/${channels.forum}/posts`, { title, content: 'x' });
    for (const length of [4000, 4001]) await post(nick, `/channels/${channels.forum}/posts`, { title: 'long', content: 'é'.repeat(length) });
    await post(nick, `/channels/${channels.forum}/posts`, { title: 'A post', content: 'What it says', autoArchiveMinutes: 60 }, { shaken: true });
    // One in half a minute, but for whoever looks after it. The first is an hour old.
    await change(`UPDATE channels SET rate_limit_per_user = 30 WHERE id IN (${channels.forum}, ${club})`);
    for (const who of [nick, nick, mona, mona, olga, olga]) for (const channel of [channels.forum, club]) await post(who, `/channels/${channel}/posts`, { title: 'Again', content: 'and again' });
    // One that couldn't be sent in the end doesn't count.
    await change(`UPDATE messages SET deleted_at = created_at WHERE author_id = ${nick.id} AND channel_id IN (SELECT id FROM channels WHERE parent_id = ${channels.forum})`);
    for (const who of [nick, nick]) await post(who, `/channels/${channels.forum}/posts`, { title: 'Again', content: 'and again' });
    await change(`UPDATE channels SET deleted_at = now() WHERE parent_id = ${channels.forum}`);
    for (const who of [nick, nick]) await post(who, `/channels/${channels.forum}/posts`, { title: 'Again', content: 'and again' });
    await get(nick, `/channels/${channels.forum}/posts`);
    await get(nick, `/guilds/${garden}/channels`);
  },
};

export default [everywhere, whose, wrong, previews, threads, posts] satisfies Story[];
