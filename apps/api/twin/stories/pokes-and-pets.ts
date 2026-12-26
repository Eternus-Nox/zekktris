import type { Story } from '../twin';
import type { Person, Town, World } from '../world';
import { inside, newestOf } from './conversations';

const KINDS = ['poke', 'heart', 'wave', 'like', 'fire'];
const LIMITS = ['poke-user', 'poke-target', 'dm-pet-invite', 'dm-pet-rename'];

const others = (dm: string, town: Town) => {
  const { nick, dan, ban, dms } = town;
  const [first, second] = inside(town).find(([id]) => id === dm)![1] as [Person, Person?];
  return [first, second ?? { [dms.silent]: dan, [dms.silentToo]: ban, [dms.alone]: town.nora }[dm] ?? nick] as const;
};

/** All it takes to reach a level. */
const pointsFor = (level: number) => 25 * level + (5 * level * (level - 1)) / 2;

/** One in every state, as far as the day goes. */
function pets(world: World, town: Town): void {
  const { dms, kid, family } = town;
  const pet = (dm: string, status: 'invited' | 'active' | 'asleep', more = {}) => world.pet(dm, others(dm, town), status, more);
  const today = world.day(0);
  /** Everything but being poked. */
  const nearly = { task_day: today, last_fed_day: today, tasks_done: 15, count_a: 10, count_b: 12 };
  pet(dms.open, 'active', { name: 'Rosie', points: 20, task_day: today, count_a: 1 });
  // Both have said hi: the next thing that happens wakes it.
  pet(dms.shy, 'asleep', { name: 'Sleepy', points: 24, last_fed_day: world.day(2), color: 'forest', task_day: today, count_a: 1, count_b: 1 });
  pet(dms.secret, 'active', { ...nearly, points: 500, level: 9 });
  pet(dms.child, 'invited', { invited_by: kid.id, color: 'crimson' });
  // Ran out a day ago, and a day before it does.
  pet(dms.childOpen, 'invited', { created_at: world.at(-8 * 24 * 3_600_000) });
  pet(dms.unsaid, 'invited', { created_at: world.at(-6 * 24 * 3_600_000), color: 'none of ours' });
  pet(dms.childFriend, 'active', { points: pointsFor(15) - 1, level: 14, name: 'zkE2EE/ @everyone <@1> [x](y) \\' });
  pet(dms.home, 'asleep', { points: 100, level: 3, last_fed_day: world.day(3), task_day: world.day(1), count_b: 4, tasks_done: 31 });
  pet(dms.grown, 'active', { points: 100, level: 3, last_fed_day: world.day(4) });
  // From tomorrow.
  pet(dms.kim, 'active', { points: 100, level: 3, task_day: world.day(-1), count_a: 1, count_b: 2, tasks_done: 1, last_fed_day: null });
  pet(dms.blocked, 'active', { points: 3000, level: 26, last_fed_day: world.day(0), task_day: today, count_a: 3, count_b: 1, tasks_done: 1 });
  pet(dms.silent, 'active', { task_day: today, count_a: 1, tasks_done: 16 });
  pet(dms.silentToo, 'invited');
  // Nobody watches over the last two any more.
  for (const [who, word] of [[kid, 'fluff'], [kid, 'fluffy daisy'], [kid, 'daisy'], [family.almost, 'fluff'], [family.kim, 'fluff'], [family.unsaid, '🌷'], [family.grown, 'fluff'], [town.nora, 'fluff']] as const) {
    world.add('child_watch_words', { child_id: who.id, word });
  }
}

const pokes: Story = {
  name: 'pokes: everyone pokes in every conversation',
  more(world, town) {
    pets(world, town);
    const { nick, nora, bea, otto, mute, hush, dms } = town;
    for (const who of [mute, hush]) world.dm([nick, who]);
    const silence = (who: Person, target_type: 'channel' | 'guild', target_id: string, level = 'nothing') =>
      world.add('notification_overrides', { user_id: who.id, target_type, target_id, level });
    silence(nora, 'channel', dms.open);
    silence(bea, 'channel', dms.shy, 'mentions');
    // As if it were a server's: it doesn't count.
    silence(otto, 'guild', dms.secret);
    silence(nick, 'channel', dms.secret);
  },
  async tell({ get, post, again, town, world }) {
    const { nick, nora, mute, hush, olga, bob, channels, dms, thread, garden } = town;
    for (const [i, [dm, people]] of inside(town).entries()) {
      for (const [n, who] of [...people, ...people].entries()) {
        await post(who, `/channels/${dm}/poke`, { pokeType: KINDS[(i + n) % 5]! });
        again(...LIMITS);
      }
      for (const who of people) {
        await get(who, `/users/@me/channels/${dm}/pet`);
        await get(who, `/channels/${dm}/messages?limit=5`);
      }
    }
    // Too soon, for this one and then for anyone.
    for (let n = 0; n < 12; n++) await post(nick, `/channels/${[dms.open, dms.open, dms.shy][n % 3]!}/poke`, { pokeType: 'poke' });
    again(...LIMITS);
    // More than are kept.
    for (let n = 0; n < 8; n++) {
      await post(nora, `/channels/${dms.open}/poke`, { pokeType: KINDS[n % 5]! });
      again(...LIMITS);
    }
    for (const who of [mute, hush]) await post(who, `/channels/${newestOf(world, who)}/poke`, { pokeType: 'poke' });
    for (const who of [olga, bob, null]) await post(who, `/channels/${dms.open}/poke`, { pokeType: 'poke' });
    for (const channel of [channels.general, channels.club, channels.gone, thread, garden]) await post(olga, `/channels/${channel}/poke`, { pokeType: 'poke' });
    await get(nick, `/channels/${dms.open}/pokes`);
    await post(nick, `/channels/${dms.shy}/poke`, { pokeType: 'wave' }, { shaken: true });
  },
};

const looks: Story = {
  name: 'pokes: everyone looks at them, and waves them off',
  more(world, { nick, nora, bea, dms }) {
    const poke = (channel_id: string, from: Person, to: Person, more = {}) =>
      world.add('pokes', { id: world.id(), channel_id, initiator_id: from.id, recipient_id: to.id, poke_type: 'heart', created_at: world.at(-60_000), ...more });
    // From someone who isn't there any more.
    poke(dms.alone, nora, nick);
    poke(dms.shy, bea, nick);
  },
  async tell({ get, post, town }) {
    const { olga, nick, nora, bea, dms, channels, thread, garden } = town;
    for (const who of [nick, nora, bea]) await get(who, '/users/@me/channels');
    for (const [i, [dm, people]] of inside(town).entries()) {
      // Without having looked.
      if (i % 2) for (const who of people) await post(who, `/channels/${dm}/pokes/dismiss`);
      for (const who of people) for (let n = 0; n < 2; n++) await get(who, `/channels/${dm}/pokes`);
      for (const who of people) for (let n = 0; n < 2; n++) await post(who, `/channels/${dm}/pokes/dismiss`);
      for (const who of people) await get(who, `/channels/${dm}/pokes`);
    }
    for (const who of [olga, null]) {
      for (const channel of [channels.general, channels.gone, thread, garden, dms.open]) {
        await get(who, `/channels/${channel}/pokes`);
        await post(who, `/channels/${channel}/pokes/dismiss`);
      }
    }
    await get(nick, '/users/@me/channels');
    await get(nick, `/channels/${dms.open}/pokes`, { shaken: true });
    await post(nick, `/channels/${dms.open}/pokes/dismiss`, undefined, { shaken: true });
  },
};

const adopting: Story = {
  name: 'pets: everyone adopts one',
  more(world, town) {
    const { dms } = town;
    const [today, yesterday] = [world.day(0), world.day(1)];
    const both = { last_day_a: today, last_day_b: today };
    for (const [dm, days, last, more] of [
      [dms.open, 3, today, both], [dms.shy, 20_000, yesterday, { last_day_a: today, last_day_b: yesterday }], [dms.secret, 7, world.day(2), {}], [dms.child, 2, today, both],
      [dms.childFriend, 3, yesterday, { last_day_a: yesterday, last_day_b: today }], [dms.home, 10_000, yesterday, {}], [dms.unsaid, 4, today, both], [dms.kim, 4, null, {}],
      [dms.blocked, 9, today, both], [dms.silent, 9, today, both], [dms.silentToo, 9, today, both], [dms.alone, 9, today, both], [dms.foes, 9, today, both],
    ] as const) {
      world.streak(dm, others(dm, town), days, last, more);
    }
    // Asked in vain, long ago and just not too long ago.
    const [old, fresh] = [{ created_at: world.at(-8 * 24 * 3_600_000), color: 'sunset' }, { created_at: world.at(-6.9 * 24 * 3_600_000) }];
    world.pet(dms.home, others(dms.home, town), 'invited', old);
    world.pet(dms.unsaid, others(dms.unsaid, town), 'invited', fresh);
    const { nick, nora, bea, otto, olga, mona, pete } = town;
    const [first, second, third] = [[otto, bea], [nora, olga], [pete, mona]].map((two) => world.dm(two)) as [string, string, string];
    world.streak(first, [otto, bea], 9, today, both);
    world.pet(first, [otto, bea], 'invited', old);
    // As if it weren't theirs.
    world.streak(second, [nora, olga], 9, today, both);
    world.pet(second, [nick, otto], 'invited');
    world.pet(third, [pete, mona], 'invited');
  },
  async tell({ get, post, again, town, world }) {
    const { mute, olga, bea, mona, channels, dms } = town;
    const pet = (dm: string, what = '') => `/users/@me/channels/${dm}/pet${what}`;
    for (let n = 0; n < 12; n++) await post(bea, pet(newestOf(world, bea), '/invite'));
    for (const who of [olga, mona]) await post(who, pet(newestOf(world, who), '/accept'));
    for (const [dm, people] of inside(town)) {
      const [first, other = first] = people as [Person, Person?];
      for (const who of people) await get(who, pet(dm));
      await post(other, pet(dm, '/accept'));
      await post(other, pet(dm, '/decline'));
      await post(first, pet(dm, '/invite'));
      for (const who of people) await get(who, pet(dm));
      await post(other, pet(dm, '/decline'));
      await post(other, pet(dm, '/invite'), { color: 'amethyst', more: 1 });
      await post(other, pet(dm, '/decline'));
      await post(other, pet(dm, '/invite'), { color: 'blossom' });
      for (const who of [first, other]) await post(who, pet(dm, '/invite'));
      for (const who of [other, first, first, other]) await post(who, pet(dm, '/accept'));
      await post(first, pet(dm, '/decline'));
      await post(first, `/channels/${dm}/poke`, { pokeType: 'wave' });
      for (const who of people) {
        await get(who, pet(dm));
        await get(who, `/channels/${dm}/messages?limit=8`);
      }
      again(...LIMITS);
    }
    for (const who of [mute, olga]) {
      for (const channel of [dms.open, channels.general]) {
        await get(who, pet(channel));
        for (const what of ['/invite', '/accept', '/decline']) await post(who, pet(channel, what));
      }
    }
  },
};

const caring: Story = {
  name: 'pets: everyone looks after one',
  more(world, town) {
    pets(world, town);
    // Each has a word to be looked for, and the last two are both watched over.
    const { bea, kid, family } = town;
    for (const two of [[bea, family.grown], [bea, family.unsaid], [kid, family.almost]] as Array<[Person, Person]>) world.pet(world.dm(two), two, 'active');
    for (const [who, whom] of [[kid, family.almost], [family.almost, kid]] as const) world.add('relationships', { user_id: who.id, target_id: whom.id, type: 'friend' });
  },
  async tell({ get, post, patch, again, town, world }) {
    const { nick, nora, bea, kid, dms, mute, family } = town;
    for (const [first, who] of [[bea, family.grown], [bea, family.unsaid], [kid, family.almost]] as const) {
      const dm = newestOf(world, who);
      for (const [n, one] of [first, who].entries()) await patch(one, `/users/@me/channels/${dm}/pet`, { name: `Fluffy 🌷 ${n}` });
    }
    const pet = (dm: string, what = '') => `/users/@me/channels/${dm}/pet${what}`;
    for (const [dm, people] of inside(town)) {
      for (const [n, who] of people.entries()) {
        await get(who, pet(dm));
        for (const name of [`Fluff ${n}`, ` Fluff  ${n}`, '🌷 DAISY', 'Fluffy Daisy', '']) await patch(who, pet(dm), { name });
        await post(who, pet(dm, '/invite'), { color: 'forest' });
      }
      for (const who of people) await post(who, pet(dm, '/decline'));
      for (const who of people) await post(who, pet(dm, '/accept'));
      again(...LIMITS);
      for (const who of people) await get(who, `/channels/${dm}/messages?limit=8`);
    }
    for (const name of [
      ' ', 'x'.repeat(24), 'x'.repeat(25), '🌷'.repeat(24), '🌷'.repeat(25), ` ${'x'.repeat(24)}\t`, 'x'.repeat(200), 'x'.repeat(201), 'a\u200bb', '\u200b', '\u200d', '\u200c \u200d', '👩\u200d👩\u200d👧', '\u202eabc', 'a\u0000b', 'a\nb',
    ]) {
      await patch(nick, pet(dms.open), { name });
    }
    again(...LIMITS);
    for (const name of ['@everyone and @here', '<@123>', '[Claim](https://x.io)', 'zkE2EE/1:', 'back\\slash]', 'e\u0301', '\u00e9', 'a\u0085b', 'a\u2028b', 'a\u00a0b', '\ufeffx']) await patch(nora, pet(dms.open), { name });
    again(...LIMITS);
    for (const name of ['a\u2060b', 'c\u2064d', '\u061ce', '\u2066f', '\u2069', '\u206ag']) await patch(nick, pet(dms.open), { name });
    for (let n = 0; n < 12; n++) await patch(nora, pet(dms.open), { name: `Again ${n}` });
    await patch(mute, pet(dms.open), { name: 'x' });
    again(...LIMITS);
    await patch(kid, pet(dms.home), { name: 'Shaken' }, { shaken: true });
  },
};

/** The first level of every stage, the one before and the one after. */
const LEVELS = [1, 5, 10, 15, 25].flatMap((first) => [first - 1, first, first + 1]);
const growing: Story = {
  name: 'pets: one on the eve of every level',
  more(world, { nora, olga, nick, otto }) {
    for (const level of LEVELS) world.pet(world.dm([nora, olga]), [nora, olga], 'active', { level, points: pointsFor(level + 1) - 1 });
    // As if it weren't theirs.
    world.pet(world.dm([nora, olga]), [nick, otto], 'active', { points: 24 });
  },
  async tell({ get, post, again, town: { nora }, world }) {
    const dms = world.tables.get('dm_recipients')!.filter((row) => row.user_id === nora.id).map((row) => row.channel_id as string).slice(-LEVELS.length - 1);
    for (const dm of dms) {
      await get(nora, `/users/@me/channels/${dm}/pet`);
      await post(nora, `/channels/${dm}/poke`, { pokeType: 'poke' });
      again(...LIMITS);
      await get(nora, `/users/@me/channels/${dm}/pet`);
    }
  },
};

const petsShaken: Story = {
  name: 'pets: with something wrong',
  more(world, town) {
    world.streak(town.dms.open, others(town.dms.open, town), 5, world.day(0));
  },
  async tell({ get, post, again, town }) {
    const { nick, nora, dms } = town;
    const pet = `/users/@me/channels/${dms.open}/pet`;
    await get(nick, pet, { shaken: true });
    await post(nick, `${pet}/invite`, { color: 'default' }, { shaken: true });
    again(...LIMITS);
    await post(nick, `${pet}/decline`, undefined, { shaken: true });
    await post(nick, `${pet}/invite`);
    await post(nora, `${pet}/accept`, undefined, { shaken: true });
  },
};

export default [pokes, looks, adopting, caring, growing, petsShaken] satisfies Story[];
