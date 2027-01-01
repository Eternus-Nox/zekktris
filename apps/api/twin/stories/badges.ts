import type { Story } from '../twin';
import type { Person, Town, World } from '../world';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Gives someone all that badges are given for, `less` below what it takes: 0 is
 * just enough for each, 1 is one too few. Everything that looks like it and
 * doesn't count is there as well.
 */
function career(world: World, town: Town, who: Person, less: number): void {
  const w = world;
  const { nick, nora, bob, thread } = town;
  const many = (n: number) => Array.from({ length: n - less }, (_, i) => i);
  const crowd = Array.from({ length: 52 }, (_, i) => w.person(`${who.name}${i}`));
  const own = w.guild(`of ${who.name}`, who);
  const channel = w.channel(own, 'guild_text', 'talk');
  for (const one of crowd.slice(0, 24 - less)) w.member(own, one);
  w.guild(`${who.name} alone`, who);
  const gone = w.guild(`${who.name} gone`, who, { deleted_at: w.at(-DAY) });
  for (const one of crowd.slice(0, 30)) w.member(gone, one);

  // Words: 500 in the small hours, 100 different days, each answered at once.
  const other = w.message(channel, nick, 'hello', { created_at: w.at(-200 * DAY) });
  const midnight = Date.parse(`${w.day(0)}T00:00:00Z`) - w.now;
  const said = (ms: number, more = {}) => w.message(channel, who, 'word', { created_at: w.at(ms), ...more });
  for (const n of many(500)) said(midnight - (1 + (n % (100 - less))) * DAY + 2 * HOUR + n);
  for (const n of many(397)) said(midnight - (1 + (n % (100 - less))) * DAY + 5 * HOUR + n);
  for (const n of many(100)) said(-200 * DAY + 10_000 - n, { type: 'reply', reply_to_id: other });
  // Too late, and an answer to themselves.
  said(-200 * DAY + 10_500, { type: 'reply', reply_to_id: other });
  said(-200 * DAY + 5000, { type: 'reply', reply_to_id: said(-200 * DAY) });
  const late = midnight - 300 * DAY;
  // Neither of these counts, for one thing or for all.
  said(-200 * DAY + 10_001, { type: 'reply', reply_to_id: other, deleted_at: w.at(-DAY) });
  said(late + 2 * HOUR, { deleted_at: w.at(-DAY), type: 'system_pin' });
  for (const [n, more] of [
    { type: 'system_disappearing', metadata: { kind: 'disappearing_timer', initiatorId: who.id, timerSeconds: less ? 0 : 60 } },
    { type: 'system_disappearing', metadata: { kind: 'disappearing_timer', initiatorId: nick.id, timerSeconds: 60 } },
    { type: 'system_pet', metadata: { kind: 'pet' } },
  ].entries()) said(late - n * DAY, more);
  const mine = said(late - 9 * DAY, { metadata: { kind: 'streak_warning' }, deleted_at: w.at(-DAY) });
  said(late - 9 * DAY + 5, { type: 'reply', reply_to_id: mine, deleted_at: w.at(-DAY), metadata: { kind: 'streak_warning' } });

  // A crowd round one of them, and larger ones that aren't for what was said.
  const cheered = (n: number, message: string) => w.react(message, '👏', ...crowd.slice(0, n));
  const best = said(-100 * DAY);
  cheered(5 - less, best);
  w.react(best, '🎉', ...crowd.slice(0, 2), who, bob);
  for (const more of [{ type: 'system_pin' }, { metadata: { kind: 'poke' } }, { metadata: { kind: 'streak_warning' } }, { deleted_at: w.at(-DAY) }]) cheered(20, said(-100 * DAY, more));
  const roles = said(-100 * DAY);
  cheered(20, roles);
  w.add('reaction_roles', { message_id: roles, emoji: '👏', guild_id: own, channel_id: channel, role_id: own, created_at: w.at(-DAY) });
  const poll = (message: string, voters: Person[]) => {
    const id = w.add('polls', { id: w.id(), message_id: message, question: 'Which?', multiple_choice: true, created_at: w.at(-DAY) }).id;
    for (const position of [0, 1]) {
      const option = w.add('poll_options', { id: w.id(), poll_id: id, text: String(position), position, created_at: w.at(-DAY) }).id;
      for (const { id: user_id } of voters) w.add('poll_votes', { poll_id: id, option_id: option, user_id, created_at: w.at(-DAY) });
    }
  };
  poll(said(-100 * DAY), [...crowd.slice(0, 5 - less), who, bob]);
  poll(said(-100 * DAY, { deleted_at: w.at(-DAY) }), crowd.slice(0, 9));

  // Who they know.
  for (const one of crowd.slice(0, 50 - less)) w.add('relationships', { user_id: who.id, target_id: one.id, type: 'friend', created_at: w.at(-DAY) });
  w.add('relationships', { user_id: who.id, target_id: crowd[51]!.id, type: 'outgoing_request', created_at: w.at(-DAY) });
  const talks = crowd.slice(0, 8).map((one) => [w.dm([who, one]), one] as const);
  for (const [n, [dm, one]] of talks.entries()) {
    const kept = n === 0 ? 365 - less : n < 5 - less ? 7 : 6;
    w.streak(dm, [who, one], 1, w.day(3), { best_streak: kept });
  }
  // The same person twice, and a bot.
  w.streak(w.dm([who, crowd[0]!]), [who, crowd[0]!], 1, w.day(3), { best_streak: 8 });
  w.streak(w.dm([who, bob]), [who, bob], 1, w.day(3), { best_streak: 40 });
  w.pet(talks[1]![0], [who, crowd[1]!], 'active', { level: 25 - less, tasks_done: less ? 30 : 31, task_day: w.day(9) });
  w.pet(talks[2]![0], [who, crowd[2]!], 'invited', { level: 40, tasks_done: 31 });
  w.pet(w.dm([who, bob]), [who, bob], 'asleep', { level: 90, tasks_done: 31 });
  for (const one of crowd.slice(0, 5 - less)) {
    w.add('poke_tallies', { initiator_id: who.id, recipient_id: one.id, poke_count: 3 });
    w.add('poke_tallies', { initiator_id: one.id, recipient_id: who.id, poke_count: 1 });
  }
  // A hundred hours in fifty calls, and one nobody picked up.
  const call = (durationMs: number, missed: boolean, more = {}) => w.message(talks[0]![0], nick, '', { type: 'system_call', metadata: { kind: 'call', durationMs, missed }, ...more });
  for (const n of many(50)) call(n ? 2 * HOUR : 2 * HOUR + (less ? 2 * HOUR - 1 : 0), false);
  call(0, true);
  w.message(talks[0]![0], nick, '', { type: 'system_call', metadata: { call: { startedAt: w.at(-HOUR), endedAt: w.at(0) } } });
  if (!less) w.dm([who, nora], 'dm', { e2ee_enabled: true, e2ee_salt: 'c2FsdA==' });

  // Newcomers they were the first to greet.
  const hall = w.channel(own, 'guild_text', 'hall');
  const comes = (one: Person | null, more = {}) => w.message(hall, one, '', { type: 'system_join', ...more });
  const joins = [...crowd.slice(0, 48 - less), null, crowd[0]!, who];
  for (const [n, one] of joins.entries()) {
    comes(one);
    w.message(hall, nick, '', { type: 'system_pin' });
    w.message(hall, nora, 'gone', { deleted_at: w.at(-HOUR) });
    // One by one, and later several at a time.
    if (n < 10 || n % 7 === 0 || one === who) w.message(hall, who, 'welcome', n % 2 ? { type: 'reply' } : {});
  }
  // Not greeted by them, or not to be seen any more.
  comes(crowd[51]!, { deleted_at: w.at(-HOUR) });
  w.message(hall, who, 'hi');
  for (const one of [crowd[0]!, crowd[50]!, crowd[51]!]) comes(one);
  w.message(hall, nora, 'I was first');
  w.message(hall, who, 'hi');
  comes(crowd[0]!);
  comes(crowd[51]!, { deleted_at: w.at(-HOUR) });
  comes(crowd[1]!);
  w.message(hall, who, 'hello you two');
  // Whoever arrives next has greeted nobody.
  comes(crowd[50]!);
  comes(who);
  w.message(hall, nora, 'hello both');
  // Where they have only ever answered.
  const porch = w.channel(own, 'guild_text', 'porch');
  w.message(porch, crowd[49]!, '', { type: 'system_join' });
  w.message(porch, who, 'welcome', { type: 'reply' });

  // And what they have.
  w.add('user_voice_stats', { user_id: who.id, joins: 1 - less, total_seconds: 36_000 - less });
  if (!less) for (const n of [1, 2]) w.add('webauthn_credentials', { id: w.id(), user_id: who.id, credential_id: `${who.id}-${n}`, public_key: 'k' });
  if (!less) w.add('parent_child_links', { parent_id: who.id, child_id: crowd[3]!.id, status: 'active', accepted_at: w.at(-HOUR) });
  w.add('parent_child_links', { parent_id: who.id, child_id: crowd[4]!.id, status: 'pending', created_at: w.at(-HOUR) });
  for (const [action, changes] of [['member.join', { via: less ? 'invite' : 'discovery' }], ['member.kick', { via: 'discovery' }], ['member.join', null]] as const) {
    w.add('audit_log_entries', { id: w.id(), guild_id: own, actor_id: who.id, action, target_type: 'member', target_id: who.id, changes, created_at: w.at(-HOUR) });
  }
  w.message(thread, who, 'and in the thread');
}

const YEAR = 365.25 * DAY;
const LOOKS = { avatar_url: '/cdn/avatars/x.webp', banner_url: '/cdn/banners/x.webp', bio: 'I am here', tag_label: 'ace', avatar_decoration: 'ring', totp_enabled: true };
export const stars = new WeakMap<World, Record<'does' | 'nearly' | 'silent' | 'fresh' | 'older' | 'before', Person>>();

export function heaven(world: World, town: Town): void {
  const seeded = { achievements_seeded: true, achievements_catalog: 1, achievements_public: true };
  const made = {
    does: world.person('does', { created_at: world.at(-3 * YEAR - DAY), ...LOOKS, ...seeded }),
    nearly: world.person('nearly', { created_at: world.at(-YEAR + HOUR), ...LOOKS, bio: '', avatar_decoration: '', ...seeded }),
    silent: world.person('silent', { created_at: world.at(-YEAR - HOUR), ...LOOKS, tag_label: null, ...seeded, notify_achievements: false }),
    fresh: world.person('fresh', { ...LOOKS, achievements_public: true, totp_enabled: false }),
    older: world.person('older', { ...LOOKS, ...seeded, achievements_catalog: 0 }),
    before: world.person('before', { created_at: '2026-08-31T23:59:59.999Z', ...seeded, achievements_public: false }),
  };
  stars.set(world, made);
  career(world, town, made.does, 0);
  career(world, town, made.nearly, 1);
  // Who has only poked, and who has only been poked.
  world.add('poke_tallies', { initiator_id: made.fresh.id, recipient_id: made.older.id, poke_count: 1 });
  for (const who of Object.values(made)) {
    world.dm([who, town.nick]);
    world.phone(who, 'ios', `9${who.id}`);
    world.phone(who, 'android', `9${who.id}:`);
    world.browser(who, '201');
  }
  // A vote for this one, and there is something new that nobody is told.
  const question = world.dm([made.before, town.nick]);
  const poll = world.add('polls', { id: world.id(), message_id: world.message(question, made.before, ''), question: 'Me?', created_at: world.at(-HOUR) }).id;
  world.add('poll_options', { id: world.id(), poll_id: poll, text: 'yes', position: 0, created_at: world.at(-HOUR) });
  // What was reached once, and what of it is gone.
  const had = (who: Person, ...ids: string[]) => ids.forEach((achievement_id) => world.add('user_achievements', { user_id: who.id, achievement_id, earned_at: world.at(-DAY) }));
  had(made.does, 'veteran_1', 'veteran_2', 'chatterbox_100', 'social_5', 'regular_30', 'founder', 'poke_sent_1', 'inseparable_7', 'something_else');
  had(made.silent, 'poke_sent_1', 'poke_sent_3', 'poke_sent_5', 'poke_received_5', 'regular_30', 'regular_100', 'regular_365', 'crowd_pleaser_3', 'pollster_3', 'pollster_5');
  had(made.older, 'kindred_2', 'kindred_3', 'pet_keeper_1', 'pet_keeper_5', 'pet_keeper_10', 'pet_perfect_day', 'vanishing_act', 'crowd_pleaser_3', 'crowd_pleaser_5');
}

const shelves: Story = {
  name: 'badges: everyone looks at everyone',
  more: heaven,
  async tell({ get, again, world, town }) {
    const { nick, nora, kid, dan, ban, bob, lena, everyone } = town;
    const star = stars.get(world)!;
    const all = [...everyone, ...Object.values(star)];
    for (const who of [...all, null]) await get(who, '/users/@me/achievements');
    for (const who of [nick, nora, star.does, star.before, kid, dan, ban, bob, lena, null]) {
      for (const whom of all) await get(who, `/users/${whom.id}/achievements`);
      again('achievements');
    }
    for (const id of ['x', '0', '12345', '@you', '-1', '%40me', '99999999999999999999', town.garden]) await get(nick, `/users/${id}/achievements`);
    // More than there is time for in a minute.
    for (let n = 0; n < 62; n++) await get(nora, n % 2 ? '/users/@me/achievements' : `/users/${nick.id}/achievements`);
    await get(nora, '/users/x/achievements');
  },
};

const news: Story = {
  name: 'badges: what is new',
  more: heaven,
  async tell({ get, patch, post, world, town }) {
    const star = stars.get(world)!;
    const recipients = world.tables.get('dm_recipients')!;
    const option = world.tables.get('poll_options')!.at(-1)!;
    const question = recipients.findLast(({ user_id }) => user_id === star.before.id)!.channel_id;
    await post(town.nick, `/channels/${question}/polls/${option.poll_id}/options/${option.id}/vote`);
    for (const who of Object.values(star)) {
      const dm = recipients.findLast(({ user_id }) => user_id === who.id)!.channel_id as string;
      // Once with everything there is, and then with nothing.
      for (const ttlSecondsAfterRead of [60, 120]) await patch(who, `/users/@me/channels/${dm}/settings`, { ttlSecondsAfterRead });
      await post(who, `/channels/${dm}/poke`, { pokeType: 'wave' });
      await get(who, '/users/@me/achievements');
    }
    // A pet that goes to the next stage on the day's last thing to do.
    for (const who of [town.nick, town.bea]) await get(who, '/users/@me/achievements');
  },
};

export default [shelves, news] satisfies Story[];
