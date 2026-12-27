import type { Json } from '../json';
import type { Story } from '../twin';
import type { Person, Town, World } from '../world';

/** Those who may the least go first: what they are refused is still there for the rest. */
export const everyone = (town: Town) => [...town.everyone, ...Object.values(town.family)].toReversed();
export const made = (world: World, table: string, column: string, of: string) => world.tables.get(table)!.filter((row) => row[column] === of).map((row) => row.id as string);
export const clerk = (town: Town, right: string) => town.clerks.find((one) => one.name === right)!;
/** Whom a story has put into the town itself. */
export const someone = (world: World, name: string): Person => {
  const { id, email } = world.tables.get('users')!.find((one) => one.username === `${name}_${world.number}`)! as { id: string; email: string };
  const session = String(world.tables.get('sessions')!.find((one) => one.user_id === id)!.id);
  return { id, name, email, session, token: `Bearer ${world.token(id, session)}` };
};
/** From now, not from when the run began. */
const soon = (ms: number) => new Date(Date.now() + ms).toISOString();
const MINUTE = 60_000;

const pictures: Story = {
  name: 'small changes: everyone names emojis and stickers',
  async tell({ get, patch, delete: remove, town, world }) {
    const { garden, meadow, lost, olga, mona, nick, sticker } = town;
    const [bloom, wilt] = made(world, 'guild_emojis', 'guild_id', garden) as [string, string];
    const bow = made(world, 'stickers', 'guild_id', garden).find((id) => id !== sticker)!;
    for (const [n, who] of everyone(town).entries()) {
      await patch(who, `/guilds/${garden}/emojis/${bloom}`, { name: `bloom${n}` });
      await patch(who, `/guilds/${garden}/stickers/${bow}`, { name: `bow${n}`, description: n % 2 ? null : `Nr. ${n}` });
      await get(who, `/guilds/${garden}/emojis`);
    }
    const artist = clerk(town, 'manage_emojis');
    const emoji = `/guilds/${garden}/emojis/${bloom}`;
    for (const name of ['wilt', 'bloom', 'bloom', 'Bloom', 'a', 'ab', 'a_1', 'a-b', 'a b', 'é1', 'x'.repeat(32), 'x'.repeat(33), '', 5]) await patch(artist, emoji, { name });
    for (const path of [`/guilds/${meadow}/emojis/${wilt}`, `/guilds/${lost}/emojis/${wilt}`, `/guilds/${garden}/emojis/7`, `/guilds/7/emojis/${wilt}`]) {
      // Mona owns the meadow, but the emoji is the garden's.
      for (const who of [olga, mona]) {
        await patch(who, path, { name: 'other' });
        await remove(who, path);
      }
    }
    await patch(artist, emoji, { name: 'shaken' }, { shaken: true });
    const own = `/guilds/${garden}/stickers/${bow}`;
    for (const change of [
      {}, { name: 'wave' }, { name: ' wave ' }, { name: 'bow' }, { name: 'bow' }, { name: ' é "x" ' }, { name: 'a' }, { name: ' a ' }, { name: '🌷' }, { name: '🌷🌷' }, { name: '🌷'.repeat(15) }, { name: '🌷'.repeat(16) }, { name: 'x'.repeat(30) }, { name: 'x'.repeat(31) },
      { description: 'é' }, { description: 'é' }, { description: ' ' }, { description: null }, { description: ' x ' }, { description: 'x'.repeat(100) }, { description: 'x'.repeat(101) }, { description: '🌷'.repeat(50) }, { description: '🌷'.repeat(51) }, { name: 'both', description: 'too' }, { name: 'x', description: 'x'.repeat(101) }, { tags: 'x' },
    ] as Json[]) await patch(artist, own, change);
    for (const path of [`/guilds/${meadow}/stickers/${bow}`, `/guilds/${garden}/stickers/7`]) for (const who of [olga, mona]) await patch(who, path, { name: 'other' });
    await patch(artist, own, { name: 'shaken', description: 'Shaken' }, { shaken: true });
    await get(nick, `/guilds/${garden}/stickers`);
    await remove(artist, emoji, undefined, { shaken: true });
    for (const who of everyone(town)) await remove(who, `/guilds/${garden}/emojis/${wilt}`);
    for (const who of [nick, olga]) for (const what of ['emojis', 'audit-log']) await get(who, `/guilds/${garden}/${what}`);
  },
};

const hooks: Story = {
  name: 'small changes: everyone makes webhooks',
  async tell({ get, post, town }) {
    const { garden, olga, nick, channels, area, thread, threads, dms } = town;
    for (const who of everyone(town)) await post(who, `/channels/${channels.general}/webhooks`, { name: `of ${who.name}` });
    const keeper = clerk(town, 'manage_webhooks');
    for (const channel of [...Object.values(channels), area, thread, ...Object.values(threads), ...Object.values(dms), '7']) for (const who of [olga, keeper]) await post(who, `/channels/${channel}/webhooks`, { name: 'there' });
    const all = `/channels/${channels.general}/webhooks`;
    for (const name of [' é "x" ', ' ', '', 'x'.repeat(80), 'x'.repeat(81), '🌷'.repeat(40), '🌷'.repeat(41), 'a\u0007b', 'a\nb', ' \n', 'a\u007fb', 'everyone', 'Everyone', 'here', ' here ', '@x', 'x@', 'a\u200bb', 'a\u202eb', '\u200b\u2060', '\u3164', 'weeds', 'some weeds here', 'a\u0301\u0302', 5, null]) await post(keeper, all, { name });
    for (const avatarUrl of [null, '', ' ', 'https://example.test/a.png', ' HTTP://example.test/é.png ', 'ftp://x', '/cdn/1/a.png', '/CDN/x', '//cdn/x', 'https:/x', 'javascript:1', '/\\evil.test/x', 'x'.repeat(1024), 'x'.repeat(1025), `https://${'x'.repeat(1016)}`, `/cdn/${'🌷'.repeat(515)}`, 5]) await post(keeper, all, { name: 'pictured', avatarUrl });
    await post(keeper, all, { name: 'shaken', avatarUrl: 'https://example.test/a.png' }, { shaken: true });
    for (const who of [keeper, nick]) await get(who, all);
    await get(olga, `/guilds/${garden}/audit-log`);
  },
};

const invites: Story = {
  name: 'small changes: everyone invites',
  more(world) {
    // For everyone one to take away.
    const { id: channel_id, guild_id } = world.tables.get('channels')!.find((row) => row.name === 'general')!;
    for (const { id, username } of world.tables.get('users')!.filter((row) => !String(row.username).startsWith('guest'))) world.add('invites', { code: `by-${String(username)}`, guild_id: guild_id!, channel_id: channel_id!, inviter_id: id, created_at: world.at(0) });
  },
  async tell({ get, post, delete: remove, town, world }) {
    const { olga, nick, nora, mona, channels, area, thread, threads, dms, garden } = town;
    for (const [n, who] of everyone(town).entries()) {
      const answer = await post(who, `/channels/${n % 5 ? channels.general : channels.club}/invites`, n % 2 ? { maxUses: n, ttlSeconds: 60 * n } : {});
      const { invite } = (answer.json ?? {}) as { invite?: { code: string } };
      await remove(who, `/invites/by-${who.name}_${world.number}`);
      if (invite) await get(null, `/invites/${invite.code}`);
      if (invite) await remove(n % 3 ? who : olga, `/invites/${invite.code}`);
    }
    for (const channel of [...Object.values(channels), area, thread, ...Object.values(threads), dms.open, dms.group, '7']) for (const who of [olga, nora]) await post(who, `/channels/${channel}/invites`, {});
    const here = `/channels/${channels.general}/invites`;
    await post(mona, here);
    for (const ttlSeconds of [null, 60, 59, 0, 2_592_000, 2_592_001, 1.5]) await post(mona, here, { ttlSeconds });
    for (const maxUses of [null, 1, 0, 1_000_000, 1_000_001, -1]) await post(mona, here, { maxUses });
    await post(clerk(town, 'manage_guild'), here, { maxUses: 5, ttlSeconds: 3600 }, { shaken: true });
    // As many as one may have at once, and more.
    for (let n = 0; n < 32; n++) await post(nick, here, {});
    for (const code of [...town.invites, 'none', 'x'.repeat(64), 'x'.repeat(65), 'a%20b', '%C3%A9', '%00', 'a%2Fb', '%', '..', 'a.b']) for (const who of [clerk(town, 'manage_invites'), olga]) await remove(who, `/invites/${code}`);
    await get(olga, `/guilds/${garden}/invites`);
    await get(olga, `/guilds/${garden}/audit-log`);
  },
};

const discovery: Story = {
  name: 'small changes: everyone opens a server',
  async tell({ get, patch, town }) {
    const { garden, meadow, lost, olga, mona, nick } = town;
    for (const [n, who] of everyone(town).entries()) {
      for (const server of [garden, meadow]) await patch(who, `/guilds/${server}/discovery`, { discoverable: n % 3 !== 0, discoveryCategory: 'Gaming' });
      await patch(who, `/guilds/${lost}/discovery`, { discoverable: true });
    }
    await patch(olga, '/guilds/7/discovery', { discoverable: true });
    const own = `/guilds/${garden}/discovery`;
    for (const change of [
      {}, { discoverable: 'true' }, { discoverable: true, discoveryDescription: ' é "x" ' }, { discoverable: true, discoveryDescription: ' ' }, { discoverable: true, discoveryDescription: null }, { discoverable: false, discoveryDescription: 'x'.repeat(500) }, { discoverable: false, discoveryDescription: 'x'.repeat(501) },
      { discoverable: true, discoveryDescription: '🌷'.repeat(250) }, { discoverable: true, discoveryDescription: '🌷'.repeat(251) },
      ...['Gaming', ' Gaming ', 'gaming', '', ' ', null, 'Science & Technology', 'Other', 'Nothing', 'x'.repeat(64), 'x'.repeat(65)].map((discoveryCategory) => ({ discoverable: true, discoveryCategory })), { discoverable: true, discoveryDescription: 'x'.repeat(501), discoveryCategory: 'Nothing' },
    ] as Json[]) await patch(olga, own, change);
    await patch(mona, `/guilds/${meadow}/discovery`, { discoverable: true, discoveryDescription: 'Come in', discoveryCategory: 'Music' }, { shaken: true });
    await get(nick, '/discovery');
    await get(nick, `/guilds/${garden}`);
    await get(olga, `/guilds/${garden}/audit-log`);
  },
};

const rules: Story = {
  name: 'small changes: everyone agrees to the rules',
  async tell({ get, post, town }) {
    const { garden, meadow, lost, olga, pete, nora, bots } = town;
    await get(olga, `/guilds/${garden}/onboarding/stats`);
    for (const who of [...everyone(town), ...bots]) for (const server of [garden, meadow, lost, garden]) await post(who, `/guilds/${server}/onboarding/acknowledge`);
    await post(pete, '/guilds/7/onboarding/acknowledge');
    await post(nora, `/guilds/${meadow}/onboarding/acknowledge`, {}, { shaken: true });
    for (const who of [pete, olga]) await get(who, `/guilds/${garden}/members`);
    await get(olga, `/guilds/${garden}/onboarding/stats`);
    await get(olga, `/guilds/${garden}/audit-log`);
  },
};

const automod: Story = {
  name: 'small changes: everyone writes rules for messages',
  async tell({ get, post, patch, delete: remove, town, world }) {
    const { garden, meadow, lost, olga, adam, mona, roles, channels, family } = town;
    const all = `/guilds/${garden}/automod-rules`;
    const [first, second] = made(world, 'automod_rules', 'guild_id', garden) as [string, string];
    for (const [n, who] of everyone(town).entries()) {
      await patch(who, `${all}/${first}`, { enabled: n % 2 === 0, name: `by ${who.name}` });
      const answer = await post(who, all, { name: `of ${who.name}`, ruleType: 'word_blocklist' });
      const { rule } = (answer.json ?? {}) as { rule?: { id: string } };
      await remove(who, `${all}/${rule?.id ?? second}`);
      await get(who, all);
    }
    // Each may write twenty times a minute, so it takes many.
    const writers: Person[] = [clerk(town, 'manage_guild'), olga, adam];
    let turn = 0;
    const next = () => writers[Math.floor(turn++ / 18) % writers.length]!;
    const full = { name: 'All of it', ruleType: 'word_blocklist', patterns: ['a', 'é "x"'], threshold: 5, windowSeconds: 10, action: 'block_and_timeout', timeoutSeconds: 60, exemptRoleIds: [roles.mod, '7'], exemptChannelIds: [channels.general] };
    for (const rule of [
      full, { ...full, name: '' }, { ...full, ruleType: 'regex_pattern' }, { ...full, ruleType: 'link_filter', timeoutSeconds: undefined }, { ...full, ruleType: 'mention_spam', timeoutSeconds: undefined, action: 'log_only' }, { ...full, timeoutSeconds: 2_419_200 }, { ...full, timeoutSeconds: 2_419_201 },
      { ...full, threshold: 0 }, { ...full, threshold: 2_147_483_647 }, { ...full, threshold: 2_147_483_648 }, { ...full, patterns: Array(100).fill('x') }, { ...full, patterns: Array(101).fill('') }, { ...full, patterns: ['x'.repeat(200), ''] }, { ...full, exemptRoleIds: Array(51).fill('7') }, { ...full, exemptChannelIds: ['x'] }, { ...full, threshold: null },
    ] as unknown as Json[]) await post(next(), all, rule);
    for (const change of [
      {}, { enabled: false }, { threshold: null, windowSeconds: null, timeoutSeconds: null }, { threshold: 7 }, { patterns: [] }, { patterns: ['b'], exemptRoleIds: [], exemptChannelIds: ['7'] }, { action: 'block_and_timeout' }, { action: 'nothing' }, { ruleType: 'link_filter' }, { name: 'x'.repeat(100) }, { name: 'x'.repeat(101) }, full,
    ] as Json[]) await patch(next(), `${all}/${second}`, change);
    for (const path of [`${all}/7`, `/guilds/${meadow}/automod-rules/${second}`, `/guilds/${lost}/automod-rules/${second}`]) {
      await patch(olga, path, { enabled: true });
      await remove(olga, path);
    }
    await get(olga, all);
    // What is wrong with the body is said before anyone counts, so this takes few.
    await patch(mona, `/guilds/${meadow}/automod-rules/7`, { ...full, enabled: true } as Json, { shaken: true });
    await post(family.gus, all, full, { shaken: true });
    for (let n = 0; n < 45; n++) await post([adam, clerk(town, 'manage_guild')][n % 2]!, all, { name: `Nr. ${n}`, ruleType: 'word_blocklist' });
    await remove(olga, `${all}/${second}`, undefined, { shaken: true });
    for (const what of ['automod-rules', 'audit-log']) await get(olga, `/guilds/${garden}/${what}`);
  },
};

const reports: Story = {
  name: 'small changes: everyone reports',
  more(world) {
    const meadow = world.tables.get('guilds')!.find((row) => row.name === 'Meadow')!.id as string;
    world.message(world.channel(meadow, 'guild_text', 'bees'), null, 'buzz');
  },
  async tell({ get, post, town, world }) {
    const { garden, meadow, lost, olga, nick, nora, dan, messages, forwards, secret, family, thread, mona } = town;
    const all = `/guilds/${garden}/reports`;
    // To those who aren't in charge of it, by someone who is in both servers.
    const buzz = world.tables.get('messages')!.find((row) => row.content === 'buzz')!.id as string;
    for (const guild of [garden, meadow]) await post(nora, `/guilds/${guild}/reports`, { targetType: 'message', messageId: buzz, reason: 'spam' });
    for (const who of everyone(town)) {
      await post(who, all, { targetType: 'message', messageId: secret, reason: 'spam' });
      await post(who, all, { targetType: 'user', targetUserId: nora.id, reason: 'harassment', details: 'See "there"' });
      await post(who, `/guilds/${meadow}/reports`, { targetType: 'user', targetUserId: nora.id, reason: 'other' });
    }
    // Ten each: by many, one after the other.
    const reporters = everyone(town).filter((who) => world.tables.get('guild_members')!.some((row) => row.guild_id === garden && row.user_id === who.id));
    let turn = 0;
    const next = () => reporters[Math.floor(turn++ / 6) % reporters.length]!;
    for (const messageId of [...Object.values(messages), ...Object.values(forwards), '7', garden]) await post(next(), all, { targetType: 'message', messageId, reason: 'nsfw' });
    for (const channel of [...Object.values(town.channels), ...Object.values(town.threads), thread, ...Object.values(town.dms)]) {
      const messageId = made(world, 'messages', 'channel_id', channel)[0];
      if (messageId) for (const who of [next(), next()]) await post(who, all, { targetType: 'message', messageId, reason: 'violence' });
    }
    for (const targetUserId of [dan.id, '7', '0', garden, town.bob.id, family.kim.id]) await post(next(), all, { targetType: 'user', targetUserId, reason: 'spam', messageId: messages.hello });
    // The same again, oneself, and what is missing.
    for (const body of [
      { targetType: 'message', messageId: messages.edited, reason: 'spam' }, { targetType: 'message', messageId: messages.hello, reason: 'spam' }, { targetType: 'message', messageId: messages.hello, reason: 'other', details: 'again' }, { targetType: 'user', targetUserId: olga.id, reason: 'spam' }, { targetType: 'user', targetUserId: olga.id, reason: 'other' },
      { targetType: 'user', targetUserId: nick.id, reason: 'spam' }, { targetType: 'message', reason: 'spam' }, { targetType: 'user', reason: 'spam' }, { targetType: 'message', targetUserId: nora.id, reason: 'spam' }, { targetType: 'user', targetUserId: nora.id, reason: 'bad' }, { targetType: 'user', targetUserId: nora.id, reason: 'spam', details: 'x'.repeat(1001) },
    ] as Json[]) await post(nick, all, body);
    await post(nick, `/guilds/${lost}/reports`, { targetType: 'user', targetUserId: olga.id, reason: 'spam' });
    for (let n = 0; n < 4; n++) await post(nick, all, { targetType: 'user', targetUserId: olga.id, reason: 'spam', details: 'x'.repeat(1000) });
    await post(family.gus, all, { targetType: 'message', messageId: messages.hello, targetUserId: nora.id, reason: 'spam', details: 'x' }, { shaken: true });
    for (const who of [olga, mona]) await get(who, `${all}?status=all&limit=100`);
  },
};

const events: Story = {
  name: 'small changes: everyone plans events',
  async tell({ get, post, patch, put, delete: remove, town }) {
    const { garden, meadow, lost, olga, nick, nora, channels, area, thread, dms, events } = town;
    const all = `/guilds/${garden}/events`;
    const walk = { name: 'A walk', startAt: soon(60 * MINUTE), locationKind: 'external', locationText: 'the pond' };
    const talk = (locationChannelId: Json) => ({ name: 'A talk', startAt: soon(60 * MINUTE), locationKind: 'voice_channel', locationChannelId });
    for (const [n, who] of everyone(town).entries()) {
      const answer = await post(who, all, n % 2 ? walk : talk(channels.clubVoice));
      const { event } = (answer.json ?? {}) as { event?: { id: string } };
      const id = event?.id ?? (n % 2 ? events.walk : events.club);
      await patch(who, `${all}/${id}`, { name: `by ${who.name}` });
      await patch(who, `${all}/${events.club}`, { locationChannelId: n % 3 ? channels.voice : channels.clubVoice });
      await put(who, `${all}/${id}/rsvp`, { status: ['going', 'maybe', 'declined'][n % 3]! });
      await remove(who, `${all}/${event ? event.id : events.walk}`);
    }
    const planner = clerk(town, 'manage_events');
    for (const channel of [...Object.values(channels), area, thread, dms.open, '7', '0', null]) for (const who of [olga, planner]) await post(who, all, talk(channel));
    for (const more of [
      { startAt: soon(-55_000) }, { startAt: soon(-65_000) }, { startAt: soon(-MINUTE * 100) }, { startAt: 'tomorrow' }, { startAt: '2030-01-01T00:00:00+01:00' }, { startAt: '2030-01-01T00:00Z' }, { startAt: '2030-02-30T00:00:00Z' }, { startAt: '2030-01-01T10:20:30.123456Z' }, { startAt: null },
      { endAt: soon(70 * MINUTE) }, { endAt: soon(50 * MINUTE) }, { endAt: walk.startAt }, { endAt: soon(50 * MINUTE), locationText: '' }, { startAt: soon(-MINUTE * 100), endAt: soon(-MINUTE * 200) }, { endAt: null }, { locationText: '' }, { locationText: ' ' }, { locationText: null }, { locationText: 'x'.repeat(500) }, { locationText: 'x'.repeat(501) }, { locationChannelId: channels.voice }, { locationChannelId: '0' }, { locationChannelId: null },
      { locationKind: 'voice_channel' }, { locationKind: 'voice_channel', locationChannelId: channels.voice }, { locationKind: 'voice_channel', locationChannelId: channels.voice, locationText: '' }, { locationKind: 'nowhere' }, { name: '' }, { name: 'x'.repeat(100) }, { name: '🌷'.repeat(101) }, { name: ' ' },
      { description: 'é \u202e "x"\n\ty\u200b' }, { description: '' }, { description: null }, { description: 'x'.repeat(2000) }, { description: `${'x'.repeat(2000)}\u200b` }, { imageUrl: 'https://example.test/a.png' }, { imageUrl: ' https://example.test/a b.png ' }, { imageUrl: '/cdn/1/a.png' }, { imageUrl: 'x' }, { imageUrl: 'data:x' }, { imageUrl: null },
    ] as Json[]) await post(planner, all, { ...walk, ...(more as object) });
    await post(planner, all, { ...walk, endAt: soon(90 * MINUTE), description: 'd', imageUrl: 'https://example.test/a.png' }, { shaken: true });

    // One at a time, and all at once.
    const on = (id: string, server = garden) => `/guilds/${server}/events/${id}`;
    for (const change of [
      {}, { name: 'Other' }, { description: 'a\u202eb' }, { description: null }, { startAt: soon(30 * MINUTE) }, { startAt: soon(-30 * MINUTE) }, { startAt: soon(24 * 60 * MINUTE) }, { endAt: soon(25 * 60 * MINUTE) }, { startAt: soon(26 * 60 * MINUTE) }, { startAt: soon(24 * 60 * MINUTE + 1000) }, { endAt: soon(40 * MINUTE) }, { endAt: soon(-40 * MINUTE) }, { endAt: soon(-40 * MINUTE), locationText: ' ' }, { endAt: null }, { imageUrl: 'https://example.test/b.png' }, { imageUrl: null },
      { locationText: 'elsewhere' }, { locationText: ' ' }, { locationText: null }, { locationKind: 'voice_channel' }, { locationKind: 'voice_channel', locationChannelId: channels.voice }, { locationKind: 'voice_channel', locationChannelId: channels.voice, locationText: null }, { locationKind: 'voice_channel' }, { name: 'And moved', locationChannelId: channels.stage },
      { locationChannelId: channels.general }, { locationChannelId: channels.clubVoice }, { locationChannelId: channels.goneVoice }, { locationChannelId: '0' }, { locationChannelId: null }, { locationKind: 'external', locationChannelId: null, locationText: 'home' }, { locationKind: 'external', locationChannelId: '0' },
      { status: 'scheduled' }, { status: 'active' }, { status: 'completed' }, { status: 'completed' }, { status: 'active' }, { status: 'scheduled' }, { name: 'Late' }, { status: 'canceled' }, { status: 'canceled' }, { status: 'active' }, { status: 'active', endAt: soon(-40 * MINUTE) }, { status: 'completed', imageUrl: null }, { status: 'gone' },
      { imageUrl: 'https://example.test/c.png', startAt: soon(MINUTE) }, { startAt: soon(MINUTE), locationText: 'x' }, { locationText: 'y', name: 'x' }, { creatorId: nick.id },
    ] as Json[]) await patch(planner, on(events.tomorrow), change);
    // Where it is that nobody could put it today.
    for (const [id, server] of [[events.gone, garden], [events.elsewhere, garden], [events.meadow, garden], [events.meadow, meadow], [events.lost, lost], [events.past, garden], [events.off, garden], ['7', garden]] as const) {
      for (const who of [planner, olga]) {
        for (const change of [{ name: 'Still there' }, { locationKind: 'voice_channel' }, { locationChannelId: channels.voice }] as Json[]) await patch(who, on(id, server), change);
        for (const status of ['going', 'nowhere']) await put(who, `${on(id, server)}/rsvp`, { status });
        await remove(who, `${on(id, server)}/rsvp`);
      }
    }
    await patch(planner, on(events.talk), { name: 'Shaken', startAt: soon(MINUTE), endAt: soon(2 * MINUTE), locationKind: 'voice_channel', locationChannelId: channels.voice, imageUrl: null }, { shaken: true });
    for (const who of [...everyone(town), nora]) {
      for (const id of [events.talk, events.club, events.gone]) await put(who, `${on(id)}/rsvp`, { status: 'maybe' });
      await put(who, `${on(events.meadow, meadow)}/rsvp`, { status: 'going' });
      await remove(who, `${on(events.talk)}/rsvp`);
      await get(who, on(events.club));
    }
    await put(nick, `${on(events.talk)}/rsvp`, { status: 'going' }, { shaken: true });
    await remove(nick, `${on(events.talk)}/rsvp`, undefined, { shaken: true });
    await get(nick, '/users/@me/events');
    for (const [id, server] of [[events.gone, garden], [events.elsewhere, garden], [events.meadow, garden], [events.lost, lost], [events.past, garden], [events.club, garden]] as const) for (const who of [planner, olga, olga]) await remove(who, on(id, server));
    await remove(planner, on(events.talk), undefined, { shaken: true });
    await get(olga, all);
    await get(olga, `/guilds/${garden}/audit-log`);
  },
};

export default [pictures, hooks, invites, discovery, rules, automod, reports, events] satisfies Story[];
