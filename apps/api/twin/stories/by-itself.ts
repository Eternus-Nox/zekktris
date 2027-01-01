/** What the server does without being asked (src/jobs.ts). */
import type { Row } from '../side';
import type { Story } from '../twin';
import type { Person, World } from '../world';
import { ask } from './votes';
import { places, texts, writers } from './writing';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const polls: Story = {
  name: 'by itself: polls end',
  more(w, { mona, nick, nora, channels, thread, dms }) {
    const over = { expires_at: w.at(-1000) };
    for (const channel of [channels.general, channels.club, channels.lobby, channels.gone, channels.voice, thread, dms.open, dms.group]) ask(w, channel, mona, over);
    ask(w, channels.general, null, over);
    ask(w, channels.general, nick, { ...over, multiple_choice: true });
    // Not yet, never, by hand, and in a message that is no more.
    ask(w, channels.general, nora, { expires_at: w.at(HOUR) });
    ask(w, channels.general, nora);
    ask(w, channels.general, nick, { ...over, closed_at: w.at(-500) });
    ask(w, channels.general, nick, over, { deleted_at: w.at(-500) });
  },
  async tell({ job, get, change, world, town: { nick, channels } }) {
    await job('polls');
    await job('polls');
    await change(`UPDATE polls SET expires_at = '${world.at(-MINUTE)}' WHERE expires_at > now()`);
    await job('polls');
    await get(nick, `/channels/${channels.general}/messages?limit=20`);
  },
};

const threads: Story = {
  name: 'by itself: quiet threads are put away',
  more(w, { garden, channels }) {
    const quiet = (name: string, more: Row = {}) =>
      w.channel(garden, 'public_thread', name, { parent_id: channels.general, thread_last_activity_at: w.at(-61 * MINUTE), thread_auto_archive_minutes: 60, ...more });
    quiet('an hour');
    quiet('for the club', { parent_id: channels.club });
    quiet('a post', { parent_id: channels.forum, thread_resolved_at: w.at(-HOUR), topic: 'Said "so"' });
    // Not yet, never, already, and no more.
    quiet('a day', { thread_auto_archive_minutes: 1440 });
    quiet('just now', { thread_last_activity_at: w.at(-MINUTE) });
    quiet('for good', { thread_auto_archive_minutes: null });
    quiet('nobody has written', { thread_last_activity_at: null });
    quiet('away', { thread_archived_at: w.at(-MINUTE) });
    quiet('gone', { deleted_at: w.at(-MINUTE) });
    w.channel(garden, 'guild_text', 'no thread', { thread_last_activity_at: w.at(-61 * MINUTE), thread_auto_archive_minutes: 60 });
  },
  async tell({ job, get, change, world, town: { olga, garden } }) {
    await job('threads');
    await job('threads');
    await change(`UPDATE channels SET thread_last_activity_at = '${world.at(-48 * HOUR)}' WHERE thread_last_activity_at IS NOT NULL`);
    await job('threads');
    await get(olga, `/guilds/${garden}/channels`);
  },
};

const events: Story = {
  name: 'by itself: events begin and end',
  more(w, { olga, mona, nick, nora, bea, kid, otto, pam, ban, dan, garden, lost, channels }) {
    const event = (name: string, more: Row, answers: Array<[Person, 'going' | 'maybe' | 'declined']> = []) => {
      const at = more.location_channel_id ? { location_kind: 'voice_channel', location_text: null } : { location_kind: 'external', location_text: 'the "pond"' };
      const row = { guild_id: garden, creator_id: olga.id, name, start_at: w.at(-1000), updated_at: w.at(-HOUR), ...at, ...more };
      const { id } = w.add('scheduled_events', { id: w.id(), created_at: w.at(-HOUR), ...row });
      for (const [who, status] of answers) w.add('event_rsvps', { event_id: id, user_id: who.id, status, created_at: w.at(-HOUR), updated_at: w.at(-HOUR) });
    };
    event('To the pond', { start_at: w.at(-5000) }, [[nick, 'going'], [nora, 'maybe'], [bea, 'declined'], [pam, 'going'], [ban, 'going'], [dan, 'maybe'], [kid, 'going'], [otto, 'maybe'], [mona, 'going']]);
    event('In the club', { start_at: w.at(-4000), location_channel_id: channels.clubVoice, creator_id: null }, [[nick, 'going'], [nora, 'going'], [olga, 'maybe'], [kid, 'going']]);
    event('In the hall', { start_at: w.at(-3000), location_channel_id: channels.voice, image_url: '/cdn/events/hall.webp' }, [[nick, 'going'], [mona, 'maybe']]);
    event('Where it says nothing', { start_at: w.at(-2500), location_text: null }, [[nick, 'maybe']]);
    event('Where it says ""', { start_at: w.at(-2400), location_text: '' }, [[nora, 'maybe']]);
    event('For nobody', { start_at: w.at(-2000) });
    event('In a lost place', { start_at: w.at(-1900), guild_id: lost }, [[nick, 'going']]);
    event('In a lost channel', { start_at: w.at(-1800), location_channel_id: channels.goneVoice }, [[nick, 'going']]);
    // While the server was off.
    event('Over before we knew', { start_at: w.at(-2 * HOUR), end_at: w.at(-HOUR) }, [[nick, 'going']]);
    event('Just over', { status: 'active', start_at: w.at(-HOUR), end_at: w.at(-500) }, [[nick, 'going']]);
    event('Without an end', { status: 'active', start_at: w.at(-HOUR) }, [[nick, 'going']]);
    event('Off', { status: 'canceled' }, [[nick, 'going']]);
    event('Done', { status: 'completed', end_at: w.at(-500) }, [[nick, 'going']]);
  },
  async tell({ job, get, change, world, town: { nick, garden } }) {
    await job('events');
    await job('events');
    await get(nick, `/guilds/${garden}/events`);
    await change(`UPDATE scheduled_events SET end_at = '${world.at(-MINUTE)}' WHERE status = 'active'`);
    await job('events');
    await get(nick, `/guilds/${garden}/events`);
  },
};

const disappearing: Story = {
  name: 'by itself: messages disappear',
  more(w, { nick, nora, bea, otto, kid, dms, channels }) {
    const over = (ms = 1000): Row => ({ expire_after_seconds: 60, expires_at: w.at(-ms), viewed_at: w.at(-ms - MINUTE) });
    const mark = (who: Person, channel: string, more: Row) => {
      const marks = w.tables.get('read_states')!;
      const row = marks.find((one) => one.user_id === who.id && one.channel_id === channel);
      const changed = { updated_at: w.at(-HOUR), ...more };
      if (row) Object.assign(row, changed);
      else w.add('read_states', { user_id: who.id, channel_id: channel, last_message_id: null, mention_count: 0, ...changed });
    };
    // The last of a DM, one in the middle, and one that is to stay.
    w.message(dms.open, nora, 'the middle', over(3000));
    w.message(dms.open, nick, 'stays');
    w.message(dms.open, nora, 'the last', over(2000));
    w.message(dms.shy, bea, 'gone soon', over());
    w.message(dms.shy, nick, 'not yet', { expire_after_seconds: 60, expires_at: w.at(HOUR) });
    w.message(dms.shy, bea, 'not read yet', { expire_after_seconds: 60 });
    // All there is.
    const first = w.message(dms.silent, nick, 'all there is', over());
    mark(nick, dms.silent, { last_message_id: first, mention_count: 0 });
    mark(nora, dms.silent, { mention_count: 3 });
    // A pet says something later, and that doesn't count.
    w.message(dms.kim, nick, 'before the pet', over());
    w.message(dms.kim, null, 'your pet is hungry', { type: 'system_pet' });
    // Somebody was mentioned in it, one who has read what is before it and one who hasn't.
    const before = w.message(dms.group, nora, 'before');
    w.message(dms.group, nora, `<@${nick.id}> and <@${otto.id}>`, over());
    mark(nick, dms.group, { last_message_id: before, mention_count: 1 });
    mark(otto, dms.group, { last_message_id: null, mention_count: 1 });
    mark(nora, dms.group, { last_message_id: before, mention_count: 0 });
    // Deleted by hand, in time and too late. None of them is the last one after that.
    w.message(dms.childOpen, kid, 'is the last one then');
    w.message(dms.childOpen, kid, 'by hand', { deleted_at: w.at(-500) });
    w.message(dms.childOpen, kid, 'by hand, and over', { ...over(), deleted_at: w.at(-500) });
    w.message(dms.childOpen, nora, 'the last one until now', over());
    for (let n = 0; n < 510; n++) w.message(dms.childGroup, nora, `one of many ${n}`, over(5000 + n));
    mark(kid, dms.childGroup, { mention_count: 2 });
    // It can't be in a server.
    w.message(channels.general, nick, 'in a server', over());
  },
  async tell({ job, get, change, holds, world, town: { nick, otto, dms } }) {
    await job('disappearing-messages');
    await job('disappearing-messages');
    await get(nick, '/dms');
    await get(otto, '/users/@me/read-states');
    await get(nick, `/channels/${dms.open}/messages`);
    await change(`UPDATE messages SET expires_at = '${world.at(-MINUTE)}' WHERE expire_after_seconds IS NOT NULL`);
    // Somebody is changing one of them: it is the only one that has to wait.
    const end = await holds(`SELECT 1 FROM messages WHERE channel_id = ${dms.shy} AND content = 'not yet' FOR UPDATE`);
    await job('disappearing-messages');
    await end();
    await job('disappearing-messages');
    await get(nick, '/dms');
  },
};

/** Written for later, and due since a moment. */
const later = (w: World, by: Person, channel: string, content: string, more: Row = {}) =>
  w.add('scheduled_messages', { id: w.id(), author_id: by.id, channel_id: channel, content, scheduled_for: w.at(-1000), created_at: w.at(-HOUR), ...more }).id;

const WAITING = 'UPDATE scheduled_messages SET claimed_at = NULL, attempts = 3 WHERE attempts < 3';

const everywhere: Story = {
  name: 'by itself: what everyone has written for later',
  more(w, town) {
    for (const word of ['roses', 'says']) w.add('child_watch_words', { child_id: town.kid.id, word });
    const says = texts(town).filter((text) => text !== '');
    const recipients = w.tables.get('dm_recipients')!;
    let n = 0;
    for (const channel of places(town)) {
      const isDm = recipients.some((row) => row.channel_id === channel);
      for (const who of [...writers(town), town.ban, town.dan].filter((one) => !isDm || one === town.mona || recipients.some((row) => row.channel_id === channel && row.user_id === one.id))) {
        later(w, who, channel, says[n % says.length]!, { scheduled_for: w.at(-1000 * (1000 - (n++ % 90))) });
      }
    }
  },
  async tell({ job, get, change, town }) {
    for (let n = 0; n < 9; n++) await job('scheduled-messages');
    for (const who of writers(town)) await get(who, '/users/@me/scheduled-messages');
    await change(WAITING);
    await job('scheduled-messages');
    await get(town.nick, '/dms');
    await get(town.olga, '/users/@me/read-states');
  },
};

const again: Story = {
  name: 'by itself: what was written for later and cannot be sent',
  more(w, { nick, nora, mona, bea, bots, bob, otto, garden, channels, dms, messages }) {
    const { general } = channels;
    w.tables.set('scheduled_messages', []);
    // Once more, for the last time, never again.
    for (const attempts of [0, 2, 3]) later(w, nick, channels.gone, `tried ${attempts} times`, { attempts, last_error: attempts ? 'No' : null });
    // Somebody is at it; somebody was, and has died over it.
    later(w, nick, general, 'at it', { claimed_at: w.at(-2 * MINUTE) });
    later(w, nick, general, 'was at it', { claimed_at: w.at(-6 * MINUTE) });
    later(w, nick, general, 'in an hour', { scheduled_for: w.at(HOUR) });
    // Parts of one text.
    const at = w.at(-90_000);
    for (const part of ['one', 'two', 'three']) later(w, mona, general, part, { scheduled_for: at });
    // More than ten at once, and with those of a bot.
    for (let n = 0; n < 12; n++) later(w, nora, general, `many ${n}`, { scheduled_for: w.at(-HOUR - n * 1000) });
    for (const bot of [bob, ...bots]) later(w, bot, general, `by ${bot.name}`);
    const nobodys = w.person('nobodys', { is_bot: true, bot_owner_id: bob.id });
    w.member(garden, nobodys);
    later(w, nobodys, general, 'by the bot of a bot');
    // Answers: to what is there, elsewhere, deleted, over, gone.
    const deleted = w.message(general, mona, 'deleted', { deleted_at: w.at(-1000) });
    const over = w.message(dms.shy, bea, 'over', { expire_after_seconds: 60, expires_at: w.at(-1000) });
    for (const to of [messages.hello!, messages.sticker!, messages.poll!, deleted, over, '12345']) later(w, mona, general, `an answer to ${to}`, { reply_to_message_id: to === '12345' ? null : to });
    later(w, bea, dms.shy, 'an answer to what is over', { reply_to_message_id: over });
    // Somebody has yet to read what disappears after that: they weren't there.
    w.message(dms.open, nora, 'read me', { expire_after_seconds: 60 });
    later(w, nick, dms.open, 'while I am away');
    later(w, nora, dms.open, 'nothing waits for me');
    w.message(dms.secret, otto, 'zkE2EE/1:AA', { expire_after_seconds: 60 });
    later(w, nick, dms.secret, 'zkE2EE/1:BB');
    later(w, nick, dms.secret, 'to be read');
    // In a thread that was put away, in one that wasn't, and slowly.
    const row = { parent_id: general, thread_last_activity_at: w.at(-HOUR) };
    later(w, mona, w.channel(garden, 'public_thread', 'put away', { ...row, thread_archived_at: w.at(-MINUTE) }), 'too late');
    later(w, mona, w.channel(garden, 'public_thread', 'goes on', row), 'in time');
    const slow = w.channel(garden, 'guild_text', 'slow', { rate_limit_per_user: 3600 });
    for (const text of ['slow', 'and slowly']) later(w, bea, slow, text);
    later(w, bea, general, '   ');
    later(w, bea, general, 'x'.repeat(4000));
  },
  async tell({ job, get, change, town: { nick, mona, bea, nora, channels, dms } }) {
    for (let n = 0; n < 4; n++) {
      await job('scheduled-messages');
      for (const who of [nick, mona, bea, nora]) await get(who, '/users/@me/scheduled-messages');
    }
    await change(`UPDATE scheduled_messages SET claimed_at = claimed_at - interval '5 minutes'`);
    await job('scheduled-messages');
    for (const channel of [channels.general, dms.open]) await get(nick, `/channels/${channel}/messages?limit=50`);
  },
};

const inDms: Story = {
  name: 'by itself: what was written for later in a direct chat',
  // Anew: Node knows for 15 seconds who has a guardian, and the story before had others.
  settings: { TWIN_STORY: 'later, in direct chats' },
  more(w, { nick, kid, dms }) {
    w.tables.set('scheduled_messages', []);
    w.add('child_watch_words', { child_id: kid.id, word: 'roses' });
    // Each is tried once.
    for (const { channel_id, user_id } of w.tables.get('dm_recipients')!) {
      if (!Object.values(dms).includes(channel_id as string)) continue;
      for (const text of ['It says roses', 'zkE2EE/1:AAAA']) later(w, { ...nick, id: user_id as string }, channel_id as string, text, { attempts: 2 });
    }
  },
  async tell({ job, get, town }) {
    for (let n = 0; n < 4; n++) await job('scheduled-messages');
    for (const who of writers(town)) await get(who, '/users/@me/scheduled-messages');
  },
};

const ruled: Story = {
  name: 'by itself: what was written for later and breaks a rule',
  settings: { TWIN_STORY: 'later' },
  alone: 'each program counts for itself how much somebody writes',
  more(w, { garden, channels, nick, nora, mona, olga, otto, bea, meadow }) {
    w.tables.set('scheduled_messages', []);
    for (const [word, severity] of [['slug', 'blocked'], ['snail', 'watch']] as const) w.add('security_banned_words', { word, severity });
    w.add('automod_rules', { id: w.id(), guild_id: garden, name: 'loud', rule_type: 'word_blocklist', patterns: ['loud'], action: 'block_and_timeout', timeout_seconds: 60, created_at: w.at(-HOUR), updated_at: w.at(-HOUR) });
    w.add('automod_rules', { id: w.id(), guild_id: garden, name: 'noted', rule_type: 'word_blocklist', patterns: ['noted'], action: 'log_only', created_at: w.at(-HOUR), updated_at: w.at(-HOUR) });
    const texts = ['a slug', 'a snail', 'some weed', 'this is loud', 'what comes after', 'this is noted'];
    for (const who of [nora, olga, bea, otto]) for (const text of texts) later(w, who, channels.lobby, text);
    later(w, mona, channels.lobby, 'this is loud');
    later(w, nick, meadow, 'not a channel');
    // Nine at once are one too many, and that one still goes.
    for (let n = 0; n < 10; n++) later(w, nick, channels.general, `fast ${n}`, { scheduled_for: w.at(-HOUR + n) });
  },
  async tell({ job, get, change, town: { nick, nora, olga, garden } }) {
    await change('UPDATE security_config SET spam_enabled = true');
    await job('scheduled-messages');
    for (const who of [nick, nora]) await get(who, '/users/@me/scheduled-messages');
    await get(olga, `/guilds/${garden}/audit-log`);
    await change('UPDATE security_config SET spam_enabled = false; DELETE FROM security_banned_words');
  },
};

const streaks: Story = {
  name: 'by itself: a streak is about to end',
  // They are told from this hour on, unless it is the first one after midnight in UTC.
  settings: { STREAK_WARN_HOURS_BEFORE: String(Math.min(24 - new Date().getUTCHours(), 23)) },
  more(w, { nick, nora, bea, otto, kid, pam, timo, dan, ban, mona, family, dms }) {
    w.tables.set('dm_streaks', []);
    const [today, yesterday] = [w.day(0), w.day(1)];
    w.streak(dms.open, [nick, nora], 5, yesterday);
    w.streak(dms.shy, [nick, bea], 20_000, yesterday, { streak_warned_for_day: yesterday });
    w.streak(dms.secret, [nick, otto], 1, yesterday);
    w.streak(dms.child, [nick, kid], 2, yesterday);
    w.streak(dms.childOpen, [nora, kid], 3, yesterday);
    // Nobody can keep one across a block, nor if one of them has closed it: the second, or the first.
    w.streak(dms.blocked, [nora, timo], 4, yesterday);
    w.streak(dms.alone, [nick, nora], 6, yesterday);
    w.streak(w.dm([nora]), [nick, nora], 7, yesterday);
    w.streak(w.dm([otto], 'dm', { e2ee_enabled: true, e2ee_salt: 'c2FsdA==', e2ee_verifier: 'dg==' }), [nick, otto], 8, yesterday);
    // They have written today, or too long ago, or never; there is none; and they know it.
    w.streak(dms.kim, [nick, family.kim], 9, today);
    w.streak(dms.silent, [nick, dan], 9, w.day(2));
    // Dan's account is gone.
    w.streak(w.dm([nick, dan]), [nick, dan], 11, yesterday);
    w.streak(dms.silentToo, [nick, ban], 9, null);
    w.streak(dms.home, [pam, kid], 0, yesterday);
    w.streak(dms.grown, [nick, family.grown], 9, yesterday, { streak_warned_for_day: today });
    // They want to hear nothing from there, one of them and both; and mentions only.
    const both = w.dm([mona, otto]);
    w.streak(both, [mona, otto], 10, yesterday);
    for (const [who, target_id, level] of [[bea, dms.shy, 'nothing'], [mona, both, 'nothing'], [otto, both, 'nothing'], [otto, dms.secret, 'mentions']] as const) {
      w.add('notification_overrides', { user_id: who.id, target_type: 'channel', target_id, level });
    }
    // Nick has yet to read it, and his own devices take what he writes for read.
    w.message(dms.open, nora, 'read me', { expire_after_seconds: 60 });
  },
  async tell({ job, get, change, world, town: { nick, nora, dms } }) {
    await job('streak-warnings');
    await job('streak-warnings');
    await get(nick, '/dms');
    await get(nora, `/channels/${dms.open}/messages?limit=5`);
    await change(`UPDATE dm_streaks SET streak_warned_for_day = '${world.day(1)}' WHERE channel_id = ${dms.secret}`);
    await job('streak-warnings');
  },
};

const pets: Story = {
  name: 'by itself: what becomes of pets that nobody looks after',
  more(w, { nick, nora, bea, otto, kid, pam, timo, dan, ban, family, dms }) {
    // Nobody has answered for a week, also where one of them has closed it, and not yet so long.
    const long = { created_at: w.at(-8 * DAY), color: 'sunset' };
    w.pet(dms.open, [nora, nick], 'invited', long);
    w.pet(dms.child, [nick, kid], 'invited', { ...long, created_at: w.at(-7 * DAY - MINUTE) });
    w.pet(dms.alone, [nick, nora], 'invited', long);
    w.pet(dms.shy, [bea, nick], 'invited', { created_at: w.at(-7 * DAY + HOUR) });
    const grown = { points: 100, level: 3, tasks_done: 31, task_day: w.day(1), count_a: 2, count_b: 4, created_at: w.at(-30 * DAY) };
    w.pet(dms.secret, [nick, otto], 'active', { ...grown, name: 'Rosie', color: 'forest' });
    w.pet(dms.childOpen, [nora, kid], 'active', { ...grown, name: 'zkE2EE/ @everyone <@1> [x](y) \\' });
    w.pet(dms.childFriend, [bea, kid], 'active', { ...grown, color: 'none of ours' });
    w.pet(dms.kim, [nick, family.kim], 'asleep', grown);
    w.pet(dms.home, [pam, kid], 'asleep', grown);
    w.pet(dms.blocked, [nora, timo], 'active', grown);
    w.pet(dms.silent, [nick, dan], 'active', { ...grown, last_fed_day: w.day(0) });
    w.pet(dms.silentToo, [nick, ban], 'active', { ...grown, last_fed_day: null });
    w.pet(dms.grown, [nick, family.grown], 'asleep', { ...grown, last_fed_day: null });
    // Nora has yet to read it.
    w.message(dms.childOpen, kid, 'read me', { expire_after_seconds: 60 });
  },
  async tell({ job, get, change, world, town: { nick, nora, kid, dms } }) {
    const fed = (ago: number, ...which: string[]) => change(`UPDATE dm_pets SET last_fed_day = '${world.day(ago)}' WHERE channel_id IN (${which.join(', ')})`);
    await job('pets');
    await job('pets');
    // Too long ago, whether anybody has put it to sleep or not.
    await fed(4, dms.secret, dms.kim);
    await fed(5, dms.childFriend);
    await fed(3, dms.home);
    await job('pets');
    await job('pets');
    await fed(2, dms.childOpen);
    await fed(3, dms.blocked);
    await job('pets');
    await job('pets');
    for (const dm of [dms.open, dms.shy, dms.secret, dms.silent]) await get(nick, `/users/@me/channels/${dm}/pet`);
    await get(nora, `/channels/${dms.childOpen}/messages?limit=5`);
    await get(kid, '/dms');
    await get(nora, '/users/@me/read-states');
  },
};

export default [polls, threads, events, disappearing, everywhere, again, inDms, ruled, streaks, pets] satisfies Story[];
