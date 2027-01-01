/**
 * The world a story happens in: people, a server, conversations. Both sides get
 * the very same rows. Every story has a town of its own, so what a server
 * remembers of the last one can't matter to the next.
 */
import { createHash, createHmac } from 'node:crypto';
import { Permissions as P, DEFAULT_EVERYONE_PERMISSIONS } from '@zekktris/shared/permissions';
import { SNOWFLAKE_EPOCH_MS, TIMESTAMP_SHIFT, WORKER_SHIFT } from '@zekktris/shared/snowflake';
import { signHs256 } from '../src/lib/jwt';
import { subscriber } from './post-office';
import type { Row } from './side';

export interface Person {
  id: string;
  name: string;
  email: string;
  session: string;
  /** What stands in the Authorization header. */
  token: string;
}

/** Something in the folder for uploads. */
export interface Stored {
  /** Below it. One that ends with a slash is that of a folder. */
  path: string;
  is: string | Buffer;
  /** How long it has been there, in milliseconds. */
  ago: number;
}

const HOUR = 3_600_000;
/** What stands between the id and the name in the address of a file. */
export const KEY = 'AbCdEfGhIjKlMnOpQrSt-_';
/** Has had their badges counted: whatever comes now is news. */
const SEEDED = { achievements_seeded: true, achievements_catalog: 1 };

export class World {
  readonly tables = new Map<string, Row[]>();
  /** What Redis is told. */
  readonly redis: string[][] = [];
  /** Uploads that are there already. */
  readonly files: Stored[] = [];
  /** When the run began. */
  readonly now: number;
  /** Which world of this run it is. */
  readonly number: number;
  private readonly secret: string;
  /** Whose bots all the others are, where a story is told with bots. */
  private readonly keeper: Person | undefined;
  private made = 0;
  private pictures = 0;

  constructor(now: number, number: number, secret: string, asBots = false) {
    this.now = now;
    this.number = number;
    this.secret = secret;
    if (asBots) this.keeper = this.person('keeper');
  }

  /** Milliseconds from now, an hour ago, and each a little later than the last. */
  tick(): number {
    return this.made++ - HOUR;
  }

  /** One from that time, in milliseconds from now. */
  id(ms = this.tick()): string {
    return String((BigInt(this.now + ms - SNOWFLAKE_EPOCH_MS) << TIMESTAMP_SHIFT) | (BigInt(this.number) << WORKER_SHIFT));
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
    const email = String(more.email ?? `${name}.${this.number}@example.test`);
    const key = `zkbot_${id}`.padEnd(49, 'k');
    if (this.keeper && !more.is_bot) more = { is_bot: true, bot_owner_id: this.keeper.id, ...more };
    this.add('users', {
      id,
      email,
      email_verified: true,
      username: `${name}_${this.number}`,
      display_name: name[0]!.toUpperCase() + name.slice(1),
      password_hash: 'scrypt-v1$00$00',
      created_at: this.at(-HOUR),
      updated_at: this.at(-HOUR),
      ...(more.is_bot ? { bot_token_hash: createHash('sha256').update(key).digest('hex') } : {}),
      ...more,
    });
    const session = this.id();
    this.add('sessions', { id: session, user_id: id, refresh_token_hash: `h${session}`, expires_at: this.at(24 * HOUR) });
    return { id, name, email, session, token: more.is_bot ? `Bot ${key}` : `Bearer ${this.token(id, session)}` };
  }

  /** The same with what Siri, the widgets and the share sheet show. */
  siri(person: Person, more: Row = {}): Person {
    return { ...person, name: `${person.name}'s Siri`, token: `Intent ${this.token(person.id, person.session, { aud: 'zekktris-intents', upl: true, ...more })}` };
  }

  token(userId: string, sessionId: string, more: Row = {}): string {
    const iat = Math.floor(this.now / 1000);
    const claims = { sid: sessionId, sub: userId, iat, exp: iat + 3600, iss: 'zekktris', aud: 'zekktris-web', ...more };
    return signHs256(claims, Buffer.from(this.secret));
  }

  /** To decline a call with: who is rung, where, who calls, since when (ms) and
   *  until when (s). As the servers make it, whatever the parts are. */
  declines(...parts: Array<string | number>): string {
    const said = ['v1', ...parts].join('.');
    const key = createHmac('sha256', this.secret).update('zekktris/call-decline/v1').digest();
    return `${said}.${createHmac('sha256', key).update(said).digest('base64url')}`;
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
    // Most apps send a token of their own with a message. Only its author is told.
    const token = author && BigInt(id) % 3n ? { client_nonce: `sent-${id}` } : {};
    this.add('messages', { ...row, ...token, ...more });
    const place = this.tables.get('channels')?.find((one) => one.id === channel);
    // A notice about a pet never makes a DM unread.
    if (place && more.type !== 'system_pet') place.last_message_id = id;
    return id;
  }

  attachment(message: string, filename: string, more: Row = {}): string {
    const id = this.id();
    const row = { id, message_id: message, filename, content_type: 'image/png', size: 1234, url: `/cdn/${id}/${filename}` };
    this.add('attachments', { ...row, created_at: this.at(-HOUR), ...more });
    return id;
  }

  /** Something uploaded a while ago. Its address, or the one of `id`. Older
   *  ones have no key. */
  picture(id = this.id()): string {
    return this.stored(`${id}/${this.pictures++ % 3 === 1 ? '' : `${KEY}/`}a.png`);
  }

  /** The same with a name and a content of its own. */
  stored(path: string, is: Stored['is'] = path, ago = 0): string {
    this.files.push({ path, is, ago });
    return `/cdn/${path}`;
  }

  /** A day in UTC, as text. */
  day(ago: number): string {
    return this.at(-ago * 24 * HOUR).slice(0, 10);
  }

  /** How long two have written to each other every day. */
  streak(channel: string, [a, b]: readonly [Person, Person], streak: number, last_counted_day: string | null, more: Row = {}): void {
    const [low, high] = BigInt(a.id) < BigInt(b.id) ? [a, b] : [b, a];
    const row = { channel_id: channel, user_a_id: low.id, user_b_id: high.id, streak, last_counted_day, updated_at: this.at(-HOUR), ...more };
    const rows = this.tables.get('dm_streaks')?.filter((one) => one.channel_id !== channel) ?? [];
    this.tables.set('dm_streaks', [...rows, row]);
  }

  pet(channel: string, [a, b]: readonly [Person, Person], status: 'invited' | 'active' | 'asleep', more: Row = {}): void {
    const [low, high] = BigInt(a.id) < BigInt(b.id) ? [a, b] : [b, a];
    this.add('dm_pets', {
      channel_id: channel, user_a_id: low.id, user_b_id: high.id, status, invited_by: a.id, created_at: this.at(-72 * HOUR), updated_at: this.at(-HOUR),
      ...(status === 'invited' ? {} : { adopted_at: this.at(-72 * HOUR), last_fed_day: this.day(1) }), ...more,
    });
  }

  /** Someone in a call. */
  talks(who: Person, channel: string, more: Row = {}): void {
    const guild_id = this.tables.get('channels')!.find((row) => row.id === channel)!.guild_id;
    this.add('voice_states', { user_id: who.id, channel_id: channel, guild_id, session_id: `s${who.id}`, joined_at: this.at(this.tick()), ...more });
  }

  /** Someone on a stage, or in front of it. */
  sits(who: Person, stage: string, more: Row = {}): void {
    this.add('stage_participants', { channel_id: stage, user_id: who.id, joined_at: this.at(this.tick()), ...more });
  }

  react(message: string, emoji: string, ...people: Person[]): void {
    for (const { id: user_id } of people) {
      this.add('reactions', { message_id: message, user_id, emoji, created_at: this.at(this.tick()) });
    }
  }

  /** Somewhere they get notifications. How the token begins says how that ends:
   *  see `APPLE_SAYS` and `GOOGLE_SAYS` in post-office.ts. */
  phone(who: Person, platform: 'ios' | 'ios_voip' | 'android', token: string, more: Row = {}): string {
    const row = { id: this.id(), user_id: who.id, session_id: who.session, platform, token: `${token}${this.number}`, label: platform, created_at: this.at(-HOUR), last_used_at: this.at(-HOUR) };
    return this.add('apns_device_tokens', { ...row, ...more }).id;
  }

  /** The same for a browser. `says` is what its push service answers. */
  browser(who: Person, says: string, more: Row = {}, host = 'push.203-0-113-7.test'): string {
    const id = this.id();
    const row = { id, user_id: who.id, session_id: who.session, ...subscriber, endpoint: `https://${host}/${says}/${id}`, label: 'Browser', created_at: this.at(-HOUR), last_used_at: this.at(-HOUR) };
    return this.add('push_subscriptions', { ...row, ...more }).id;
  }

  /** The rows of `table` in the opposite order. An answer that lists them as
   *  they happen to lie there is no answer to rely on. */
  turn(table: string): void {
    this.tables.get(table)?.reverse();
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
    adam: person('adam', {
      status: 'dnd',
      custom_status: 'over',
      custom_status_expires_at: w.at(-60_000),
      allow_dms_from_server_members: true,
      last_seen_at: w.at(-60_000),
    }),
    mona: person('mona', { status: 'idle', chosen_status: 'idle', ...SEEDED }),
    nick: person('nick', {
      status: 'invisible',
      chosen_status: 'invisible',
      custom_status: 'not here',
      custom_status_emoji: '🙈',
      custom_status_expires_at: w.at(5 * HOUR),
      last_seen_at: w.at(-HOUR / 2),
      guild_order: ['2', '1'],
      guild_folders: [{ id: 'f', name: 'é "x"', color: null, guildIds: ['1'] }],
      voice_prefs: { gain: 1.5, users: { '7': { volume: 0.25 } }, é: [null, true, 1e21] },
      locale: 'de-DE',
      dob_locked: false,
      notify_achievements: false,
      achievements_public: false,
      ...SEEDED,
    }),
    /** Was on the staff once. */
    nora: person('nora', { staff_color: '#00ff00', staff_glow: true, last_seen_at: w.at(-HOUR / 3), notify_reactions: false, ...SEEDED }),
    /** Only away from the keyboard, says an older app. */
    pete: person('pete', { status: 'idle', chosen_status: 'idle', chosen_status_auto: true, last_seen_at: w.at(-HOUR / 4) }),
    timo: person('timo', { allow_dms_from_server_members: true, ...SEEDED }),
    /** Was muted for a while. */
    otto: person('otto', { custom_status: 'asleep', custom_status_emoji: '💤', muted_at: w.at(-2 * HOUR), muted_until: w.at(-60_000), ...SEEDED }),
    bea: person('bea', { dm_read_receipts_enabled: false, ...SEEDED }),
    dan: person('dan', { deleted_at: w.at(-60_000) }),
    /** From before there were as many badges. */
    kid: person('kid', { date_of_birth: '2012-06-01', achievements_seeded: true }),
    pam: person('pam'),
    stan: person('stan', { is_admin: true, staff_color: '#ff0000', staff_glow: true, show_subscription_tier: false }),
    moda: person('moda', { is_moderator: true, staff_color: '', staff_glow: true }),
    mute: person('mute', { muted_at: w.at(-60_000) }),
    /** For a while. */
    hush: person('hush', { muted_at: w.at(-60_000), muted_until: w.at(5 * HOUR) }),
    ban: person('ban', { banned_at: w.at(-60_000) }),
    /** Has signed out, with a token that is good for a while yet. */
    lena: person('lena'),
  };
  const { olga, adam, mona, nick, nora, pete, timo, otto, bea, dan, kid, pam, stan, moda, mute, hush, ban, lena } = people;
  w.redis.push(['SET', `zekktris:revoked:session:${lena.session}`, '1']);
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
  friends(nick, dan);
  friends(kid, bea);
  for (const [from, to, type] of [[kid, nick, 'outgoing_request'], [nick, kid, 'incoming_request'], [timo, mona, 'blocked']] as const) {
    w.add('relationships', { user_id: from.id, target_id: to.id, type, created_at: w.at(-HOUR) });
  }
  w.add('relationships', { user_id: nora.id, target_id: timo.id, type: 'blocked', created_at: w.at(-HOUR) });
  w.add('relationships', { user_id: nick.id, target_id: adam.id, type: 'blocked', created_at: w.at(-HOUR / 2) });
  w.add('relationships', { user_id: nick.id, target_id: pete.id, type: 'outgoing_request', created_at: w.at(-HOUR / 3) });
  w.add('relationships', { user_id: pete.id, target_id: nick.id, type: 'incoming_request', created_at: w.at(-HOUR / 3) });

  // ── Children, and who watches over them ──────────────────────────────
  const born = (years: number, days = 0) => {
    const day = new Date(w.now);
    return new Date(Date.UTC(day.getUTCFullYear() - years, day.getUTCMonth(), day.getUTCDate() + days)).toISOString().slice(0, 10);
  };
  const family = {
    gina: person('gina', { status: 'invisible', custom_status: 'watching' }),
    gil: person('gil', { status: 'idle', custom_status: 'reading', avatar_url: '/cdn/avatars/gil.webp' }),
    gus: person('gus', { custom_status: 'away' }),
    kim: person('kim', { date_of_birth: born(15) }),
    /** 18 today. */
    grown: person('grown', { date_of_birth: born(18) }),
    /** 18 tomorrow. */
    almost: person('almost', { date_of_birth: born(18, 1) }),
    /** 13 today, and nobody watches over them. */
    alone: person('alone', { date_of_birth: born(13), created_at: w.at(-40 * 24 * HOUR) }),
    /** New here. */
    young: person('young', { date_of_birth: born(14) }),
    /** 13 tomorrow. */
    tiny: person('tiny', { date_of_birth: born(13, 1) }),
    /** Never said how old they are. */
    unsaid: person('unsaid'),
    toby: person('toby', { date_of_birth: born(10) }),
  };
  const { gina, gil, gus, kim, grown, almost, alone, tiny, unsaid, toby } = family;
  for (const [guardian, child, status, initiated_by] of [
    [gina, kim, 'active', 'parent'], [gil, kim, 'active', 'child'], [pam, grown, 'active', 'parent'], [pam, almost, 'active', 'parent'],
    [pam, unsaid, 'active', 'parent'], [gus, unsaid, 'active', 'parent'], [gina, alone, 'pending', 'child'], [gil, alone, 'pending', 'parent'],
    [gina, tiny, 'pending', 'parent'], [mona, toby, 'active', 'parent'], [bea, toby, 'active', 'parent'], [gil, almost, 'pending', 'child'], [pam, nora, 'revoked', 'parent'], [pam, otto, 'revoked', 'parent'],
  ] as const) {
    w.add('parent_child_links', { parent_id: guardian.id, child_id: child.id, status, initiated_by, created_at: w.at(-HOUR) });
  }
  const no = { can_add_friends: false, can_remove_friends: false, allow_voice: false, allow_video: false, allow_stream: false };
  w.add('child_restrictions', { child_id: unsaid.id, ...no, allow_create_guild: false, dm_policy: 'none', filter_profanity: false });
  // From when somebody watched over them.
  w.add('child_restrictions', { child_id: alone.id, dm_policy: 'all', filter_profanity: false });
  w.add('child_restrictions', { child_id: kim.id, allow_join_guilds: false, allow_messaging: false, allow_video: false, dm_policy: 'all' });
  w.add('child_restrictions', { child_id: toby.id, allow_stream: false });
  for (const [who, tier, source, expires_at] of [
    [olga, 'legend', 'gift', null], [adam, 'scout', 'founder', null], [mona, 'guardian', 'gift', w.at(-1000)], [stan, 'legend', 'gift', null], [timo, 'gold', 'gift', null],
    [pam, 'guardian', 'gift', w.at(HOUR)], [gina, 'scout', 'gift', null], [gil, 'legend', 'founder', null], [gus, 'guardian', 'founder', null], [almost, 'scout', 'gift', null],
  ] as const) {
    w.add('subscriptions', { user_id: who.id, tier, source, expires_at });
  }

  // ── Where they get notifications ─────────────────────────────────────
  w.phone(nick, 'ios', 'a1b2');
  w.phone(nick, 'ios_voip', 'c3d4');
  w.phone(nick, 'android', 'nick:a');
  w.browser(nick, '201');
  w.phone(nora, 'android', 'nora:a');
  w.phone(nora, 'android', 'gone:n');
  w.browser(nora, '201');
  w.browser(nora, '410');
  w.phone(bea, 'ios', 'dead');
  w.phone(bea, 'ios', 'beef');
  w.browser(bea, '201', {}, 'push.10-0-0-7.test');
  w.phone(otto, 'ios', 'bad0');
  w.phone(otto, 'ios', 'bad1');
  w.phone(otto, 'android', 'gone2:o');
  w.browser(otto, '404');
  w.phone(mona, 'ios', 'bad2');
  w.phone(mona, 'android', 'bad0:m');
  w.browser(mona, '302');
  w.phone(olga, 'ios', 'bad3');
  w.phone(olga, 'android', 'bad1:o');
  w.browser(olga, '500');
  w.phone(timo, 'android', 'bad2:t');
  w.phone(timo, 'android', 'bad3:t');
  w.phone(kid, 'ios', 'f00d', { session_id: null });
  for (const who of [pete, pam, dan, ban, mute, family.gus, family.unsaid]) w.phone(who, 'ios', `0${who.id}`);

  // ── The server ───────────────────────────────────────────────────────
  const garden = w.guild('Garden', olga, { description: 'Flowers "and" more', icon_url: '/cdn/icons/garden.webp' });
  const roles = {
    admin: w.role(garden, 'Admin', P.ADMINISTRATOR, 5, { color: 0xff0000, hoist: true }),
    mod: w.role(garden, 'Mod', P.MANAGE_MESSAGES | P.KICK_MEMBERS | P.MODERATE_MEMBERS | P.MANAGE_THREADS | P.MOVE_MEMBERS, 4),
    club: w.role(garden, 'Club', 0n, 3, { mentionable: true, self_assignable: true, description: 'Come in' }),
    quiet: w.role(garden, 'Quiet', 0n, 2),
    reader: w.role(garden, 'Reader', 0n, 6, { self_assignable: true }),
    writer: w.role(garden, 'Writer', 0n, 6, { self_assignable: true }),
  };
  for (const [who, theirs, more] of [
    [adam, [roles.admin]],
    [mona, [roles.mod, roles.club], { avatar_url: '/cdn/avatars/mona.webp', rules_acknowledged_at: w.at(-HOUR / 2) }],
    [nick, []],
    [nora, [roles.club, roles.quiet]],
    [pete, [], { membership_state: 'pending' }],
    [timo, [], { communication_disabled_until: w.at(HOUR) }],
    [kid, []],
    [mute, []],
    [hush, []],
    [ban, []],
    [bob, []],
    [dan, []],
    [lena, []],
  ] as Array<[Person, string[], Row?]>) {
    w.member(garden, who, theirs, more);
  }
  /** One for each right that few have, and none of them has another. */
  const clerks = (['KICK_MEMBERS', 'BAN_MEMBERS', 'MODERATE_MEMBERS', 'MANAGE_GUILD', 'MANAGE_ROLES', 'MANAGE_CHANNELS', 'MANAGE_WEBHOOKS', 'MANAGE_INVITES', 'VIEW_AUDIT_LOG', 'MANAGE_EMOJIS', 'MANAGE_EVENTS'] as const).map((right) => {
    const clerk = person(right.toLowerCase());
    w.member(garden, clerk, [w.role(garden, right, P[right], 1)]);
    return clerk;
  });
  const area = w.channel(garden, 'guild_category', 'Inside', { position: 1 });
  /** With nothing in it that anyone else could see. */
  w.channel(garden, 'guild_category', 'Bare', { position: 20 });
  const wreck = w.channel(garden, 'guild_category', 'Wreck', { position: 21, deleted_at: w.at(-60_000) });
  w.override(wreck, 'role', garden, 0n, P.SEND_MESSAGES);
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
    busy: w.channel(garden, 'guild_text', 'busy', { position: 11 }),
    goneVoice: w.channel(garden, 'guild_voice', 'Lost talk', { position: 12, deleted_at: w.at(-60_000) }),
    goneStage: w.channel(garden, 'guild_stage', 'Lost stage', { position: 13, deleted_at: w.at(-60_000) }),
    /** Its category was deleted. */
    left: w.channel(garden, 'guild_text', 'left behind', { parent_id: wreck, position: 14 }),
  };
  w.override(area, 'role', garden, 0n, P.VIEW_CHANNEL | P.CONNECT);
  w.override(area, 'role', roles.club, P.VIEW_CHANNEL | P.CONNECT, 0n);
  w.override(area, 'member', kid.id, P.VIEW_CHANNEL, 0n);
  w.override(channels.lobby, 'role', garden, P.VIEW_CHANNEL, 0n);
  w.override(channels.lobby, 'member', mona.id, 0n, P.VIEW_CHANNEL);
  w.override(channels.fresh, 'role', garden, 0n, P.READ_MESSAGE_HISTORY);
  w.override(channels.fresh, 'role', roles.quiet, 0n, P.SEND_MESSAGES);
  w.override(channels.fresh, 'member', nora.id, P.READ_MESSAGE_HISTORY, 0n);
  w.override(channels.gone, 'role', garden, 0n, P.SEND_MESSAGES);
  // Two reasons to be refused at once.
  for (const channel of [channels.forum, channels.link]) w.override(channel, 'role', roles.quiet, 0n, P.SEND_MESSAGES);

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
    staff: said(stan, 'from the staff'),
    moderator: said(moda, 'and from me'),
    removed: said(nick, 'not to be seen', { deleted_at: w.at(-60_000) }),
    expired: said(nick, 'too late', { expire_after_seconds: 60, expires_at: w.at(-1000) }),
    expiring: said(nick, 'soon gone', { expire_after_seconds: 7200, expires_at: w.at(HOUR) }),
    planted: said(nora, 'planting roses'),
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
  // At the same moment: whoever signed up first goes first.
  for (const [who, emoji] of [[adam, 'z'], [mona, 'm'], [nick, 'a']] as const) {
    w.add('reactions', { message_id: messages.hello, user_id: who.id, emoji, created_at: w.at(0) });
  }
  const poll = w.add('polls', { id: w.id(), message_id: messages.poll, question: 'Which "one"?', multiple_choice: true, expires_at: w.at(HOUR), created_at: w.at(-HOUR) }).id;
  const options = ([['yes', 1], ['no', 2], ['é', 0]] as const).map(([text, position]) =>
    w.add('poll_options', { id: w.id(), poll_id: poll, text, position, created_at: w.at(-HOUR) }).id,
  );
  for (const [option, who] of [[0, nick], [0, mona], [1, nick], [1, dan]] as const) {
    w.add('poll_votes', { poll_id: poll, option_id: options[option], user_id: who.id, created_at: w.at(-HOUR) });
  }
  const secret = w.message(channels.club, nora, 'only for the club');
  w.attachment(secret, 'secret.png');
  const forward = (source: string, content: string | null) =>
    said(nora, 'look', {
      forwarded_from_message_id: source,
      forwarded_content: content,
      forwarded_author_name: 'Nora',
      forwarded_author_avatar: null,
      forwarded_channel_name: 'club',
      forwarded_created_at: w.at(-HOUR),
      forwarded_attachments: [{ id: '1', url: '/cdn/1/s.png', filename: 's.png', contentType: null, size: 5 }],
    });
  const forwards = {
    whole: forward(secret, 'only for the club'),
    /** Its source says something else today. */
    ofEdited: forward(w.message(channels.club, nora, 'not for you either', { edited_at: w.at(-60_000) }), 'as it was'),
    ofDeleted: forward(w.message(channels.club, nora, 'taken back', { deleted_at: w.at(-60_000) }), 'taken back'),
    ofPurged: forward(w.id(), 'what was purged'),
    /** Its time is up, and nobody has cleared it away yet. */
    ofExpired: forward(w.message(channels.club, nora, 'too late', { expire_after_seconds: 60, expires_at: w.at(-1000) }), 'too late'),
    ofGoneAuthor: forward(w.message(channels.gone, dan, 'both gone'), 'both gone'),
    /** From before there were snapshots. */
    old: said(nora, '', { forwarded_from_message_id: hello }),
    ofNothing: said(nora, '', { forwarded_from_message_id: w.id() }),
  };
  w.message(channels.fresh, olga, 'the past', { pinned: true });
  w.message(channels.lobby, olga, 'in the lobby');
  w.message(channels.gone, olga, 'lost');
  // More than a page.
  for (let n = 0; n < 60; n++) {
    const id = w.message(channels.busy, n % 3 ? nick : nora, `number ${n} for <@!${nick.id}>`, { pinned: n < 55, mentions_everyone: n % 2 === 0 });
    w.add('message_user_mentions', { message_id: id, user_id: nick.id });
    w.attachment(id, `${n}.bin`, { content_type: ['image/png', 'video/mp4', 'application/zip', 'xvideo/x'][n % 4], created_at: w.at(w.tick()) });
    w.channel(garden, 'public_thread', `about ${n}`, { parent_id: channels.busy, parent_message_id: id, thread_archived_at: n % 5 ? null : w.at(-60_000) });
  }
  for (const [name, more] of [['removed', { deleted_at: w.at(-60_000) }], ['late', { expires_at: w.at(-1000) }]] as const) {
    const id = w.message(channels.busy, nick, `number ${name}`, { pinned: true, ...more });
    w.attachment(id, `${name}.png`);
    w.add('message_user_mentions', { message_id: id, user_id: nick.id });
    w.react(id, '👍', nick);
  }
  const thread = w.channel(garden, 'public_thread', 'a thread', {
    parent_id: general,
    parent_message_id: hello,
    thread_last_activity_at: w.at(-HOUR),
    thread_auto_archive_minutes: 60,
  });
  w.message(thread, nick, 'in the thread');
  const inside = (parent: string | null, name: string) => {
    const id = w.channel(garden, 'public_thread', name, { parent_id: parent });
    w.message(id, olga, name);
    return id;
  };
  const threads = {
    /** Sees whoever sees the channel, whatever is set on the thread itself. */
    ofClub: inside(channels.club, 'of the club'),
    ofGone: inside(channels.gone, 'of a channel that is gone'),
    ofThread: inside(thread, 'in a thread'),
    ofNothing: inside(null, 'on its own'),
  };
  w.override(threads.ofClub, 'role', garden, P.VIEW_CHANNEL | P.READ_MESSAGE_HISTORY, 0n);
  w.channel(garden, 'public_thread', 'a thread that is gone', { parent_id: general, deleted_at: w.at(-60_000) });
  // Mentions in every kind of place.
  for (const place of [...Object.values(channels), ...Object.values(threads), thread]) {
    const id = w.message(place, nora, `<@${nick.id}> and <@${dan.id}>, <@1> in <#${place}> with <@&${roles.club}> <@ <@>`);
    for (const who of [nick, mona, pete, bea]) w.add('message_user_mentions', { message_id: id, user_id: who.id });
  }

  // ── What belongs to the server ───────────────────────────────────────
  const meadow = w.guild('Meadow', mona, {
    description: 'All in 100% flower',
    banner_url: '/cdn/banners/meadow.webp',
    vanity_url_code: `meadow${w.number}`,
    discoverable: true,
    discovery_description: 'Come_in',
    discovery_category: 'Music',
    member_count: 3,
    rules_content: 'Be kind',
    rules_updated_at: w.at(-HOUR / 2),
    min_account_age_minutes: 5,
    require_verified_email: true,
    raid_mode_enabled: true,
    join_rate_limit_count: 10,
    join_rate_limit_seconds: 60,
    afk_channel_id: channels.voice,
    afk_timeout_seconds: 60,
    system_channel_id: general,
    welcome_channel_id: general,
    welcome_message_enabled: true,
    welcome_message_template: 'Hi {user}',
  });
  for (const who of [nick, bob]) w.member(meadow, who);
  w.member(meadow, nora, [], { joined_at: w.at(-2 * HOUR) });
  // More than a page.
  const guests = Array.from({ length: 50 }, (_, n) => person(`guest${n}`));
  for (const guest of guests) w.member(meadow, guest);
  w.react(messages.poll, '🎉', ...guests);
  for (let n = 0; n < 25; n++) w.guild(`Plot ${n}`, stan, { discoverable: true, member_count: n % 3 });
  w.guild('Pond', olga, { discoverable: true, member_count: 3 });
  w.guild('Hidden pond', olga);
  const lost = w.guild('Lost', olga, { discoverable: true, deleted_at: w.at(-60_000) });
  w.member(lost, nick);

  const kept = (table: string, row: Row) => w.add(table, { id: w.id(), guild_id: garden, created_at: w.at(-HOUR), ...row }).id as string;
  for (const [name, more] of [
    ['bloom', { uploaded_by: nick.id }],
    ['wilt', { animated: true, uploaded_by: null }],
  ] as const) {
    kept('guild_emojis', { name, url: `/cdn/emojis/${name}.webp`, ...more });
  }
  kept('stickers', { name: 'bow', description: 'A "bow"', url: '/cdn/stickers/bow.webp', uploaded_by: null });
  for (const [rule_type, more] of [
    ['word_blocklist', { patterns: ['weed', 'é "x"'], exempt_role_ids: [roles.mod], exempt_channel_ids: [general] }],
    ['repeat_message', { threshold: 3, window_seconds: 10, action: 'block_and_timeout', timeout_seconds: 60, enabled: false }],
  ] as Array<[string, Row]>) {
    kept('automod_rules', { name: rule_type, rule_type, updated_at: w.at(-HOUR / 2), ...more });
  }
  for (const [who, moderator_id, reason] of [[ban, olga.id, 'weeds'], [otto, null, null], [stan, dan.id, '']] as const) {
    w.add('bans', { guild_id: garden, user_id: who.id, moderator_id, reason, created_at: w.at(-HOUR / 2) });
  }
  for (const [action, target_type, more] of [
    ['member.kick', 'member', { actor_id: olga.id, target_id: ban.id, reason: 'weeds' }],
    ['member.ban', 'member', { actor_id: mona.id, target_id: ban.id }],
    ['role.update', 'role', { actor_id: olga.id, target_id: roles.mod, changes: { name: ['Mod', 'Mods'], position: [1, 2.5], é: null } }],
    ['guild.update', 'guild', { actor_id: dan.id, changes: {} }],
    ['member_leave', 'member', { actor_id: null, changes: null }],
    ...[general, channels.club, channels.fresh, channels.gone].map((channelId) => ['automod.rule_triggered', 'automod_rule', { actor_id: nora.id, changes: { ruleName: 'words', snippet: 'weed', channelId } }]),
  ] as Array<[string, string, Row]>) {
    kept('audit_log_entries', { action, target_type, ...more });
  }
  for (let n = 0; n < 50; n++) kept('audit_log_entries', { action: 'message.delete', target_type: 'message', target_id: messages.liked, actor_id: mona.id });
  const reported = (row: Row) => kept('reports', { reporter_id: nick.id, target_type: 'message', target_user_id: nora.id, reason: 'spam', ...row });
  reported({ message_id: messages.liked, channel_id: general, message_content: 'like this' });
  reported({ channel_id: channels.club, message_content: 'only for the club', details: 'See "there"' });
  reported({ channel_id: channels.fresh, message_content: 'the past' });
  reported({ channel_id: channels.gone, message_content: 'lost' });
  reported({ reporter_id: null, message_content: 'from nowhere' });
  reported({ target_type: 'user', target_user_id: dan.id, status: 'resolved', handled_by_id: mona.id, handled_at: w.at(-60_000), resolution_note: 'Done' });
  reported({ target_type: 'user', target_user_id: null, status: 'dismissed' });
  reported({ target_type: 'user', target_user_id: mona.id });
  for (let n = 0; n < 50; n++) reported({ target_type: 'user', status: 'resolved', reason: `spam ${n}` });
  for (const [emoji, message_id, created] of [['🌷', hello, 1], ['🌻', hello, 1], ['a', messages.liked, 1], ['b', messages.liked, 2]] as const) {
    w.add('reaction_roles', { message_id, emoji, guild_id: garden, channel_id: general, role_id: roles.club, created_at: w.at(-created * HOUR) });
  }
  const invited = (kind: string, row: Row = {}) => w.add('invites', { code: `${kind}-${w.number}`, guild_id: garden, channel_id: general, inviter_id: olga.id, created_at: w.at(-HOUR), ...row }).code as string;
  const invites = [
    invited('open'),
    invited('few', { max_uses: 5, uses: 4, expires_at: w.at(HOUR) }),
    invited('none', { max_uses: 5, uses: 5, created_at: w.at(-2 * HOUR) }),
    invited('late', { expires_at: w.at(-1000), inviter_id: null }),
    invited('meadow', { guild_id: meadow }),
    invited('lost', { guild_id: lost }),
  ];
  w.add('webhooks', { id: w.id(), channel_id: general, guild_id: garden, name: 'Olds', avatar_url: 'https://example.test/w.png', token: `u${w.number}`, created_at: w.at(-HOUR) });
  w.add('webhooks', { id: w.id(), channel_id: general, guild_id: garden, name: 'Before', avatar_url: '/cdn/w.webp', token: `v${w.number}`, created_at: w.at(-2 * HOUR) });

  // Bots whose owner is banned, was banned for a while, is gone, or is a bot.
  const owned = (name: string, by: Person, more: Row = {}) => person(name, { is_bot: true, bot_owner_id: by.id, ...more });
  const freed = person('freed', { banned_at: w.at(-HOUR), banned_until: w.at(-60_000) });
  w.member(garden, freed);
  const bella = owned('bella', olga, { bot_event_url: 'https://example.test/"hook"', deleted_at: w.at(-1000) });
  const bots = [bob, owned('ofbanned', ban), owned('offreed', freed), owned('ofgone', dan), owned('ofbot', bob), owned('bannedbot', olga, { banned_at: w.at(-HOUR) }), owned('freedbot', olga, { banned_at: w.at(-HOUR), banned_until: w.at(-60_000) }), owned('gonebot', olga, { deleted_at: w.at(-HOUR) }), person('nobodysbot', { is_bot: true })];
  for (const bot of bots) {
    if (bot !== bob) w.member(garden, bot);
    for (const [name, guild_id] of [['there', meadow], ['everywhere', null], ['here', garden]] as const) {
      w.add('bot_commands', { id: w.id(), bot_id: bot.id, guild_id, name, description: `Says "${name}"`, created_at: w.at(-HOUR) });
    }
  }

  const event = (name: string, row: Row = {}) => kept('scheduled_events', { creator_id: olga.id, name, start_at: w.at(HOUR), location_kind: 'external', location_text: 'the "pond"', updated_at: w.at(-HOUR / 2), ...row });
  const at = (channel: string): Row => ({ location_kind: 'voice_channel', location_channel_id: channel, location_text: null });
  const events = {
    walk: event('A walk', { description: 'Bring a "hat"', end_at: w.at(2 * HOUR), image_url: 'https://example.test/walk.png' }),
    talk: event('A talk', { ...at(channels.voice), status: 'active', start_at: w.at(-60_000), image_url: '/cdn/events/talk.webp' }),
    club: event('For the club', at(channels.clubVoice)),
    gone: event('Nowhere', at(channels.goneVoice)),
    elsewhere: event('Elsewhere', at(w.channel(meadow, 'guild_voice', 'Bees'))),
    past: event('Long ago', { status: 'completed', start_at: w.at(-HOUR), creator_id: null }),
    off: event('Never', { status: 'canceled', creator_id: dan.id }),
    meadow: event('In the meadow', { guild_id: meadow }),
    lost: event('In a lost place', { guild_id: lost }),
    tomorrow: event('Tomorrow', { start_at: w.at(24 * HOUR) }),
  };
  // More than are shown.
  for (let n = 0; n < 50; n++) w.add('event_rsvps', { event_id: event(`Day ${n}`, { start_at: w.at((100 - n) * HOUR) }), user_id: nick.id, status: 'going' });
  for (const [which, who, status] of [
    [events.walk, nick, 'going'], [events.walk, nora, 'going'], [events.walk, mona, 'maybe'], [events.walk, dan, 'declined'], [events.walk, olga, 'going'],
    [events.club, nora, 'going'], [events.club, nick, 'maybe'], [events.talk, nick, 'declined'], [events.gone, nick, 'going'], [events.meadow, nick, 'maybe'],
    [events.past, nick, 'going'], [events.off, nick, 'maybe'], [events.lost, nick, 'going'], [events.tomorrow, nick, 'going'], [events.walk, pam, 'going'],
  ] as const) {
    w.add('event_rsvps', { event_id: which, user_id: who.id, status, created_at: w.at(who === mona ? -2 * HOUR : -HOUR), updated_at: w.at(-60_000) });
  }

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
    /** With a child, whose guardian reads along. */
    child: w.dm([nick, kid], 'dm', { e2ee_enabled: true, e2ee_salt: 'c2FsdA==', e2ee_verifier: 'dg==', e2ee_purge_proof_hash: 'p' }),
    childOpen: w.dm([nora, kid]),
    /** Whom the other one has left. */
    childAlone: w.dm([kid], 'dm', { e2ee_enabled: true, e2ee_salt: 'c2FsdA==', e2ee_verifier: 'dg==' }),
    childGroup: w.dm([nora, nick, kid], 'group_dm', { e2ee_enabled: true, e2ee_salt: 'c2FsdA==' }),
    childFriend: w.dm([bea, kid]),
    home: w.dm([pam, kid], 'dm', { e2ee_enabled: true, e2ee_salt: 'c2FsdA==', e2ee_verifier: 'dg==', e2ee_purge_proof_hash: 'p' }),
    grown: w.dm([nick, grown], 'dm', { e2ee_enabled: true, e2ee_salt: 'c2FsdA==' }),
    unsaid: w.dm([gus, unsaid]),
    kim: w.dm([nick, kim]),
    blocked: w.dm([nora, timo]),
    /** In a group they hear each other all the same. */
    foes: w.dm([nora, timo], 'group_dm', { name: 'Foes', dm_owner_id: nora.id }),
    /** Nobody has written there. */
    silent: w.dm([nick, dan]),
    silentToo: w.dm([nick, ban]),
  };
  for (const [dm, from, to] of [[dms.shy, nick, bea], [dms.open, nora, nick], [dms.group, otto, nick], [dms.alone, nora, nora], [dms.blocked, timo, nora]] as const) {
    w.add('message_user_mentions', { message_id: w.message(dm, from, `hello <@${to.id}>, and hello <#1>`), user_id: to.id });
  }
  w.message(dms.shy, nick, 'hello, your pet is hungry', { type: 'system_pet' });
  // Where Bea isn't any more, and newer than what she may read.
  w.add('message_user_mentions', { message_id: w.message(general, nora, `come back, <@${bea.id}>`), user_id: bea.id });

  // ── What people keep, have read, and are yet to say ──────────────────
  const read = [...Object.values(messages), secret, ...Object.values(forwards)];
  for (const [n, message_id] of read.entries()) w.add('saved_messages', { user_id: nick.id, message_id, saved_at: w.at(-60_000 - n * 1000) });
  const inEach = [...w.tables.get('channels')!].filter((c) => c.last_message_id).map((c) => c.last_message_id as string);
  // In the same millisecond, but not at the same time.
  for (const [n, message_id] of inEach.entries()) {
    for (const who of [nick, nora, otto]) w.add('saved_messages', { user_id: who.id, message_id, saved_at: w.at(-30_000).replace('Z', `${String((n * 7) % 10)}00Z`) });
  }
  for (const [n, channel_id] of [...Object.values(channels), ...Object.values(dms)].entries()) {
    w.add('read_states', { user_id: nick.id, channel_id, last_message_id: n % 3 ? hello : null, mention_count: n });
  }
  // Has read all there is so far, and was mentioned before that.
  for (const { id, last_message_id } of w.tables.get('channels')!) if (last_message_id) w.add('read_states', { user_id: nora.id, channel_id: id, last_message_id, mention_count: 2 });
  const file = { url: '/cdn/1/a.png', filename: 'a "b" é.png', contentType: 'image/png', size: 5.5 };
  for (let n = 0; n < 52; n++) {
    const row = { id: w.id(), channel_id: general, content: `later ${n}`, scheduled_for: w.at(Math.floor(n / 2) * HOUR), created_at: w.at(-HOUR) };
    const failed = n % 4 ? {} : { attempts: 3, last_error: 'No "rights"', reply_to_message_id: hello, attachments_json: [file, null, 'é'] };
    w.add('scheduled_messages', { ...row, author_id: nick.id, ...failed });
  }
  const day = (ago: number) => w.at(-ago * 24 * HOUR).slice(0, 10);
  for (const [channel_id, last_counted_day, streak] of [
    [dms.open, day(0), 5], [dms.shy, day(1), 20_000], [dms.secret, day(2), 7], [dms.child, day(0), 0], [dms.kim, null, 3],
  ] as const) {
    w.add('dm_streaks', { channel_id, user_a_id: nick.id, user_b_id: nora.id, last_counted_day, streak });
  }
  const poke = (channel_id: string, from: Person, to: Person, poke_type: string, more: Row = {}) =>
    w.add('pokes', { id: w.id(), channel_id, initiator_id: from.id, recipient_id: to.id, poke_type, created_at: w.at(-HOUR), ...more });
  poke(dms.open, nora, nick, 'fire', { seen: true });
  poke(dms.open, nora, nick, 'like');
  poke(dms.open, nora, nick, 'poke', { resolved: true });
  poke(dms.open, nora, nick, 'poke', { created_at: w.at(-73 * HOUR) });
  poke(dms.open, nick, nora, 'poke', { resolved: true });
  poke(dms.shy, bea, nick, 'heart', { seen: true });
  poke(dms.shy, nick, bea, 'wave', { created_at: w.at(-71 * HOUR) });
  poke(dms.secret, otto, nick, 'unknown');
  poke(dms.alone, nora, nick, 'poke');
  poke(dms.group, nora, nick, 'poke');
  poke(dms.childFriend, bea, kid, 'poke');
  for (const [channel, a, b] of [
    [dms.child, nick, kid], [dms.home, pam, kid], [dms.blocked, nora, timo], [dms.grown, nick, grown], [dms.unsaid, gus, unsaid], [dms.kim, nick, kim],
  ] as const) {
    poke(channel, a, b, 'wave');
    poke(channel, b, a, channel === dms.kim ? 'fire' : 'wave');
  }
  for (const [owner, of, nickname] of [[nick, otto, 'é 🌷'], [nick, nora, 'No "no"'], [nora, nick, 'N']] as const) {
    w.add('dm_nicknames', { owner_id: owner.id, target_id: of.id, nickname });
  }
  for (const [target_type, target_id, level] of [['channel', dms.open, 'all'], ['guild', garden, 'nothing'], ['channel', channels.general, 'mentions'], ['guild', meadow, 'mentions']] as const) {
    w.add('notification_overrides', { user_id: nick.id, target_type, target_id, level });
  }
  w.add('dm_settings', { channel_id: dms.open, ttl_seconds_after_read: 7200 });
  w.add('dm_settings', { channel_id: dms.shy });
  w.add('dm_notification_prefs', { channel_id: dms.open, user_id: nick.id, show_content: true });
  w.add('dm_notification_prefs', { channel_id: dms.open, user_id: nora.id, show_content: false });
  for (const channel of [dms.open, dms.shy]) {
    const other = channel === dms.open ? nora : bea;
    w.message(channel, nick, 'read', stamps);
    w.message(channel, nick, 'delivered', { delivered_at: stamps.delivered_at });
    w.message(channel, nick, 'soon gone', { ...stamps, expire_after_seconds: 7200, expires_at: w.at(HOUR) });
    w.message(channel, other, 'soon gone too', { ...stamps, expire_after_seconds: 7200, expires_at: w.at(HOUR) });
    w.message(channel, null, 'from someone who is gone');
    w.message(channel, other, 'new for nick', { delivered_at: stamps.delivered_at });
    w.message(channel, other, 'and a timed one', { expire_after_seconds: 30 });
    w.message(channel, nick, '', { type: 'system_call', metadata: { call: { startedAt: w.at(-HOUR), endedAt: w.at(-HOUR / 2) } } });
    w.message(channel, other, 'your pet has been fed', { type: 'system_pet' });
  }
  w.message(dms.group, nick, 'read by one of them', stamps);
  w.message(dms.group, nick, 'soon gone', { ...stamps, expire_after_seconds: 7200, expires_at: w.at(HOUR) });
  w.message(dms.group, nora, 'to both');
  w.message(dms.group, otto, 'from otto');
  w.message(dms.secret, otto, 'enc:e2ee:AAAA');
  w.message(dms.alone, nick, 'to nobody');
  w.message(dms.alone, nick, 'read before they left', { ...stamps, expire_after_seconds: 7200, expires_at: w.at(HOUR) });

  // ── Who is talking ───────────────────────────────────────────────────
  const talks = w.talks.bind(w);
  talks(nick, channels.voice, { self_deaf: true });
  talks(mona, channels.voice, { self_mute: true, self_mute_at: w.at(-60_000) });
  // At the same moment.
  for (const who of [adam, timo]) talks(who, channels.voice, { joined_at: w.at(0) });
  talks(mute, channels.goneVoice);
  talks(nora, channels.clubVoice, { moved_from_channel_id: channels.voice });
  talks(olga, channels.stage);
  talks(kid, channels.stage);
  talks(otto, dms.open);
  for (const [who, speaks, asks, joined] of [[olga, true, false, 1], [kid, false, true, 1], [pete, false, false, 0]] as const) {
    w.sits(who, channels.stage, { is_speaker: speaks, hand_raised: asks, joined_at: w.at(joined) });
  }
  w.sits(mute, channels.goneStage, { joined_at: w.at(0) });

  for (const table of [
    'reactions', 'message_user_mentions', 'poll_votes', 'poll_options', 'attachments', 'voice_states', 'stage_participants', 'guild_members', 'member_roles',
    'roles', 'permission_overrides', 'bans', 'automod_rules', 'reaction_roles', 'invites', 'webhooks', 'bot_commands', 'scheduled_events', 'event_rsvps',
    'guild_emojis', 'stickers', 'relationships', 'dm_recipients', 'parent_child_links', 'subscriptions', 'pokes', 'dm_nicknames', 'notification_overrides', 'users',
    'saved_messages', 'read_states', 'scheduled_messages', 'messages', 'channels', 'push_subscriptions', 'apns_device_tokens',
  ]) {
    w.turn(table);
  }
  return {
    /** Everyone who has to do with the garden. */
    everyone: [...Object.values(people), bob, ...clerks],
    ...people, bob, clerks, family, secret, bots: [...bots, bella], garden, meadow, lost, roles, area, channels, messages, forwards, sticker, hook, poll, options, thread, threads, dms, invites, events,
  };
}

export type Town = ReturnType<typeof town>;
