/**
 * The world a story happens in: people, a server, conversations. Both sides get
 * the very same rows. Every story has a town of its own, so what a server
 * remembers of the last one can't matter to the next.
 */
import { Permissions as P, DEFAULT_EVERYONE_PERMISSIONS } from '@zekktris/shared/permissions';
import { SNOWFLAKE_EPOCH_MS, TIMESTAMP_SHIFT, WORKER_SHIFT } from '@zekktris/shared/snowflake';
import { signHs256 } from '../src/lib/jwt';
import type { Row } from './side';

export interface Person {
  id: string;
  name: string;
  token: string;
}

const HOUR = 3_600_000;

export class World {
  readonly tables = new Map<string, Row[]>();
  /** When the run began. */
  readonly now: number;
  /** Which world of this run it is. */
  readonly number: number;
  private readonly secret: string;
  private made = 0;

  constructor(now: number, number: number, secret: string) {
    this.now = now;
    this.number = number;
    this.secret = secret;
  }

  /** Milliseconds from now, an hour ago, and each a little later than the last. */
  tick(): number {
    return this.made++ - HOUR;
  }

  id(): string {
    const ms = BigInt(this.now + this.tick() - SNOWFLAKE_EPOCH_MS);
    return String((ms << TIMESTAMP_SHIFT) | (BigInt(this.number) << WORKER_SHIFT));
  }

  /** A moment, in milliseconds from now. */
  at(ms: number): string {
    return new Date(this.now + ms).toISOString();
  }

  add<R extends Row>(table: string, row: R): R {
    const rows = this.tables.get(table);
    if (rows) rows.push(row);
    else this.tables.set(table, [row]);
    return row;
  }

  person(name: string, more: Row = {}): Person {
    const id = this.id();
    this.add('users', {
      id,
      email: `${name}.${this.number}@example.test`,
      email_verified: true,
      username: `${name}_${this.number}`,
      display_name: name[0]!.toUpperCase() + name.slice(1),
      password_hash: 'scrypt-v1$00$00',
      created_at: this.at(-HOUR),
      updated_at: this.at(-HOUR),
      ...more,
    });
    const session = this.id();
    this.add('sessions', { id: session, user_id: id, refresh_token_hash: `h${session}`, expires_at: this.at(24 * HOUR) });
    return { id, name, token: this.token(id, session) };
  }

  token(userId: string, sessionId: string, more: Row = {}): string {
    const iat = Math.floor(this.now / 1000);
    const claims = { sid: sessionId, sub: userId, iat, exp: iat + 3600, iss: 'zekktris', aud: 'zekktris-web', ...more };
    return signHs256(claims, Buffer.from(this.secret));
  }

  guild(name: string, owner: Person, more: Row = {}): string {
    const id = this.id();
    this.add('guilds', { id, name, owner_id: owner.id, created_at: this.at(-HOUR), updated_at: this.at(-HOUR), ...more });
    this.role(id, '@everyone', DEFAULT_EVERYONE_PERMISSIONS, 0, { id });
    this.member(id, owner);
    return id;
  }

  role(guild: string, name: string, permissions: bigint, position: number, more: Row = {}): string {
    const row = { id: this.id(), guild_id: guild, name, permissions: String(permissions), position, created_at: this.at(-HOUR) };
    return this.add('roles', { ...row, ...more }).id;
  }

  member(guild: string, person: Person, roles: string[] = [], more: Row = {}): void {
    this.add('guild_members', { guild_id: guild, user_id: person.id, joined_at: this.at(-HOUR), ...more });
    for (const role of roles) this.add('member_roles', { guild_id: guild, user_id: person.id, role_id: role });
  }

  channel(guild: string | null, type: string, name: string | null, more: Row = {}): string {
    const row = { id: this.id(), type, guild_id: guild, name, created_at: this.at(-HOUR), updated_at: this.at(-HOUR) };
    return this.add('channels', { ...row, ...more }).id;
  }

  override(channel: string, target: 'role' | 'member', id: string, allow: bigint, deny: bigint): void {
    const row = { channel_id: channel, target_type: target, target_id: id, allow: String(allow), deny: String(deny) };
    this.add('permission_overrides', row);
  }

  dm(people: Person[], type: 'dm' | 'group_dm' = 'dm', more: Row = {}): string {
    const id = this.channel(null, type, null, more);
    for (const { id: user_id } of people) this.add('dm_recipients', { channel_id: id, user_id, joined_at: this.at(-HOUR) });
    return id;
  }

  message(channel: string, author: Person | null, content: string, more: Row = {}): string {
    const id = this.id();
    const row = { id, channel_id: channel, author_id: author?.id ?? null, content, created_at: this.at(this.tick()) };
    this.add('messages', { ...row, ...more });
    const place = this.tables.get('channels')?.find((one) => one.id === channel);
    if (place) place.last_message_id = id;
    return id;
  }

  attachment(message: string, filename: string, more: Row = {}): string {
    const id = this.id();
    const row = { id, message_id: message, filename, content_type: 'image/png', size: 1234, url: `/cdn/${id}/${filename}` };
    this.add('attachments', { ...row, created_at: this.at(-HOUR), ...more });
    return id;
  }

  react(message: string, emoji: string, ...people: Person[]): void {
    for (const { id: user_id } of people) {
      this.add('reactions', { message_id: message, user_id, emoji, created_at: this.at(this.tick()) });
    }
  }
}

/**
 * A town with one of everything: a server with every kind of person and channel
 * in it, and conversations outside of it.
 */
export function town(world: World) {
  const w = world;
  const person = w.person.bind(w);

  // ── People ───────────────────────────────────────────────────────────
  const people = {
    olga: person('olga', {
      avatar_url: '/cdn/avatars/olga.webp',
      banner_url: '/cdn/banners/olga.webp',
      bio: 'I own this.\n"Quoted" \\ and <b>é</b> 🌷',
      status: 'online',
      custom_status: 'busy',
      custom_status_emoji: '🌷',
      custom_status_expires_at: w.at(5 * HOUR),
      avatar_decoration: 'flames',
      tag_label: 'ZEK',
      tag_color: '#aabbcc',
      date_of_birth: '1990-02-28',
    }),
    adam: person('adam', { status: 'dnd', custom_status: 'over', custom_status_expires_at: w.at(-60_000) }),
    mona: person('mona', { status: 'idle', chosen_status: 'idle' }),
    nick: person('nick', { status: 'invisible', chosen_status: 'invisible' }),
    nora: person('nora'),
    pete: person('pete'),
    timo: person('timo'),
    otto: person('otto'),
    bea: person('bea', { dm_read_receipts_enabled: false }),
    dan: person('dan', { deleted_at: w.at(-60_000) }),
    kid: person('kid', { date_of_birth: '2012-06-01' }),
    pam: person('pam'),
    stan: person('stan', { is_admin: true, staff_color: '#ff0000', staff_glow: true }),
    moda: person('moda', { is_moderator: true }),
    mute: person('mute', { muted_at: w.at(-60_000) }),
    ban: person('ban', { banned_at: w.at(-60_000) }),
  };
  const { olga, adam, mona, nick, nora, pete, timo, otto, bea, dan, kid, pam, mute, ban } = people;
  const bob = person('bob', { is_bot: true, bot_owner_id: olga.id });
  w.add('parent_child_links', { parent_id: pam.id, child_id: kid.id, status: 'active', accepted_at: w.at(-HOUR) });
  w.add('child_restrictions', { child_id: kid.id });
  const friends = (a: Person, b: Person) => {
    for (const [x, y] of [[a, b], [b, a]] as const) {
      w.add('relationships', { user_id: x.id, target_id: y.id, type: 'friend', created_at: w.at(-HOUR) });
    }
  };
  friends(nick, bea);
  friends(nick, nora);
  friends(nick, otto);
  w.add('relationships', { user_id: nora.id, target_id: timo.id, type: 'blocked', created_at: w.at(-HOUR) });

  // ── The server ───────────────────────────────────────────────────────
  const garden = w.guild('Garden', olga, { description: 'Flowers "and" more', icon_url: '/cdn/icons/garden.webp' });
  const roles = {
    admin: w.role(garden, 'Admin', P.ADMINISTRATOR, 5, { color: 0xff0000, hoist: true }),
    mod: w.role(garden, 'Mod', P.MANAGE_MESSAGES | P.KICK_MEMBERS | P.MODERATE_MEMBERS | P.MANAGE_THREADS | P.MOVE_MEMBERS, 4),
    club: w.role(garden, 'Club', 0n, 3, { mentionable: true, self_assignable: true, description: 'Come in' }),
    quiet: w.role(garden, 'Quiet', 0n, 2),
  };
  for (const [who, theirs, more] of [
    [adam, [roles.admin]],
    [mona, [roles.mod, roles.club]],
    [nick, []],
    [nora, [roles.club, roles.quiet]],
    [pete, [], { membership_state: 'pending' }],
    [timo, [], { communication_disabled_until: w.at(HOUR) }],
    [kid, []],
    [mute, []],
    [ban, []],
    [bob, []],
    [dan, []],
  ] as Array<[Person, string[], Row?]>) {
    w.member(garden, who, theirs, more);
  }
  const area = w.channel(garden, 'guild_category', 'Inside', { position: 1 });
  const channels = {
    general: w.channel(garden, 'guild_text', 'general', { topic: 'All of it', position: 0 }),
    empty: w.channel(garden, 'guild_text', 'empty', { position: 1 }),
    /** Hidden from everyone but the club, by its category. */
    club: w.channel(garden, 'guild_text', 'club', { parent_id: area, position: 2 }),
    /** In the same category, and open again for everyone. */
    lobby: w.channel(garden, 'guild_text', 'lobby', { parent_id: area, position: 3 }),
    /** To be seen by all, its past by few. */
    fresh: w.channel(garden, 'guild_text', 'fresh', { position: 4 }),
    gone: w.channel(garden, 'guild_text', 'gone', { position: 5, deleted_at: w.at(-60_000) }),
    voice: w.channel(garden, 'guild_voice', 'Talk', { position: 6 }),
    clubVoice: w.channel(garden, 'guild_voice', 'Club talk', { parent_id: area, position: 7 }),
    stage: w.channel(garden, 'guild_stage', 'Stage', { position: 8 }),
    forum: w.channel(garden, 'guild_forum', 'forum', { position: 9 }),
    link: w.channel(garden, 'guild_link', 'link', { position: 10, link_url: 'https://example.test/' }),
  };
  w.override(area, 'role', garden, 0n, P.VIEW_CHANNEL | P.CONNECT);
  w.override(area, 'role', roles.club, P.VIEW_CHANNEL | P.CONNECT, 0n);
  w.override(area, 'member', kid.id, P.VIEW_CHANNEL, 0n);
  w.override(channels.lobby, 'role', garden, P.VIEW_CHANNEL, 0n);
  w.override(channels.lobby, 'member', mona.id, 0n, P.VIEW_CHANNEL);
  w.override(channels.fresh, 'role', garden, 0n, P.READ_MESSAGE_HISTORY);
  w.override(channels.fresh, 'role', roles.quiet, 0n, P.SEND_MESSAGES);
  w.override(channels.fresh, 'member', nora.id, P.READ_MESSAGE_HISTORY, 0n);

  // ── What was said ────────────────────────────────────────────────────
  const { general } = channels;
  const said = (author: Person | null, content: string, more?: Row) => w.message(general, author, content, more);
  const hello = said(olga, 'hello 🌷 "quoted" \\ and é');
  const sticker = w.add('stickers', { id: w.id(), guild_id: garden, name: 'wave', description: null, url: '/cdn/stickers/wave.webp', animated: true, uploaded_by: olga.id, created_at: w.at(-HOUR) }).id;
  const hook = w.add('webhooks', { id: w.id(), channel_id: general, guild_id: garden, name: 'News', token: `t${w.number}`, created_by: olga.id, created_at: w.at(-HOUR) }).id;
  const messages = {
    hello,
    edited: said(nick, 'better now', { edited_at: w.at(-HOUR / 2) }),
    reply: said(nora, 'to you', { type: 'reply', reply_to_id: hello }),
    pictures: said(mona, '', { pinned: true }),
    mentions: said(adam, `<@${nick.id}> <@${olga.id}> <@&${roles.club}> @everyone`, { mentions_everyone: true }),
    here: said(adam, '@here', { mentions_here: true }),
    liked: said(nick, 'like this'),
    poll: said(mona, 'vote'),
    sticker: said(nick, '', { sticker_id: sticker }),
    lostSticker: said(nick, '', { sticker_id: w.id() }),
    embeds: said(bob, 'see https://example.test/', {
      embeds: [
        { url: 'https://example.test/', kind: 'link', title: 'Example é', description: 'a < b & "c"', imageUrl: 'https://example.test/a b.png?x=1&y=é' },
        { url: 'https://example.test/v', kind: 'video', title: null, imageUrl: null, siteName: 'Example', faviconUrl: '/cdn/f.ico' },
        {
          url: '', kind: 'rich', title: 'All of it', color: 0xff8800, authorName: 'A', authorIconUrl: 'http://example.test/i.png', thumbnailUrl: 'https://example.test/t.png',
          fields: [{ name: 'n', value: 'v', inline: true }, { name: 'n2', value: 'v2' }], footerText: 'foot', footerIconUrl: 'https://example.test/f.png', timestamp: '2026-01-02T03:04:05Z',
        },
      ],
    }),
    hook: said(null, 'news', { webhook_id: hook, author_override_name: 'News', author_override_avatar: 'https://example.test/n.png' }),
    ofDeleted: said(dan, 'I was here'),
    ofNobody: said(null, 'who was this'),
    joined: said(nora, '', { type: 'system_join' }),
    removed: said(nick, 'not to be seen', { deleted_at: w.at(-60_000) }),
    expired: said(nick, 'too late', { expire_after_seconds: 60, expires_at: w.at(-1000) }),
    expiring: said(nick, 'soon gone', { expire_after_seconds: 7200, expires_at: w.at(HOUR) }),
  };
  w.attachment(messages.pictures, 'b.png', { width: 640, height: 480, thumbnail_url: '/cdn/t/b.webp' });
  w.attachment(messages.pictures, 'a "1" é.gif', { content_type: 'image/gif', size: 3_000_000_000 });
  w.attachment(messages.pictures, 'thumb.webp', { is_thumbnail: true });
  w.attachment(messages.pictures, 'voice.m4a', { content_type: 'audio/mp4', is_voice_message: true, duration_seconds: 3, waveform: 'AAEC' });
  w.attachment(messages.pictures, 'old.mp4', { content_type: 'video/mp4', blob_expired_at: w.at(-60_000) });
  for (const who of [olga, nick]) w.add('message_user_mentions', { message_id: messages.mentions, user_id: who.id });
  w.add('message_role_mentions', { message_id: messages.mentions, role_id: roles.club });
  w.react(messages.liked, '👍', nick, olga, mona, adam, nora, kid);
  w.react(messages.liked, 'é', mona);
  w.react(messages.hello, '🌷', olga);
  const poll = w.add('polls', { id: w.id(), message_id: messages.poll, question: 'Which "one"?', multiple_choice: true, expires_at: w.at(HOUR), created_at: w.at(-HOUR) }).id;
  const options = ['yes', 'no', 'é'].map((text, position) =>
    w.add('poll_options', { id: w.id(), poll_id: poll, text, position, created_at: w.at(-HOUR) }).id,
  );
  for (const [option, who] of [[0, nick], [0, mona], [1, nick], [1, dan]] as const) {
    w.add('poll_votes', { poll_id: poll, option_id: options[option], user_id: who.id, created_at: w.at(-HOUR) });
  }
  const secret = w.message(channels.club, nora, 'only for the club');
  w.attachment(secret, 'secret.png');
  const forwards = {
    whole: said(nora, 'look', {
      forwarded_from_message_id: secret,
      forwarded_content: 'only for the club',
      forwarded_author_name: 'Nora',
      forwarded_author_avatar: null,
      forwarded_channel_name: 'club',
      forwarded_created_at: w.at(-HOUR),
      forwarded_attachments: [{ id: '1', url: '/cdn/1/s.png', filename: 's.png', contentType: null, size: 5 }],
    }),
    /** From before there were snapshots. */
    old: said(nora, '', { forwarded_from_message_id: hello }),
    ofNothing: said(nora, '', { forwarded_from_message_id: w.id() }),
  };
  w.message(channels.fresh, olga, 'the past');
  w.message(channels.lobby, olga, 'in the lobby');
  w.message(channels.gone, olga, 'lost');
  const thread = w.channel(garden, 'public_thread', 'a thread', {
    parent_id: general,
    parent_message_id: hello,
    thread_last_activity_at: w.at(-HOUR),
    thread_auto_archive_minutes: 60,
  });
  w.message(thread, nick, 'in the thread');

  // ── Conversations ────────────────────────────────────────────────────
  const stamps = { delivered_at: w.at(-HOUR / 2), viewed_at: w.at(-HOUR / 3) };
  const dms = {
    /** Both let the other see what they have read. */
    open: w.dm([nick, nora]),
    /** Bea doesn't. */
    shy: w.dm([nick, bea]),
    group: w.dm([nick, nora, otto], 'group_dm', { name: 'Three', dm_owner_id: nick.id }),
    secret: w.dm([nick, otto], 'dm', { e2ee_enabled: true, e2ee_salt: 'c2FsdA==', e2ee_verifier: 'dg==' }),
    /** Whoever was in it has left. */
    alone: w.dm([nick]),
  };
  for (const channel of [dms.open, dms.shy]) {
    const other = channel === dms.open ? nora : bea;
    w.message(channel, nick, 'read', stamps);
    w.message(channel, nick, 'delivered', { delivered_at: stamps.delivered_at });
    w.message(channel, nick, 'soon gone', { ...stamps, expire_after_seconds: 7200, expires_at: w.at(HOUR) });
    w.message(channel, other, 'soon gone too', { ...stamps, expire_after_seconds: 7200, expires_at: w.at(HOUR) });
    w.message(channel, other, 'new for nick', { delivered_at: stamps.delivered_at });
    w.message(channel, other, 'and a timed one', { expire_after_seconds: 30 });
    w.message(channel, nick, '', { type: 'system_call', metadata: { call: { startedAt: w.at(-HOUR), endedAt: w.at(-HOUR / 2) } } });
  }
  w.message(dms.group, nora, 'to both');
  w.message(dms.group, otto, 'from otto');
  w.message(dms.secret, otto, 'enc:e2ee:AAAA');
  w.message(dms.alone, nick, 'to nobody');

  // ── Who is talking ───────────────────────────────────────────────────
  const talks = (who: Person, channel: string, more: Row = {}) =>
    w.add('voice_states', {
      user_id: who.id,
      channel_id: channel,
      guild_id: channel === dms.open ? null : garden,
      session_id: `s${who.id}`,
      joined_at: w.at(w.tick()),
      ...more,
    });
  talks(mona, channels.voice, { self_mute: true, self_mute_at: w.at(-60_000) });
  talks(nick, channels.voice, { self_deaf: true });
  talks(nora, channels.clubVoice, { moved_from_channel_id: channels.voice });
  talks(olga, channels.stage);
  talks(kid, channels.stage);
  talks(otto, dms.open);
  for (const [who, speaks, asks] of [[olga, true, false], [kid, false, true]] as const) {
    w.add('stage_participants', { channel_id: channels.stage, user_id: who.id, is_speaker: speaks, hand_raised: asks, joined_at: w.at(-HOUR) });
  }

  return { ...people, bob, garden, roles, area, channels, messages, forwards, sticker, hook, poll, options, thread, dms };
}

export type Town = ReturnType<typeof town>;
