import type { Story } from '../twin';
import type { Person, World } from '../world';
import { inside } from './conversations';

const SECOND = 1000;
const HOUR = 3600 * SECOND;

/** What a DM knows of a call between its two people, in milliseconds from now. */
export interface Call {
  started?: number;
  answered?: number;
  by?: Person | null;
}

export function calls(world: World, dm: string, { started, answered, by }: Call): void {
  const at = (ms?: number) => (ms === undefined ? null : world.at(ms));
  const row = world.tables.get('channels')!.find(({ id }) => id === dm)!;
  Object.assign(row, { dm_active_call_started_at: at(started), dm_active_call_answered_at: at(answered), dm_active_call_initiator_id: by?.id ?? null });
}

/** An hour in calls earns a badge, and in the town they have been in one for
 *  just that long: whether it is over yet would be a matter of luck. */
export function cameLater(world: World): void {
  for (const row of world.tables.get('voice_states')!) row.joined_at = new Date(Date.parse(String(row.joined_at)) + HOUR / 2).toISOString();
}

const everyone: Story = {
  name: 'closing: everyone closes what they are in',
  more(world, { nick, nora, bea, otto, kid, dms }) {
    cameLater(world);
    world.pet(dms.open, [nick, nora], 'active');
    world.pet(dms.shy, [bea, nick], 'invited');
    world.pet(dms.secret, [nick, otto], 'asleep');
    // From before it was only for two.
    world.pet(dms.group, [nick, nora], 'active');
    world.pet(dms.childAlone, [kid, nick], 'invited');
  },
  async tell({ get, delete: remove, town }) {
    const { olga, lena, ban, bob, dan, mute, nick, nora, pam, family, channels, thread, garden, dms } = town;
    const close = (who: Person | null, dm: string) => remove(who, `/users/@me/channels/${dm}`);
    for (const dm of Object.values(dms)) for (const who of [null, lena, ban, dan, olga]) await close(who, dm);
    for (const [dm, people] of inside(town)) {
      for (const who of [pam, ...people, ...people]) await close(who, dm);
      for (const who of people) await get(who, `/channels/${dm}/messages`);
    }
    for (const who of [nick, nora, family.gus]) await get(who, '/users/@me/channels');
    // Nora is in a call in the club, nick in the open: closing that ends it.
    for (const channel of [channels.general, channels.goneVoice, channels.gone, channels.clubVoice, thread, garden, '1']) for (const who of [nora, mute]) await close(who, channel);
    await get(nora, `/guilds/${garden}/voice/states`);
    await close(bob, dms.home);
    await remove(olga, `/users/@me/channels/${dms.home}`, undefined, { shaken: true });
  },
};

const NAMES = ['rings', 'rung', 'talks', 'stale', 'half', 'early', 'long', 'nobody', 'group', 'elsewhere', 'waits', 'fast', 'unknown'] as const;
type Pairs = Record<(typeof NAMES)[number], { dm: string; a: Person; b: Person }>;
let pairs: Pairs;

/** Two friends each, and what goes on in their DM. */
function between(world: World): Pairs {
  const pair = (name: string) => {
    const [a, b] = ['a', 'b'].map((one) => world.person(`${name}_${one}`)) as [Person, Person];
    return [name, { a, b, dm: world.dm([a, b], name === 'group' ? 'group_dm' : 'dm') }];
  };
  return Object.fromEntries(NAMES.map(pair)) as Pairs;
}

const inACall: Story = {
  name: 'closing: with a call in it',
  more(world, { channels, nick }) {
    pairs = between(world);
    const { rings, rung, talks, stale, half, early, long, nobody, group, elsewhere, waits, fast, unknown } = pairs;
    const there = (who: Person, dm: string, ago = 90 * SECOND) => world.talks(who, dm, { joined_at: world.at(-ago) });
    const both = ({ a, b, dm }: Pairs['rings'], ago?: number) => [a, b].forEach((who) => there(who, dm, ago));
    calls(world, rings.dm, { started: -5 * SECOND, by: rings.a });
    there(rings.a, rings.dm);
    calls(world, rung.dm, { started: -5 * SECOND, by: rung.a });
    there(rung.a, rung.dm);
    calls(world, talks.dm, { started: -90 * SECOND, answered: -80 * SECOND, by: talks.a });
    both(talks);
    world.add('user_voice_stats', { user_id: talks.a.id, joins: 3, total_seconds: 100 });
    // Left over from a restart. What it was isn't said any more.
    calls(world, stale.dm, { started: -25 * HOUR, by: stale.a });
    there(stale.a, stale.dm, 25 * HOUR);
    // Only half of what there should be.
    calls(world, half.dm, { answered: -5 * SECOND, by: half.b });
    both(half);
    // Answered before it began: the answer is from the one before.
    calls(world, early.dm, { started: -60 * SECOND, answered: -11 * HOUR, by: early.b });
    there(early.a, early.dm);
    calls(world, long.dm, { started: -23 * HOUR, answered: -22 * HOUR, by: long.b });
    there(long.a, long.dm, 22 * HOUR);
    calls(world, nobody.dm, { started: -30 * SECOND, by: null });
    there(nobody.a, nobody.dm, -60 * SECOND);
    both(group);
    // Somebody else is in one there, who isn't one of the two.
    calls(world, elsewhere.dm, { started: -30 * SECOND, by: elsewhere.a });
    world.member(world.tables.get('channels')!.find(({ id }) => id === channels.voice)!.guild_id as string, elsewhere.a);
    world.talks(elsewhere.a, channels.voice);
    // The one who called hasn't read what disappears once it was.
    calls(world, waits.dm, { started: -5 * SECOND, by: waits.a });
    there(waits.a, waits.dm);
    const read = world.message(waits.dm, waits.b, 'read this');
    world.add('read_states', { user_id: waits.a.id, channel_id: waits.dm, last_message_id: read, mention_count: 2 });
    world.message(waits.dm, waits.b, 'and this once', { expire_after_seconds: 60 });
    // Read, or written by themselves: nothing waits.
    calls(world, fast.dm, { started: -5 * SECOND, by: fast.a });
    there(fast.a, fast.dm);
    world.message(fast.dm, fast.b, 'seen', { expire_after_seconds: 60, expires_at: world.at(HOUR) });
    world.message(fast.dm, fast.a, 'mine', { expire_after_seconds: 60 });
    world.message(fast.dm, fast.b, 'for good');
    // The one who called has never read anything, and somebody else ends it.
    calls(world, unknown.dm, { started: -5 * SECOND, answered: -4 * SECOND, by: nick });
    there(unknown.b, unknown.dm);
    world.message(unknown.dm, unknown.a, 'once', { expire_after_seconds: 60 });
  },
  async tell({ get, delete: remove, town }) {
    const close = async (who: Person, dm: string) => {
      await remove(who, `/users/@me/channels/${dm}`);
      for (const one of [pairs.rings, pairs.rung, pairs.talks]) if (one.dm === dm) await get(one.b, `/channels/${dm}/messages`);
    };
    // Whoever is rung closes it: it goes on ringing.
    const { rung, ...others } = pairs;
    for (const who of [rung.b, rung.a]) await close(who, rung.dm);
    for (const { a, b, dm } of Object.values(others)) for (const who of [a, b]) await close(who, dm);
    await get(town.olga, `/guilds/${town.garden}/voice/states`);
  },
};

export default [everyone, inACall] satisfies Story[];
