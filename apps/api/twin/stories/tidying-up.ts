/** What the server clears away by itself: what has run out, and what nobody uses
 *  any more (src/jobs.ts). */
import type { Row } from '../side';
import type { Story } from '../twin';
import type { Person, World } from '../world';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A server that has been deleted. */
function deleted(w: World, owner: Person, name: string, begun?: number): string {
  const id = w.guild(name, owner, { deleted_at: w.at(-3 * HOUR), icon_url: w.picture() });
  w.tables.set('guild_members', w.tables.get('guild_members')!.filter((one) => one.guild_id !== id));
  if (begun !== undefined) w.add('guild_removals', { guild_id: id, begun_at: w.at(-begun) });
  return id;
}

const withoutSessions = (w: World, who: Person) => w.tables.set('sessions', w.tables.get('sessions')!.filter((one) => one.user_id !== who.id));

const over: Story = {
  name: 'tidying up: what has run out',
  more(w, { olga, nick, nora, adam, ban, dan, garden, meadow, lost, channels }) {
    for (const [n, days] of [8, 6, 0].entries()) {
      w.add('sessions', { id: w.id(), user_id: olga.id, refresh_token_hash: `over${n}-${w.number}`, expires_at: w.at(-days * DAY - MINUTE), revoked_at: days ? w.at(-days * DAY) : null });
    }
    // Away for longer than a session lasts, and here since long before that. Their last
    // one stays, and with it their account.
    const away = w.person('away', { created_at: w.at(-400 * DAY) });
    withoutSessions(w, away);
    for (const [n, days] of [39, 38, 38].entries()) {
      const where = { user_agent: 'a phone', ip_address: '192.0.2.7', previous_refresh_token_hash: `before${n}-${w.number}` };
      w.add('sessions', { id: w.id(), user_id: away.id, refresh_token_hash: `away${n}-${w.number}`, last_used_at: w.at(-days * DAY), expires_at: w.at((30 - days) * DAY - MINUTE), ...where });
    }
    for (const who of [nick, nora]) for (const days of [61, 59]) w.add('dropped_push_endpoints', { user_id: who.id, endpoint_hash: `${days}`.repeat(32), dropped_at: w.at(-days * DAY) });
    const invite = (name: string, created: number, more: Row) =>
      w.add('invites', { code: `${name}-${w.number}`, guild_id: garden, channel_id: channels.general, inviter_id: nick.id, created_at: w.at(-created * DAY), ...more });
    for (const days of [8, 6]) {
      invite(`over${days}`, 20, { expires_at: w.at(-days * DAY) });
      // One can be used more often than that, by two at once.
      invite(`spent${days}`, days, { max_uses: 1, uses: 1 });
      invite(`more${days}`, days, { max_uses: 1, uses: 2, expires_at: w.at(DAY) });
    }
    invite('ever', 400, { uses: 9 });
    invite('left', 400, { max_uses: 10, uses: 9 });
    for (const [n, until] of [-MINUTE, HOUR].entries()) w.person(`timed${n}`, { banned_at: w.at(-DAY), banned_until: w.at(until) });
    // Three, of whom one is banned and one gone.
    for (const who of [adam, ban, dan]) w.member(meadow, who);
    for (const [guild, row] of [[garden, { discoverable: true, member_count: 1 }], [meadow, { discoverable: true }], [lost, { discoverable: true }]] as const) {
      Object.assign(w.tables.get('guilds')!.find((one) => one.id === guild)!, row);
    }
    w.guild('Hidden', nora, { member_count: 7 });
    w.guild('Right', nora, { discoverable: true, member_count: 1 });
  },
  async tell({ job, get, town: { olga, nick, mona, pam, garden } }) {
    for (const name of ['sessions', 'push-endpoints', 'invites', 'perks', 'timed-bans', 'member-counts']) await job(name);
    for (const name of ['sessions', 'invites', 'member-counts', 'inactive-accounts']) await job(name);
    await get(olga, `/guilds/${garden}/invites`);
    await get(nick, '/discovery');
    for (const who of [mona, pam]) await get(who, '/users/@me');
  },
};

const unused: Story = {
  name: 'tidying up: accounts that nobody uses',
  settings: { INACTIVITY_TTL_DAYS: '30', INVITE_PRUNE_GRACE_DAYS: '0' },
  more(w, { olga, nick, garden, channels, roles }) {
    const old = (name: string, seen: number | null, more: Row = {}) => {
      const who = w.person(name, { created_at: w.at(-400 * DAY), ...more });
      if (seen === null) withoutSessions(w, who);
      else w.tables.get('sessions')!.find((one) => one.user_id === who.id)!.last_used_at = w.at(-seen * DAY);
      return who;
    };
    const again = (who: Person, seen: number, more: Row = {}) =>
      w.add('sessions', { id: w.id(), user_id: who.id, refresh_token_hash: `again-${who.id}`, expires_at: w.at(DAY), last_used_at: w.at(-seen * DAY), ...more });

    // With all that hangs on an account.
    const gone = old('gone', 31, { avatar_url: w.picture(), is_moderator: true });
    w.member(garden, gone, [roles.club], { avatar_url: w.picture() });
    const said = w.message(channels.general, gone, 'words that stay', { created_at: w.at(-31 * DAY) });
    w.attachment(said, 'a.png');
    w.react(said, '👍', gone, nick);
    w.react(w.message(channels.general, nick, 'for the others'), '👍', gone, nick);
    const dm = w.dm([gone, nick]);
    for (const who of [gone, nick]) w.message(dm, who, 'between us', { created_at: w.at(-32 * DAY) });
    w.add('relationships', { user_id: gone.id, target_id: nick.id, type: 'friend', created_at: w.at(-HOUR) });
    w.add('relationships', { user_id: nick.id, target_id: gone.id, type: 'friend', created_at: w.at(-HOUR) });
    w.add('invites', { code: `of-gone-${w.number}`, guild_id: garden, channel_id: channels.general, inviter_id: gone.id, created_at: w.at(-HOUR) });
    w.add('invites', { code: `over-${w.number}`, guild_id: garden, channel_id: channels.general, inviter_id: gone.id, created_at: w.at(-HOUR), expires_at: w.at(-MINUTE) });
    const robot = w.person('robot', { is_bot: true, bot_owner_id: gone.id, bot_token_hash: `h${gone.id}` });
    w.member(garden, robot);
    w.message(channels.general, robot, 'beep');

    old('never', null);
    again(old('twice', 40), 32);
    old('looked', 40, { last_seen_at: w.at(-31 * DAY) });
    // Of two one can't go.
    old('held', 90);
    // All these stay.
    w.person('fresh', { created_at: w.at(-29 * DAY) });
    withoutSessions(w, w.person('soon', { created_at: w.at(-29 * DAY) }));
    old('late', 29);
    again(old('back', 40), 5);
    again(old('revoked', 40), 5, { revoked_at: w.at(-5 * DAY) });
    old('seen', null, { last_seen_at: w.at(-29 * DAY) });
    w.message(channels.general, old('wrote', null), 'not long ago', { created_at: w.at(-29 * DAY) });
    old('boss', 90, { is_admin: true });
    old('beep', null, { is_bot: true, bot_owner_id: olga.id });
    old('dead', 90, { deleted_at: w.at(-DAY) });
    w.guild('Still there', old('owner', 90));
    w.guild('Not any more', old('once', 90), { deleted_at: w.at(-DAY) });
  },
  async tell({ job, get, meanwhile, change, world, town: { olga, nick, garden, channels } }) {
    // As long as nobody was here lately, nobody could come back either. The last
    // time that somebody was is longer ago than an account may be unused.
    const was = (days: number) => change(`INSERT INTO messages (id, channel_id, author_id, content, created_at) VALUES (${world.id(-days * DAY)}, ${channels.general}, ${nick.id}, 'long ago', '${world.at(-days * DAY)}')`);
    await job('inactive-accounts');
    await was(40);
    await job('inactive-accounts');
    await was(20);
    const held = world.tables.get('users')!.find((one) => String(one.username).startsWith('held'))!.id;
    await meanwhile('DELETE ON users', `IF OLD.id = ${held} THEN RAISE EXCEPTION 'something holds on to it'; END IF; RETURN OLD`, () => job('inactive-accounts'));
    await job('inactive-accounts');
    await job('inactive-accounts');
    await job('invites');
    await get(nick, '/users/@me/channels');
    await get(nick, '/users/@me/relationships');
    await get(olga, `/channels/${channels.general}/messages?limit=10`);
    await get(olga, `/guilds/${garden}/members`);
    await change(`UPDATE sessions SET last_used_at = '${world.at(-31 * DAY)}' WHERE last_used_at < '${world.at(-4 * DAY)}'`);
    await job('inactive-accounts');
  },
};

const families: Story = {
  name: 'tidying up: families',
  more(w, { bob, olga, nick, kid, garden, family }) {
    const { gina, gil, gus, kim, grown, alone, young, tiny } = family;
    const link = (parent: Person, child: Person, more: Row) => w.add('parent_child_links', { parent_id: parent.id, child_id: child.id, created_at: w.at(-40 * DAY), ...more });
    link(gina, grown, { status: 'active' });
    // Of them nobody knows how old they are.
    link(gus, w.person('none', { date_of_birth: null }), { status: 'active' });
    for (const [child, status] of [[young, 'active'], [alone, 'pending'], [kim, 'revoked']] as const) link(bob, child, { status, initiated_by: 'child' });
    link(w.person('helper', { is_bot: true, bot_owner_id: nick.id }), young, { status: 'pending', created_at: w.at(-HOUR) });
    const some = Array.from({ length: 7 }, (_, n) => w.person(`child${n}`, { date_of_birth: '2012-01-01' }));
    for (const [n, more] of ([
      { initiated_by: 'child', created_at: w.at(-31 * DAY) },
      { initiated_by: 'child', created_at: w.at(-29 * DAY) },
      // What an adult has asked for waits as long as it takes, until the child has said yes.
      { initiated_by: 'parent' },
      { initiated_by: 'parent', agreed_at: w.at(-31 * DAY) },
      { initiated_by: 'parent', agreed_at: w.at(-29 * DAY) },
      { initiated_by: 'child', agreed_at: w.at(-29 * DAY) },
      { initiated_by: 'child', status: 'active' },
    ] as Row[]).entries()) link(gil, some[n]!, { status: 'pending', ...more });
    for (const [child, status, days] of [[kid, 'pending', 31], [kid, 'pending', 29], [kid, 'approved', 31], [kid, 'denied', 31], [kim, 'pending', 31], [tiny, 'pending', 400]] as const) {
      w.add('child_requests', { id: w.id(), child_id: child.id, type: 'friend', target_user_id: olga.id, status, created_at: w.at(-days * DAY) });
      w.add('child_requests', { id: w.id(), child_id: child.id, type: 'guild', guild_id: garden, status, created_at: w.at(-days * DAY) });
    }
  },
  async tell({ job, get, change, world, town: { bob, pam, kid, family } }) {
    const see = async () => {
      for (const who of [pam, kid, bob, family.grown, family.almost, family.young, family.gil, family.gina]) await get(who, '/family/me');
    };
    for (const name of ['children-of-age', 'bots-as-guardians', 'unanswered-requests']) await job(name);
    await see();
    for (const name of ['children-of-age', 'bots-as-guardians', 'unanswered-requests']) await job(name);
    // More than go in one step.
    await change(`INSERT INTO child_requests (id, child_id, type, created_at) SELECT ${world.id()} + n, ${kid.id}, 'friend', '${world.at(-31 * DAY)}' FROM generate_series(1, 1203) n`);
    await job('unanswered-requests');
    await get(pam, '/family/requests');
  },
};

const servers: Story = {
  name: 'tidying up: deleted servers',
  more(w, { olga, nick, bea }) {
    const full = deleted(w, olga, 'Full', 2 * HOUR);
    const general = w.channel(full, 'guild_text', 'general', { deleted_at: w.at(-2 * HOUR) });
    const thread = w.channel(full, 'public_thread', 'thread', { parent_id: general, deleted_at: w.at(-2 * HOUR) });
    for (const channel of [general, thread]) {
      const first = w.message(channel, nick, 'the first');
      w.react(first, '👍', bea);
      for (const name of ['a.png', 'b.png']) w.attachment(w.message(channel, bea, name, { reply_to_id: first }), name);
      const id = w.id();
      w.attachment(w.message(channel, bea, 'with a file'), 'a.png', { id, url: w.picture(id) });
    }
    w.add('guild_emojis', { id: w.id(), guild_id: full, name: 'smile', url: w.picture(), uploaded_by: nick.id });
    w.add('stickers', { id: w.id(), guild_id: full, name: 'wave', url: w.picture(), uploaded_by: nick.id });
    w.add('webhooks', { id: w.id(), guild_id: full, channel_id: general, name: 'hook', token: `w${w.id()}`, avatar_url: w.picture(), created_by: nick.id, created_at: w.at(-HOUR) });
    w.add('reports', { id: w.id(), guild_id: full, guild_name: 'Full', reporter_id: bea.id, target_type: 'user', target_user_id: nick.id, reason: 'spam' });
    w.role(full, 'all', 0n, 1);
    deleted(w, olga, 'Empty', 3 * HOUR);
    w.channel(deleted(w, nick, 'Held', 4 * HOUR), 'guild_text', 'general');
    // One that is being emptied right now, and one from when it was only a mark.
    w.channel(deleted(w, olga, 'Just now', 50 * MINUTE), 'guild_text', 'general');
    w.channel(deleted(w, olga, 'Only marked'), 'guild_text', 'general');
  },
  async tell({ job, get, change, meanwhile, world, town: { nick, olga } }) {
    const id = (name: string) => world.tables.get('guilds')!.find((one) => one.name === name)!.id;
    await change(`INSERT INTO messages (id, channel_id, author_id, content) SELECT ${world.id()} + n, c.id, ${nick.id}, 'one of many' FROM channels c, generate_series(1, 1100) n WHERE c.guild_id = ${id('Full')} AND c.name = 'general'`);
    await meanwhile('DELETE ON guilds', `IF OLD.id = ${id('Held')} THEN RAISE EXCEPTION 'something holds on to it'; END IF; RETURN OLD`, () => job('deleted-servers'));
    await job('deleted-servers');
    await job('deleted-servers');
    for (const who of [nick, olga]) await get(who, '/guilds');
  },
};

export default [over, unused, families, servers];
