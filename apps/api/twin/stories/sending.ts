/** Sending a message: who may send what where, and who hears of it. */
import { Permissions as P } from '@zekktris/shared/permissions';
import { form } from '../form';
import type { Json } from '../json';
import { SECRET_OF_BOTS } from '../post-office';
import type { Answer } from '../side';
import type { Options, Story, Twin } from '../twin';
import type { Person, Town, World } from '../world';
import { inside } from './conversations';
import { SITE, places, texts, writers } from './writing';

type Body = { [key: string]: Json };

const HOUR = 3_600_000;
const to = (channel: string): string => `/channels/${channel}/messages`;
/** Not `now()` in SQL: the two databases would mean different moments. */
const before = (ms: number): string => `'${new Date(Date.now() - ms).toISOString()}'`;
const idOf = ({ json }: Answer): string => (json as { message?: { id: string } } | undefined)?.message?.id ?? '1';
const html = (body: string) => ({ headers: { 'content-type': 'text/html' }, body });

/** They have every badge there is. When a server looks for new ones is up to a
 *  clock of its own. */
async function decorate({ get, change, town }: Twin): Promise<void> {
  const { json } = await get(town.nick, '/users/@me/achievements');
  const badges = (json as { achievements: Array<{ id: string }> }).achievements.map(({ id }) => `'${id}'`);
  await change(`INSERT INTO user_achievements SELECT users.id, badge, '2026-01-01' FROM users, unnest(ARRAY[${badges}]) badge ON CONFLICT DO NOTHING`);
}

const everywhere: Story = {
  name: 'sending: everyone writes everywhere',
  more(world, { garden, family, kid }) {
    world.member(garden, family.kim);
    for (const word of ['roses', 'says']) world.add('child_watch_words', { child_id: kid.id, word });
  },
  async tell({ get, post, again, world, town }) {
    const says = texts(town);
    let n = 0;
    const recipients = world.tables.get('dm_recipients')!;
    for (const channel of places(town)) {
      const isDm = recipients.some((row) => row.channel_id === channel);
      for (const who of writers(town).filter((one) => !isDm || one === town.mona || recipients.some((row) => row.channel_id === channel && row.user_id === one.id))) {
        again('dm-send');
        await post(who, to(channel), { content: says[n % says.length]!, nonce: `n-${n++}` });
      }
      await get(town.nick, `${to(channel)}?limit=30`);
    }
    for (const { channel_id, user_id } of recipients) {
      const who = writers(town).find((one) => one.id === user_id);
      if (!who) continue;
      again('dm-send');
      await post(who, to(String(channel_id)), { content: 'zkE2EE/2:BBBB' });
    }
  },
};

const previews: Story = {
  name: 'sending: the previews under a message',
  more(world, { garden, channels, nick }) {
    world.override(world.channel(garden, 'guild_text', 'no previews'), 'role', garden, 0n, P.EMBED_LINKS);
    world.override(channels.lobby, 'member', nick.id, 0n, P.EMBED_LINKS);
  },
  async tell(twin) {
    const { get, post, page, world, town: { nick, nora, channels, dms, messages, sticker } } = twin;
    await decorate(twin);
    const at = (path: string) => `${SITE}${path}`;
    // Whatever waits for him there is answered with this one.
    for (const dm of [dms.open, dms.secret]) await post(nick, to(dm), { content: dm === dms.open ? 'hello' : 'zkE2EE/1:AA' });
    page(at('/card'), html('<title>A "card"</title><meta property="og:description" content="What it is about"><meta property="og:image" content="/i.png">'));
    page(at('/title'), html('<title>Only a title</title>'));
    page(at('/nothing'), html('<p>…</p>'));
    const plain = String(world.tables.get('channels')!.find(({ name }) => name === 'no previews')!.id);
    for (const channel of [channels.general, channels.lobby, plain, dms.open]) {
      for (const content of [`a link: ${at('/card')}`, `${at('/title')} and ${at('/card')} ${at('/none')}`, `||${at('/card')}|| or ${at('/title')}`, `||${at('/card')}||`, at('/nothing'), `\u00a0${at('/title')}\n`, 'http://10-0-0-1.test/', '']) {
        const body: Body = content ? { content } : channel === dms.open ? { forwardFromMessageId: messages.hello! } : { stickerId: sticker };
        await post(nick, to(channel), body);
        await post(nora, to(channel), body);
      }
      await get(nora, `${to(channel)}?limit=20`);
    }
    await post(nick, to(dms.secret), { content: 'zkE2EE/1:https://site.93-184-216-34.test/card' });
  },
};

const wrong: Story = {
  name: 'sending: with something wrong',
  async tell(twin) {
    const { post, again, town: { nick, bea, dms, channels, messages, sticker } } = twin;
    await decorate(twin);
    const open = to(dms.open);
    const sizes: Json = [null, { width: 3, height: 4, hasThumbnail: true }, {}];
    const [shaken, fresh] = [true, ['dm-send']];
    await post(nick, open, { content: 'hello', replyToId: null, notARead: false, attemptId: 'a_1-B', attachments: sizes }, { shaken, fresh });
    await post(nick, open, { nonce: 'n1', attemptId: 'a1', content: 'with a nonce' });
    for (const nonce of [null, 7, '', 'x'.repeat(64), 'x'.repeat(65), ['n']]) await post(nick, open, { content: 'a nonce', nonce });
    for (const attemptId of [null, 7, '', 'x'.repeat(64), 'x'.repeat(65), 'a b', 'é', ['n']]) {
      again('dm-send');
      await post(nick, open, { content: 'an attempt', nonce: `for ${JSON.stringify(attemptId)}`, attemptId });
    }
    again('dm-send');
    const poll = { question: 'Which?', options: ['this', 'that'], multipleChoice: true, durationHours: 1.5 };
    await post(nick, to(channels.general), { content: '', poll }, { shaken });
    await post(nick, to(channels.general), { stickerId: sticker }, { shaken });
    await post(nick, to(channels.general), { forwardFromMessageId: messages.hello }, { shaken });
    await post(nick, to(channels.general), { voiceMessage: { durationSeconds: 3, waveform: 'AAAA' } }, { shaken });
    for (const content of ['é'.repeat(3999), 'é'.repeat(4000), 'é'.repeat(4001), '🌷'.repeat(2000), '🌷'.repeat(2001), null, 5]) await post(nick, to(dms.shy), { content });
    // Whatever it says that it is.
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'Multipart/form-data; boundary=x', 'application/json; charset=latin1', '']) {
      await post(nick, to(dms.shy), { content: `as ${type}` }, { headers: { 'content-type': type } });
    }
    for (const raw of ['{"content":"cut', 'null', '[]', '"text"', '7', '', '{"content":"\\ud83c"}', '{"content":"a\\u0000b"}', '{"content":"one","content":"two"}']) {
      await post(nick, to(dms.shy), undefined, { raw: Buffer.from(raw), headers: { 'content-type': 'application/json' } });
    }
    // Faster than anyone writes.
    for (let n = 0; n < 23; n++) await post(bea, to(dms.shy), { content: `and ${n}` });
  },
};

const together: Story = {
  name: 'sending: answers, votes, stickers, and what others have said',
  more(world, { garden, channels, nick, nora, olga, meadow }) {
    const plain = { created_at: world.at(-HOUR) };
    world.add('stickers', { id: world.id(), guild_id: meadow, name: 'elsewhere', description: null, url: '/cdn/stickers/x.webp', animated: false, uploaded_by: olga.id, ...plain });
    world.message(channels.club, nora, 'soon gone', { expires_at: world.at(HOUR), expire_after_seconds: 7200, ...plain });
    world.message(channels.club, nick, 'a word that is no good elsewhere: weed', plain);
    // The rule against it doesn't count in the garden's first channel.
    world.channel(garden, 'guild_text', 'strict');
  },
  async tell({ get, post, again, world, town }) {
    const { nick, nora, mona, otto, channels, dms, messages, forwards, secret, sticker } = town;
    const row = (table: string, is: string, value: string) => String(world.tables.get(table)!.find((one) => one[is] === value)!.id);
    const strict = row('channels', 'name', 'strict');
    const weed = row('messages', 'content', 'a word that is no good elsewhere: weed');
    const all = world.tables.get('messages')!;
    const old = [...Object.values(messages), ...Object.values(forwards), secret, weed, row('messages', 'content', 'soon gone'), '1', '99999999999999999999'].map(String);

    for (const id of old) for (const channel of [channels.general, channels.club]) await post(nick, to(channel), { content: `to ${id === old[0]}`, replyToId: id });
    for (const [who, channel] of [[nick, dms.open], [nora, dms.open], [nick, dms.secret]] as const) {
      for (const { id } of all.filter((one) => one.channel_id === channel).slice(-8)) await post(who, to(channel), { content: channel === dms.secret ? 'zkE2EE/1:QQ' : 'an answer', replyToId: String(id) });
    }

    const others = Object.values(dms).flatMap((dm) => all.filter((one) => one.channel_id === dm).slice(-2)).map(({ id }) => String(id));
    const unseen = [channels.fresh, channels.busy, channels.gone].flatMap((channel) => all.filter((one) => one.channel_id === channel).slice(-1)).map(({ id }) => String(id));
    let n = 0;
    for (const forwardFromMessageId of [...old, ...others, ...unseen]) {
      for (const who of [nick, nora, mona]) {
        again('dm-send');
        const wheres = [channels.general, channels.club, strict, dms.open, dms.secret, dms.group];
        await post(who, to(wheres[n++ % wheres.length]!), { content: n % 4 ? '' : 'look at that', forwardFromMessageId });
      }
    }
    await post(nick, to(strict), { forwardFromMessageId: weed });
    await post(nick, to(channels.general), { forwardFromMessageId: weed });

    const question = 'Which "one"?';
    const long = '🌷'.repeat(40);
    const polls: Body[] = [
      { question, options: [' this ', 'that\n'] }, { question, options: ['this', ' this'] }, { question, options: ['this', ' '] }, { question: ' ', options: ['a', 'b'] }, { question, options: ['a', 'A'] },
      { question: '🌷'.repeat(150), options: [long, `${long} `] }, { question: '🌷'.repeat(151), options: ['a', 'b'] }, { question, options: [`${long}x`, 'b'] }, { question, options: [`${'x'.repeat(80)}`, 'b'], multipleChoice: true },
      { question, options: '123456789a'.split('') }, { question, options: '123456789ab'.split('') }, { question, options: ['only one'] }, { question: 'weed?', options: ['a', 'b'] }, { question, options: ['a', 'some weed'] },
    ];
    for (const poll of polls) {
      again('dm-send');
      await post(nick, to(strict), { poll: { durationHours: 24, ...poll } });
      await post(nick, to(dms.open), { content: 'please', poll: { durationHours: 1, ...poll } });
    }
    for (const durationHours of [0, 0.5, 1, 1.0001, 168, 168.5, '1']) await post(nora, to(channels.general), { poll: { question, options: ['a', 'b'], durationHours } });
    for (const channel of [dms.secret, dms.child, dms.kim]) for (const content of ['', 'zkE2EE/1:QQ']) await post(nick, to(channel), { content, poll: { question, options: ['a', 'b'], durationHours: 2 } });
    for (const who of [nick, nora]) await get(who, `${to(strict)}?limit=20`);

    const stickers = [sticker, ...world.tables.get('stickers')!.map(({ id }) => String(id)), '1'];
    for (const stickerId of stickers) for (const channel of [channels.general, channels.lobby, dms.open, dms.secret, String(town.thread)]) await post(nick, to(channel), { stickerId });
    // Two of these at once.
    const parts: Body[] = [
      { stickerId: sticker }, { forwardFromMessageId: messages.hello! }, { poll: { question, options: ['a', 'b'], durationHours: 1 } }, { voiceMessage: { durationSeconds: 1, waveform: 'A' } }, { replyToId: messages.hello! }, { content: 'words' },
    ];
    for (const [i, one] of parts.entries()) for (const other of parts.slice(i + 1)) await post(otto, to(channels.general), { ...one, ...other });
    await get(nora, `${to(channels.general)}?limit=50`);
  },
};

const twice: Story = {
  name: 'sending: the same once more',
  async tell(twin) {
    const { get, post, delete: remove, atOnce, change, again, town: { nick, nora, bea, mona, garden, dms, channels, messages, thread } } = twin;
    await decorate(twin);
    const send = async (who: Person, channel: string, body: Body) => idOf(await post(who, to(channel), body));
    for (const [who, other, channel] of [[nick, nora, dms.open], [nick, bea, dms.shy], [bea, nick, dms.shy], [nick, nora, channels.general], [nora, nick, thread]] as const) {
      again('dm-send');
      const nonce = `once in ${channel === dms.open}`;
      const id = await send(who, channel, { content: 'said once', nonce, attemptId: 'first' });
      for (const body of [{ content: 'said once', attemptId: 'second' }, { content: '' }, { content: 'something else' }, { stickerId: '1' }] as Body[]) await post(who, to(channel), { nonce, ...body });
      await post(other, to(channel), { content: 'mine', nonce });
      await post(who, to(channel === dms.open ? dms.shy : dms.open), { content: 'over there', nonce });
      // After it was read, too.
      await get(other, to(channel));
      await post(who, to(channel), { content: 'said once', nonce });
      await post(who, to(channel), { content: 'x'.repeat(4001), nonce });
      await remove(who, `${to(channel)}/${id}`);
      await post(who, to(channel), { content: 'said once', nonce });
    }
    for (const nonce of ['a\u0000b', 'é', ' ', '~', '\u007f', '🌷', 'x'.repeat(64)]) for (let n = 0; n < 2; n++) await post(nick, to(channels.general), { content: 'odd', nonce });
    // What stands in the way of a new one doesn't matter for one that is there.
    again('dm-send');
    const timed = await send(nick, dms.open, { content: 'for a while', nonce: 'timed' });
    await change(`UPDATE messages SET expires_at = ${before(60_000)} WHERE id = ${timed}`);
    await post(nick, to(dms.open), { content: 'for a while', nonce: 'timed' });
    await post(nick, to(channels.general), { content: 'now a word', nonce: 'word' });
    await post(nick, to(dms.shy), { content: 'before the end', nonce: 'last' });
    for (let n = 0; n < 21; n++) await post(nick, to(dms.shy), { content: `${n}` });
    await post(nick, to(dms.shy), { content: 'before the end', nonce: 'last' });
    await change(`UPDATE channels SET rate_limit_per_user = 60 WHERE id = ${channels.general}; UPDATE automod_rules SET exempt_channel_ids = '[]' WHERE guild_id = ${garden}`);
    for (const content of ['now a word', 'weed']) for (const nonce of ['word', 'another']) await post(nick, to(channels.general), { content, nonce });
    await change(`UPDATE guild_members SET communication_disabled_until = ${before(-HOUR)} WHERE guild_id = ${garden} AND user_id = ${nick.id}`);
    for (const nonce of ['word', 'another']) await post(nick, to(channels.general), { content: 'now a word', nonce });
    // Without a text: previews under it may be there for the second one, or not yet.
    for (const [who, channel] of [[mona, channels.club], [nora, dms.open]] as const) await atOnce(4, who, 'POST', to(channel), { forwardFromMessageId: messages.hello!, nonce: 'four' });
    for (const [who, channel] of [[nora, channels.general], [nora, dms.open], [bea, dms.shy]] as const) await get(who, `${to(channel)}?limit=60`);
  },
};

const slowly: Story = {
  name: 'sending: slow mode, and threads that rest',
  async tell({ get, post, delete: remove, change, atOnce, meanwhile, town }) {
    const { olga, mona, nick, nora, channels, garden, thread, threads } = town;
    const says = async (who: Person, channel: string, content: string) => idOf(await post(who, to(channel), { content }));
    await change(`UPDATE channels SET rate_limit_per_user = 3600 WHERE id IN (${channels.general}, ${channels.club}, ${thread})`);
    for (const who of [olga, mona, nick, nora, nora]) for (const channel of [channels.general, channels.club, thread]) await says(who, channel, 'slowly');
    for (const who of [nick, nora]) await says(who, channels.general, 'too soon');
    // One they took back counts. One that never came to be doesn't.
    const longAgo = `UPDATE messages SET created_at = ${before(2 * HOUR)} WHERE channel_id = ${channels.general} AND author_id = ${nora.id}`;
    await change(longAgo);
    await remove(nora, `${to(channels.general)}/${await says(nora, channels.general, 'after a while')}`);
    await says(nora, channels.general, 'after taking it back');
    await change(longAgo);
    await change(`UPDATE messages SET deleted_at = created_at WHERE id = ${await says(nora, channels.general, 'after a while')}`);
    await says(nora, channels.general, 'as if nothing had been');
    await change(`UPDATE channels SET rate_limit_per_user = 1 WHERE guild_id = ${garden}`);
    await atOnce(4, nick, 'POST', to(channels.lobby), { content: 'all at once' });

    await change('UPDATE channels SET rate_limit_per_user = 0');
    for (const at of [thread, ...Object.values(threads)]) {
      await change(`UPDATE channels SET thread_last_activity_at = '2026-01-01T00:00:00Z' WHERE id = ${at}`);
      for (const who of [nick, mona]) await says(who, at, 'still here?');
      await change(`UPDATE channels SET thread_archived_at = '2026-01-02T00:00:00Z' WHERE id = ${at}`);
      for (const who of [olga, nick]) await says(who, at, 'and now?');
    }
    // Somebody puts it away while this is being stored.
    await change('UPDATE channels SET thread_archived_at = NULL');
    await meanwhile('INSERT ON messages', "UPDATE channels SET thread_archived_at = '2026-01-02T00:00:00Z' WHERE id = NEW.channel_id; RETURN NEW", async () => {
      for (const at of [thread, channels.general]) await says(nick, at, 'wait!');
    });
    await get(nick, `/guilds/${garden}/channels`);
    await get(nick, `/channels/${channels.general}/threads`);
  },
};

/** Files can be on their way for minutes. */
const late: Story = {
  name: 'sending: something happens before all of it is there',
  async tell({ get, post, change, town, world }) {
    const { nick, nora, mona, otto, bob, stan, channels, dms, garden } = town;
    const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
    /** One half, what happens then, and the other half. */
    const slowly = async (who: Person, path: string, { headers, raw }: Options, happens: string) => {
      const [half, length] = [raw!.length >> 1, raw!.length];
      const parts = async function* () {
        yield raw!.subarray(0, half);
        await pause(1500);
        yield raw!.subarray(half);
      };
      await Promise.all([post(who, path, undefined, { headers, upload: { length, parts } }), pause(700).then(() => change(happens))]);
    };
    const json = (body: Json): Options => ({ headers: { 'content-type': 'application/json' }, raw: Buffer.from(JSON.stringify(body)) });
    const withFile = form({ name: 'payload_json', is: '{"content":"with a file"}' }, { name: 'files[0]', file: 'a.txt', type: 'text/plain', is: 'hello' });
    const byHand = json({ content: 'a while' });
    for (const [who, channel, message] of [[nick, channels.general, byHand], [nora, dms.open, withFile], [world.siri(nora), dms.open, withFile]] as const) {
      await slowly(who, to(channel), message, 'SELECT 1');
      for (const [table, what] of [['users', 'banned_at'], ['users', 'deleted_at'], ['users', 'muted_at'], ['sessions', 'revoked_at']] as const) {
        const theirs = `WHERE id = ${table === 'users' ? who.id : who.session}`;
        await slowly(who, to(channel), message, `UPDATE ${table} SET ${what} = '2026-01-01T00:00:00Z' ${theirs}`);
        await change(`UPDATE ${table} SET ${what} = NULL ${theirs}`);
      }
    }
    // Still there, but no longer free to write, or to send a file. And not there any more.
    const without = (right: bigint) => `INSERT INTO permission_overrides (channel_id, target_type, target_id, allow, deny) VALUES (${channels.general}, 'member', ${nick.id}, 0, ${right})
      ON CONFLICT (channel_id, target_type, target_id) DO UPDATE SET deny = excluded.deny`;
    await slowly(nick, to(channels.general), withFile, without(P.ATTACH_FILES));
    await slowly(nick, to(channels.general), byHand, without(P.SEND_MESSAGES));
    await slowly(otto, to(dms.group), byHand, `DELETE FROM dm_recipients WHERE channel_id = ${dms.group} AND user_id = ${otto.id}`);
    for (const message of [byHand, withFile]) await slowly(otto, to(channels.general), message, `DELETE FROM guild_members WHERE guild_id = ${garden} AND user_id = ${otto.id}`);
    await slowly(bob, to(channels.general), byHand, 'SELECT 1');
    const anotherToken = `UPDATE users SET bot_token_hash = reverse(bot_token_hash) WHERE id = ${bob.id}`;
    await slowly(bob, to(channels.general), byHand, anotherToken);
    await change(anotherToken); // and back
    await slowly(bob, to(channels.general), withFile, `UPDATE users SET banned_at = '2026-01-01T00:00:00Z' WHERE id = (SELECT bot_owner_id FROM users WHERE id = ${bob.id})`);
    await slowly(stan, '/admin/backup/restore', json({ format: 'zekktris.instance-backup', version: 1, guilds: [] }), `UPDATE sessions SET revoked_at = '2026-01-01T00:00:00Z' WHERE id = ${stan.session}`);
    await slowly(mona, '/guilds', json({ name: 'A while' }), `UPDATE users SET banned_at = '2026-01-01T00:00:00Z' WHERE id = ${mona.id}`);
    await get(nora, to(channels.general));
  },
};

const read: Story = {
  name: 'sending: timers and read marks',
  more(world, { dms, channels, nick, nora, otto, bea }) {
    // Nothing disappears in a server, whatever is stored about it.
    world.message(channels.general, nora, 'for a while only', { expire_after_seconds: 60 });
    world.add('dm_settings', { channel_id: channels.general, ttl_seconds_after_read: 60 });
    // The other one said something that is gone a while after it was read.
    for (const [dm, who] of [[dms.open, nora], [dms.shy, bea], [dms.group, otto], [dms.group, nora]] as const) {
      world.message(dm, who, 'for a while only', { expire_after_seconds: 60 });
    }
    world.message(dms.secret, otto, 'zkE2EE/1:QQ', { expire_after_seconds: 60 });
    world.message(dms.secret, nick, 'zkE2EE/1:QQ', { expire_after_seconds: 60 });
  },
  async tell({ get, post, change, again, town }) {
    const { nick, nora, otto, bea, dms, channels } = town;
    const list = async () => {
      for (const who of [nick, nora, otto, bea]) {
        await get(who, '/users/@me/read-states');
        await get(who, '/users/@me/channels');
      }
    };
    for (const notARead of [true, false]) {
      for (const [who, dm] of [[nick, dms.open], [nick, dms.shy], [nora, dms.group], [nick, dms.secret], [otto, dms.secret], [nick, channels.general]] as const) {
        again('dm-send');
        await post(who, to(dm), { content: dm === dms.secret ? 'zkE2EE/1:AA' : `<@${nora.id}> not a read: ${notARead}`, notARead });
        await get(who === nick ? nora : nick, `${to(dm)}?limit=6`);
      }
      await list();
    }
    // Where they disappear, everything does.
    await change(`UPDATE dm_settings SET ttl_seconds_after_read = 30; UPDATE read_states SET last_message_id = NULL WHERE user_id = ${nora.id}`);
    for (const dm of [dms.open, dms.shy]) for (const notARead of [true, false]) await post(nick, to(dm), { content: 'in half a minute', notARead });
    await list();
  },
};

const heard: Story = {
  name: 'sending: who hears of it',
  more(world, { garden, channels, dms, otto, nora, bea, mona, timo, olga, nick }) {
    for (const [who, target_type, target_id, level] of [
      [otto, 'channel', channels.general, 'mentions'], [otto, 'guild', garden, 'nothing'], [bea, 'guild', garden, 'mentions'], [olga, 'channel', channels.general, 'nothing'], [timo, 'channel', channels.general, 'all'], [timo, 'guild', garden, 'nothing'],
      [mona, 'guild', garden, 'nothing'], [otto, 'channel', dms.group, 'nothing'], [bea, 'channel', dms.shy, 'mentions'],
    ] as const) world.add('notification_overrides', { user_id: who.id, target_type, target_id, level });
    for (const [who, dm, show_content] of [[otto, dms.secret, true], [nick, dms.secret, false], [nora, dms.group, false], [bea, dms.shy, true]] as const) world.add('dm_notification_prefs', { user_id: who.id, channel_id: dm, show_content });
    world.channel(garden, 'guild_text', 'not for "all"', { nsfw: true });
    // Where they aren't any more, nothing waits for them.
    const left = world.channel(world.guild('left behind', olga), 'guild_text', 'here');
    for (const who of [nora, otto, bea]) world.add('read_states', { user_id: who.id, channel_id: left, mention_count: 5 });
    world.phone(bea, 'ios', 'f00dbea');
    world.phone(otto, 'android', 'here:o');
  },
  async tell({ get, post, change, again, world, town }) {
    const { nick, nora, otto, bea, mona, olga, bob, kid, garden, channels, dms, roles, messages, sticker, thread } = town;
    const nsfw = String(world.tables.get('channels')!.find((row) => row.name === 'not for "all"')!.id);
    const says = [
      'hello', `<@${nora.id}> and <@${otto.id}>`, `<@${bea.id}> <@${olga.id}> <@${mona.id}>`, `<@&${roles.club}>`, '@everyone', `${'long '.repeat(60)}`, `${'🌷'.repeat(130)}`, 'zkE2EE/1:QQQQ', `zkE2EE/1:${'Q'.repeat(3291)}`, `zkE2EE/1:${'Q'.repeat(3292)}`, '"quotes"\n\tand more',
    ];
    for (const [who, channel] of [[nick, channels.general], [olga, channels.general], [mona, channels.club], [mona, nsfw], [nora, thread]] as const) for (const content of says) await post(who, to(channel), { content });
    for (const [dm, people] of inside(town)) {
      for (const who of people) {
        for (const content of [says[0]!, says[5]!, says[7]!, says[8]!, says[9]!]) {
          again('dm-send');
          await post(who, to(dm), { content });
        }
      }
    }
    const others: Body[] = [{ stickerId: sticker }, { forwardFromMessageId: messages.hello! }, { forwardFromMessageId: messages.pictures! }, { poll: { question: 'Which?', options: ['a', 'b'], durationHours: 1 } }];
    for (const body of others) {
      for (const channel of [channels.general, channels.club]) await post(nick, to(channel), body);
      await post(nick, to(dms.shy), 'stickerId' in body ? { content: 'none here' } : body);
    }
    // Without a name for their channel, without a picture, and with little to say.
    await change(`UPDATE users SET avatar_url = NULL WHERE id = ${nick.id}; UPDATE channels SET name = NULL WHERE id = ${dms.group}; UPDATE channels SET name = '${'🌷'.repeat(45)}' WHERE id = ${channels.general}`);
    for (const channel of [channels.general, dms.group, dms.open]) for (const content of ['hello', '🌷'.repeat(130)]) await post(nick, to(channel), { content });
    // Whom it is said to counts them, also if they are told nothing.
    await change(`DELETE FROM push_subscriptions; DELETE FROM apns_device_tokens WHERE user_id <> ${nora.id}`);
    for (const content of ['@everyone', `<@${bea.id}> once more`, 'and to nobody']) await post(olga, to(channels.general), { content });
    for (const who of [nick, nora, bea, bob, kid]) await get(who, '/users/@me/read-states');
    await get(nora, `/guilds/${garden}/channels`);
  },
};

/** Days on which both, one, or nobody wrote. */
const days: Story = {
  name: 'sending: streaks, pets and pokes',
  more(world, { nick, nora, bea, otto, dms, family }) {
    world.streak(dms.open, [nick, nora], 6, world.day(1), { last_day_a: world.day(1), last_day_b: world.day(1), best_streak: 6 });
    world.streak(dms.shy, [nick, bea], 6, world.day(2), { last_day_a: world.day(1), last_day_b: world.day(2), best_streak: 9 });
    world.streak(dms.secret, [nick, otto], 29, world.day(1), { last_day_a: world.day(0), last_day_b: world.day(1), best_streak: 29 });
    world.streak(dms.kim, [nick, family.kim], 3, world.day(5), { last_day_a: world.day(5), last_day_b: world.day(5), best_streak: 12 });
  },
  async tell({ get, post, change, again, town }) {
    const { nick, nora, bea, dms } = town;
    const look = async (who: Person, dm: string) => {
      await get(who, '/users/@me/channels');
      await get(who, `/users/@me/channels/${dm}/pet`);
      await get(who, `/channels/${dm}/pokes`);
    };
    for (const [dm, people] of inside(town)) {
      for (const who of people) {
        again('dm-send');
        for (let n = 0; n < 2; n++) await post(who, to(dm), { content: dm === dms.secret || dm === dms.grown ? 'zkE2EE/1:AA' : 'good day' });
        await look(who, dm);
      }
    }
    // Another day.
    for (const back of [1, 2, 3]) {
      const older = (column: string) => `${column} = to_char(${column}::date - ${back}, 'YYYY-MM-DD')`;
      await change(`UPDATE dm_streaks SET ${['last_day_a', 'last_day_b', 'last_counted_day', 'prev_day_a', 'prev_day_b'].map(older).join(', ')}; UPDATE dm_pets SET ${older('last_fed_day')}`);
      for (const [who, dm] of [[nick, dms.open], [nora, dms.open], [bea, dms.shy], [nick, dms.shy]] as const) {
        again('dm-send');
        await post(who, to(dm), { content: `${back} days later` });
        await look(who, dm);
      }
    }
  },
};

/** Bots that have an address, in many ways. */
export const botsHere = (world: World, { garden, meadow, olga, nick, ban, bob, channels }: Town): { [name: string]: Person } => {
  const bots: { [name: string]: Person } = {};
  const bot = (name: string, more: Body = {}) => {
    const address = `https://${name}.93-184-216-34.test/200/hook?of=${name}`;
    const made = world.person(name, { is_bot: true, bot_owner_id: olga.id, bot_event_url: address, bot_event_secret: SECRET_OF_BOTS, ...more });
    world.member(garden, made);
    bots[name] = made;
    return made;
  };
  bot('first');
  const clubs = bot('ofnick', { bot_owner_id: nick.id });
  world.override(channels.club, 'member', clubs.id, P.VIEW_CHANNEL, 0n);
  const blind = bot('blind');
  world.override(channels.general, 'member', blind.id, 0n, P.VIEW_CHANNEL);
  bot('answersno', { bot_event_url: 'https://no.93-184-216-34.test/500/hook' });
  bot('moves', { bot_event_url: 'https://moves.93-184-216-34.test/302/hook' });
  bot('inhere', { bot_event_url: 'https://in.10-0-0-1.test/hook' });
  bot('plainly', { bot_event_url: 'http://plain.93-184-216-34.test/200/hook' });
  bot('nowhere', { bot_event_url: 'no address' });
  bot('nosecret', { bot_event_secret: null });
  bot('silent', { bot_event_url: null });
  bot('locked', { bot_event_secret: 'enc:v1:AAAA' });
  bot('outoforder', { banned_at: world.at(-HOUR) });
  bot('isgone', { deleted_at: world.at(-HOUR) });
  bot('ofabot', { bot_owner_id: bob.id });
  bot('theirsisbanned', { bot_owner_id: ban.id });
  world.member(meadow, bot('both'));
  world.channel(meadow, 'guild_text', 'grass');
  return bots;
};

const listening = new WeakMap<World, { [name: string]: Person }>();

const bots: Story = {
  name: 'sending: bots hear of it',
  more: (world, town) => void listening.set(world, botsHere(world, town)),
  async tell({ post, page, world, town }) {
    const { nick, mona, olga, channels, dms, messages, sticker, thread } = town;
    page(`${SITE}/card`, html('<title>A card</title>'));
    const grass = String(world.tables.get('channels')!.find(({ name }) => name === 'grass')!.id);
    for (const channel of [channels.general, channels.club, grass, thread, dms.open, dms.group]) {
      for (const who of [nick, mona, olga]) await post(who, to(channel), { content: `hello, @everyone <@${nick.id}>`, nonce: `to-bots-${who.id}`, attemptId: 'a' });
    }
    const others: Body[] = [{ content: `see ${SITE}/card` }, { stickerId: sticker }, { forwardFromMessageId: messages.hello! }, { content: 'yes', replyToId: messages.hello! }, { poll: { question: 'Which "one"?', options: ['a', 'b'], durationHours: 1 } }];
    for (const body of others) await post(nick, to(channels.general), body);
    // Two that answer each other would never stop: no bot hears of another one.
    const { first, both, silent } = listening.get(world)!;
    for (const bot of [first!, both!, silent!]) await post(bot, to(channels.general), { content: `hello <@${nick.id}>, says a bot` });
  },
};

export default [everywhere, previews, wrong, together, twice, slowly, late, read, heard, days, bots] satisfies Story[];
