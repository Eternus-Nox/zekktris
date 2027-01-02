/** What those who run the server see of the people on it, and do to them. */
import { change, device, from, leftBehind, passwords, PASSWORD, type Device } from '../browser';
import type { Json } from '../json';
import type { Story } from '../twin';
import type { Person, Town, World } from '../world';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const PEOPLE = '/admin/users';
/** The address of what there is about somebody. */
const about = ({ id }: { id: string }, more = ''): string => `${PEOPLE}/${id}${more}`;

/** What nobody means to send. */
const NOTHING: Array<Json | undefined> = [undefined, null, [], {}];
/** Each route about somebody, with what is sent to it. */
const ABOUT: Array<[method: string, path: string, body?: Json]> = [
  ['GET', ''], ['GET', '/contacts'], ['GET', '/dm-peers'], ['GET', '/notes'], ['POST', '/notes', { body: 'x' }], ['DELETE', '/notes/123456789012345678'],
  ['POST', '/ban', { duration: '1m' }], ['POST', '/unban'], ['POST', '/mute', { duration: '1h' }], ['POST', '/unmute'], ['POST', '/logout'], ['POST', '/reset-dob-lock'],
  ['POST', '/role', { role: 'moderator' }], ['PATCH', '/username', { username: 'another' }], ['PATCH', '/email', { email: 'another@example.test' }],
  ['PATCH', '/date-of-birth', { dateOfBirth: '1990-01-01' }], ['POST', '/password-reset'], ['POST', '/subscription', { tier: 'scout', duration: '1m' }],
  ['DELETE', '/subscription'], ['DELETE', ''],
];

const everyone = ({ everyone, bots, family }: Town): Person[] => [...everyone, ...bots, ...Object.values(family)];

/** Staff in every state. */
function staff(world: World) {
  return {
    both: world.person('both', { is_admin: true, is_moderator: true }),
    banned: world.person('banned_admin', { is_admin: true, banned_at: world.at(-HOUR) }),
    bannedMod: world.person('banned_mod', { is_moderator: true, banned_at: world.at(-HOUR), banned_until: world.at(HOUR) }),
    back: world.person('back', { is_admin: true, banned_at: world.at(-DAY), banned_until: world.at(-1000) }),
    gone: world.person('gone_admin', { is_admin: true, deleted_at: world.at(-HOUR) }),
    /** Is a moderator, but not for long. */
    was: world.person('was', { is_moderator: true }),
    /** Becomes one, and then an admin. */
    becomes: world.person('becomes'),
  };
}
const staffOf = new WeakMap<World, ReturnType<typeof staff>>();

/** Who else is there. */
const theirs = new WeakMap<World, Record<string, Person>>();

const gate: Story = {
  name: 'staff: who gets in, and how far',
  more: (world) => void staffOf.set(world, staff(world)),
  async tell(twin) {
    const { get, post, world, town } = twin;
    const { nick, lena, stan, moda, pete, dan } = town;
    const { both, banned, bannedMod, back, gone, was, becomes } = staffOf.get(world)!;
    const nobody = { ...nick, name: 'nobody there', token: `Bearer ${world.token('12345', '12345')}` };
    for (const who of [null, nobody, nick, lena, town.ban, dan, banned, bannedMod, gone]) {
      await get(who, PEOPLE);
      for (const [method, path, body] of ABOUT) await twin.call(who, method, about(pete, path), body);
    }
    // What a moderator may do to somebody ends at the staff. The rest is not
    // theirs, whatever is in the address or sent along.
    for (const whom of [stan, both, moda, was]) for (const [method, path, body] of ABOUT) await twin.call(moda, method, about(whom, path), body);
    for (const [method, path] of ABOUT) await twin.call(moda, method, about(pete, path), { x: 1 });
    for (const who of [moda, stan]) {
      await get(who, '/admin');
      for (const id of ['abc', '@me', '1e3', '0', '-1', '%D9%A1%D9%A2', '99999999999999999999']) for (const [method, path] of ABOUT) await twin.call(who, method, `${PEOPLE}/${id}${path}`, {});
      await twin.call(who, 'DELETE', about(pete, '/notes/abc'));
      await twin.call(who, 'GET', about(pete, '/nothing'));
      await twin.call(who, 'PUT', about(pete));
    }
    // From one moment to the next.
    const everything = async (who: Person) => {
      for (const path of [PEOPLE, about(nick), about(nick, '/notes')]) await get(who, path);
      await post(who, about(nick, '/unmute'));
    };
    for (const who of [was, becomes, back, both]) await everything(who);
    await twin.change(`UPDATE users SET is_moderator = false WHERE id = ${was.id}; UPDATE users SET is_moderator = true WHERE id = ${becomes.id}`);
    for (const who of [was, becomes]) await everything(who);
    await post(stan, about(becomes, '/role'), { role: 'administrator' });
    await everything(becomes);
    await post(becomes, about(stan, '/role'), { role: 'none' });
    await everything(stan);
    await post(becomes, about(back, '/ban'), {});
    await everything(back);
  },
};

/** As many of somebody's chats are looked at. */
const MOST_CHATS = 200;

const looking: Story = {
  name: 'staff: looking somebody up',
  more(world, town) {
    const { nick, nora, otto, bea, mona, timo, olga, kid, pete, lena, hush, ban } = town;
    change(world, ban, { banned_until: world.at(30 * DAY) });
    change(world, hush, { username_changed_at: world.at(-DAY), totp_enabled: true });
    change(world, pete, { email_verified: false });
    // Was there with several devices, and has signed out on some.
    for (const [who, used, ended] of [[nick, -DAY, null], [nick, HOUR / 2, -HOUR], [nora, -3 * DAY, -DAY], [lena, -2 * DAY, -DAY]] as const) {
      world.add('sessions', { id: world.id(), user_id: who.id, refresh_token_hash: `s${world.id()}`, expires_at: world.at(-DAY), last_used_at: world.at(used), revoked_at: ended && world.at(ended) });
    }
    const names: Array<[string, Record<string, unknown>]> = [
      ['percent', { display_name: '100% "sure"' }], ['under_score', { display_name: 'a\\b' }], ['flower', { display_name: '🌷 Ünï' }],
      ['never', { display_name: 'ŠČŘ', deleted_at: world.at(-HOUR), email: `never.${world.number}@example.test` }],
    ];
    for (const [name, more] of names) world.person(name, more);
    // Has never been here.
    const unseen = world.person('unseen');
    world.tables.set('sessions', world.tables.get('sessions')!.filter(({ user_id }) => user_id !== unseen.id));
    // Of one moment: which comes first is to be the same all the same.
    const busy = world.person('busy');
    theirs.set(world, { busy, unseen });
    const since = world.at(-2 * HOUR);
    for (const who of [bea, nora, olga, timo]) world.add('relationships', { user_id: busy.id, target_id: who.id, type: 'friend', created_at: since });
    for (const who of [mona, otto]) world.add('relationships', { user_id: busy.id, target_id: who.id, type: 'blocked', created_at: since });
    for (let n = 0; n < MOST_CHATS + 5; n++) {
      const other = [nick, nora, otto, bea, mona][n % 5]!;
      const dm = world.dm([busy, other]);
      if (n % 7 === 0) world.message(dm, busy, `hello ${n}`);
      if (n % 14 === 0) world.message(dm, other, 'gone', { deleted_at: world.at(-HOUR) });
      if (n % 28 === 0) for (const who of [busy, other]) world.message(dm, who, 'and again');
    }
    world.turn('dm_recipients');
    world.turn('relationships');
    world.guild('Closed', kid, { deleted_at: world.at(-HOUR) });
    world.add('subscriptions', { user_id: kid.id, tier: 'scout', source: 'gift', expires_at: world.at(-1) });
    world.add('subscriptions', { user_id: nora.id, tier: 'legend', source: 'stripe', expires_at: world.at(DAY) });
  },
  async tell({ get, databaseRefuses, world, town }) {
    const { stan, moda, nick, kid, olga, bea, lena, dan } = town;
    const staff = [stan, moda];
    const mine = `_${world.number}`;
    for (const who of staff) {
      await get(who, PEOPLE);
      for (const limit of [1, 3, 50]) await get(who, `${PEOPLE}?limit=${limit}&before=${kid.id}`);
      for (const only of ['bannedOnly=true', 'bannedOnly=false', `bannedOnly=true&q=${mine}`, 'q=', 'q=%20%20', `q=${mine}&limit=50`, `q=${mine}&limit=50&before=${olga.id}`]) await get(who, `${PEOPLE}?${only}`);
      for (const text of ['NICK', ' nick ', 'Ün', 'ün', '🌷', '%', '_', '\\', '100% "', 'example.test', `nora.${world.number}@example.test`, `NORA.${world.number}@`, 'never', 'x'.repeat(100), 'x'.repeat(101), '🌷'.repeat(50), '🌷'.repeat(51), 'a\u0000b']) {
        await get(who, `${PEOPLE}?limit=50&before=${town.dms.silentToo}&q=${encodeURIComponent(text)}`);
      }
    }
    await get(stan, `${PEOPLE}?limit=2&before=${kid.id}&bannedOnly=true&q=${mine}`, { shaken: true });
    await get(moda, `${PEOPLE}?q=nick&q=nora`);

    const { busy, unseen } = theirs.get(world)!;
    for (const one of [...everyone(town), busy!, unseen!, { id: '123456789012345678' }]) for (const what of ['', '/contacts', '/dm-peers']) await get(stan, about(one, what));
    await get(stan, about(nick), { shaken: true });
    await get(stan, about(nick, '/contacts'), { shaken: true });
    await get(stan, about(nick, '/dm-peers'), { shaken: true });
    // Nobody waits for the log.
    await databaseRefuses('INSERT ON security_events');
    for (const what of ['/contacts', '/dm-peers']) for (const one of [bea, lena, dan]) await get(stan, about(one, what));
    await databaseRefuses(null);
  },
};

const notes: Story = {
  name: 'staff: notes about somebody',
  more(world, town) {
    const { nick, nora, stan, moda, dan, mona, otto } = town;
    const note = (of: Person, by: Person | null, body: string, more: Record<string, unknown> = {}) =>
      world.add('staff_notes', { id: world.id(), user_id: of.id, author_id: by?.id ?? null, body, created_at: world.at(world.tick()), ...more });
    for (let n = 0; n < 203; n++) note(nora, [stan, moda, null][n % 3]!, `note ${n}`, { created_at: world.at(-HOUR + Math.floor(n / 2) * 1000) });
    for (const by of [stan, moda, dan, null]) note(nick, by, 'Said "no" to\nall of it: é 🌷');
    note(stan, moda, 'about the staff');
    note(dan, stan, 'about somebody who is gone');
    note(mona, stan, 'one of many', { created_at: world.at(-HOUR) });
    note(otto, moda, 'one of many', { created_at: world.at(-HOUR) });
    world.turn('staff_notes');
  },
  async tell({ get, post, delete: remove, databaseRefuses, world, town }) {
    const { stan, moda, nick, nora, dan, pete, otto, ban } = town;
    const nobody = { id: '123456789012345678' };
    for (const who of [stan, moda]) for (const one of [nick, nora, dan, stan, pete, nobody]) await get(who, about(one, '/notes'));
    await get(moda, about(nick, '/notes'), { shaken: true });
    for (const who of [stan, moda]) {
      for (const one of [nick, dan, stan, moda, ban, nobody]) await post(who, about(one, '/notes'), { body: '  Said it again: é 🌷\n ' });
      for (const body of ['x'.repeat(2000), 'x'.repeat(2001), ` ${'x'.repeat(2000)} `, '🌷'.repeat(1000), '🌷'.repeat(1001), ' \n ', '\u200b']) await post(who, about(pete, '/notes'), { body });
      await get(who, about(pete, '/notes'));
    }
    await post(moda, about(pete, '/notes'), { body: 'shaken' }, { shaken: true });
    const all = world.tables.get('staff_notes')! as Array<{ id: string; user_id: string; author_id: string | null }>;
    const of = (one: Person, by: Person | null) => all.find(({ user_id, author_id }) => user_id === one.id && author_id === (by?.id ?? null))!.id;
    // Of somebody else, or of none.
    for (const who of [moda, stan]) for (const id of [of(nick, stan), of(nick, null), nobody.id]) await remove(who, about(otto, `/notes/${id}`));
    for (const id of [of(nick, stan), of(nick, dan), of(nick, null), of(nick, moda)]) await remove(moda, about(nick, `/notes/${id}`));
    await remove(moda, about(stan, `/notes/${of(stan, moda)}`));
    await remove(moda, about(nick, `/notes/${of(nick, moda)}`));
    await get(moda, about(nick, '/notes'));
    for (const id of [of(nick, dan), of(nick, null), of(nick, dan)]) await remove(stan, about(nick, `/notes/${id}`));
    await remove(stan, about(dan, `/notes/${of(dan, stan)}`), undefined, { shaken: true });
    // Nobody waits for the log.
    await databaseRefuses('INSERT ON security_events');
    await post(moda, about(nick, '/notes'), { body: 'once more' });
    await remove(stan, about(nick, `/notes/${of(nick, stan)}`));
    await databaseRefuses('INSERT ON staff_notes', '53100');
    await post(moda, about(nick, '/notes'), { body: 'not this one' });
    await databaseRefuses(null);
    await get(stan, about(nick, '/notes'));
  },
};

const devices = new WeakMap<World, Record<string, Device>>();
/** Each at a device of theirs, with whatever goes with being signed in there. */
function atHome(world: World, people: Person[]): void {
  const theirs = people.map((who) => [who.name, device(world, who)] as const);
  for (const [, one] of theirs) leftBehind(world, one);
  devices.set(world, Object.fromEntries(theirs));
}

/** In a call, on a stage, and with bots that are there as well. */
function talking(world: World, town: Town, who: Person, bots = 1): void {
  const { voice, clubVoice, stage } = town.channels;
  if (!world.tables.get('voice_states')!.some(({ user_id }) => user_id === who.id)) world.talks(who, voice);
  world.sits(who, stage, { is_speaker: true });
  for (let n = 0; n < bots; n++) {
    const bot = world.person(`${who.name}_bot_${n}`, { is_bot: true, bot_owner_id: who.id });
    world.member(town.garden, bot);
    world.talks(bot, clubVoice);
    world.sits(bot, stage);
  }
}

const bans: Story = {
  name: 'staff: a ban',
  more(world, town) {
    passwords(world);
    const { nick, nora, bea, timo, stan, kid } = town;
    atHome(world, [nick, nora, bea, timo, stan, kid]);
    talking(world, town, nick, 2);
    talking(world, town, bea, 0);
    staffOf.set(world, staff(world));
  },
  async tell(twin) {
    const { get, post, databaseRefuses, redisRefuses, world, town } = twin;
    const { stan, moda, nick, nora, bea, timo, kid, mute, ban, dan, lena, bob } = town;
    const { both, was } = staffOf.get(world)!;
    const at = devices.get(world)!;
    const nobody = { id: '123456789012345678' };
    const signIn = (who: Person) => post(null, '/auth/login', { email: who.email, password: PASSWORD });
    const stopped = async (who: Person) => {
      const here = at[who.name]!;
      await get(here, '/users/@me');
      await post(null, '/auth/refresh', undefined, from(here));
      await signIn(who);
      await get(stan, about(who));
    };
    for (const who of [stan, moda]) {
      for (const body of [...NOTHING, { duration: '2m' }, { duration: null }, { duration: '1h' }, { duration: 'PERM' }]) await post(who, about(nobody, '/ban'), body);
      for (const whom of [who, stan, both, moda, dan]) await post(who, about(whom, '/ban'), { duration: '1m' });
      for (const whom of [dan, nobody, who]) await post(who, about(whom, '/unban'));
    }
    await post(moda, about(nick, '/ban'), {});
    await stopped(nick);
    await post(stan, about(nora, '/ban'), { duration: '1m' });
    await stopped(nora);
    // It counts from now, also for those who are banned already.
    for (const duration of ['3m', '6m', 'perm', '1m']) await post(stan, about(ban, '/ban'), { duration, reason: 'x' });
    await post(stan, about(bob, '/ban'), { duration: '6m' });
    await post(moda, about(ban, '/unban'));
    await post(stan, about(nora, '/unban'), undefined, { shaken: true });
    await stopped(nora);
    await post(stan, about(was, '/ban'), { duration: 'perm' }, { shaken: true });
    for (const whom of [was, lena]) await post(moda, about(whom, '/unban'));
    // Nobody waits for the log, nor for Redis.
    await databaseRefuses('INSERT ON security_events');
    redisRefuses(/quicklogin|revoked/);
    await post(moda, about(bea, '/ban'), {});
    await post(moda, about(bea, '/unban'));
    redisRefuses(null);
    await databaseRefuses(null);
    await stopped(bea);
    // It is all or nothing.
    await databaseRefuses('UPDATE ON users', '53100');
    for (const what of ['/ban', '/unban']) await post(stan, about(timo, what), {});
    await databaseRefuses(null);
    await stopped(timo);
    for (const who of [mute, kid]) await post(stan, about(who, '/ban'), {});
    await stopped(kid);
  },
};

const mutes: Story = {
  name: 'staff: a mute',
  more(world, town) {
    const { nick, nora, bea, otto } = town;
    for (const [who, bots] of [[nick, 1], [nora, 0], [bea, 1], [otto, 0]] as const) talking(world, town, who, bots);
    staffOf.set(world, staff(world));
  },
  async tell(twin) {
    const { get, post, databaseRefuses, world, town } = twin;
    const { stan, moda, nick, nora, bea, otto, mute, hush, dan, ban, bob, dms, channels } = town;
    const { both } = staffOf.get(world)!;
    const nobody = { id: '123456789012345678' };
    for (const who of [stan, moda]) {
      for (const body of [...NOTHING, { duration: '2h' }, { duration: null }, { duration: '1m' }]) await post(who, about(nick, '/mute'), body);
      for (const whom of [who, stan, both, moda, dan, nobody]) await post(who, about(whom, '/mute'), { duration: '1h' });
      for (const whom of [dan, nobody, who]) await post(who, about(whom, '/unmute'));
    }
    const heard = async (who: Person) => {
      await get(stan, about(who));
      await post(who, `/channels/${dms.open}/messages`, { content: 'can you hear me?' });
      await post(who, `/channels/${channels.voice}/voice/join`, {});
    };
    await post(moda, about(nick, '/mute'), { duration: '1h' });
    await heard(nick);
    await post(moda, about(nick, '/unmute'));
    await heard(nick);
    await post(stan, about(nora, '/mute'), { duration: '1d', reason: 'x' }, { shaken: true });
    await post(moda, about(nora, '/mute'), { duration: '1w' });
    await post(stan, about(bea, '/mute'), { duration: 'perm' });
    for (const who of [mute, hush, ban, bob]) for (const duration of ['1w', 'perm']) await post(moda, about(who, '/mute'), { duration });
    for (const who of [mute, hush, both, bob]) await post(stan, about(who, '/unmute'), undefined, { shaken: true });
    await databaseRefuses('INSERT ON security_events');
    await post(moda, about(otto, '/mute'), { duration: '1d' });
    await post(moda, about(otto, '/unmute'));
    await databaseRefuses('UPDATE ON users', '53100');
    await post(stan, about(otto, '/mute'), { duration: '1d' });
    await post(stan, about(nora, '/unmute'));
    await databaseRefuses(null);
  },
};

const rest: Story = {
  name: 'staff: signed out, unlocked, and in another role',
  more(world, town) {
    const { nick, nora, bea, timo, stan, moda, kid, dan } = town;
    atHome(world, [nick, nora, bea, timo, stan, moda, kid, dan]);
    for (const who of [bea, kid, dan]) change(world, who, { dob_locked: true });
    talking(world, town, nick);
    staffOf.set(world, staff(world));
  },
  async tell(twin) {
    const { get, post, databaseRefuses, redisRefuses, world, town } = twin;
    const { stan, moda, nick, nora, bea, timo, kid, dan, lena, bob, ban } = town;
    const { both, was, becomes, back } = staffOf.get(world)!;
    const at = devices.get(world)!;
    const nobody = { id: '123456789012345678' };
    // Whoever is signed out can come back, and goes on talking.
    for (const [who, whom] of [[moda, nick], [stan, nora], [stan, both], [moda, dan], [stan, lena], [moda, nobody], [stan, bob]] as const) {
      await post(who, about(whom, '/logout'), undefined, { shaken: who === stan });
      await post(who, about(whom, '/logout'));
    }
    for (const who of [nick, nora]) {
      await get(at[who.name]!, '/users/@me');
      await post(null, '/auth/refresh', undefined, from(at[who.name]!));
    }
    await databaseRefuses('INSERT ON security_events');
    redisRefuses(/quicklogin|revoked/);
    await post(moda, about(bea, '/logout'));
    redisRefuses(null);
    await databaseRefuses('UPDATE ON sessions', '53100');
    await post(moda, about(timo, '/logout'));
    await databaseRefuses(null);

    for (const who of [stan, moda]) for (const whom of [bea, bea, kid, dan, nobody, who]) await post(who, about(whom, '/reset-dob-lock'));
    await post(stan, about(back, '/reset-dob-lock'), undefined, { shaken: true });

    for (const body of [...NOTHING, { role: 'admin' }, { role: null }, { role: 'moderator', x: 1 }]) await post(stan, about(becomes, '/role'), body);
    for (const role of ['none', 'moderator', 'administrator']) {
      for (const whom of [stan, was, moda, bob, ban, kid, dan, nobody]) await post(stan, about(whom, '/role'), { role });
      for (const whom of [was, moda]) await get(stan, about(whom));
    }
    await post(stan, about(moda, '/role'), { role: 'none' }, { shaken: true });
    await get(moda, PEOPLE);
    await databaseRefuses('INSERT ON security_events');
    await post(stan, about(moda, '/role'), { role: 'moderator' });
    await databaseRefuses('UPDATE ON users', '53100');
    for (const [what, body] of [['/role', { role: 'none' }], ['/reset-dob-lock', undefined]] as const) await post(stan, about(moda, what), body);
    await databaseRefuses(null);
    // At the last also oneself, everywhere.
    await post(moda, about(moda, '/logout'));
    await post(at.stan!, about(stan, '/logout'));
    for (const who of [at.moda!, at.stan!, stan]) await get(who, PEOPLE);
  },
};

/** What is saved at the end of each change. */
const SAVED: Record<string, string[]> = {
  users: ['/ban', '/unban', '/mute', '/unmute', '/role', '/reset-dob-lock', '/username', '/email', '/date-of-birth', ''],
  sessions: ['/logout', '/password-reset'],
  subscriptions: ['/subscription'],
  staff_notes: ['/notes'],
};

const unsaved: Story = {
  name: 'staff: what is not saved, nobody hears of',
  settings: { SMTP_FROM: 'zekktris@example.test' },
  more(world, town) {
    passwords(world);
    atHome(world, [town.nick]);
    talking(world, town, town.nick);
    world.add('subscriptions', { user_id: town.nick.id, tier: 'scout', source: 'gift' });
  },
  async tell(twin) {
    const { get, databaseRefuses, world, town } = twin;
    const { stan, nick } = town;
    for (const [table, paths] of Object.entries(SAVED)) {
      await databaseRefuses(`INSERT OR UPDATE OR DELETE ON ${table}`, '53100', true);
      for (const [method, path, body] of ABOUT) if (method !== 'GET' && paths.includes(path)) await twin.call(stan, method, about(nick, path), body);
    }
    await databaseRefuses(null);
    await get(devices.get(world)!.nick!, '/users/@me');
    await get(stan, about(nick));
  },
};

export default [gate, looking, notes, bans, mutes, rest, unsaved];
