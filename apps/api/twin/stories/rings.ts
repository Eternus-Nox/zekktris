import type { Story } from '../twin';
import type { Person, World } from '../world';
import { calls, cameLater } from './closing';
import { inside } from './conversations';
import { calling, haveCalled } from './voice';

const SECOND = 1000;
const HOUR = 3600 * SECOND;

interface Pair {
  dm: string;
  a: Person;
  b: Person;
}

/** Two friends each. */
export function friends<Name extends string>(world: World, names: readonly Name[]): Record<Name, Pair> {
  const pair = (name: Name) => {
    const [a, b] = ['a', 'b'].map((one) => world.person(`${name}_${one}`)) as [Person, Person];
    for (const [x, y] of [[a, b], [b, a]] as const) world.add('relationships', { user_id: x.id, target_id: y.id, type: 'friend', created_at: world.at(-HOUR) });
    return [name, { a, b, dm: world.dm([a, b]) }];
  };
  return Object.fromEntries(names.map(pair)) as Record<Name, Pair>;
}

/** What rings, by how its token begins. */
const PHONES = {
  nothing: [],
  iphone: [['ios', 'a0']],
  rings: [['ios_voip', 'a1'], ['ios', 'a2']],
  one_dead: [['ios_voip', 'dead'], ['ios_voip', 'a3'], ['ios', 'a4']],
  dead: [['ios_voip', 'dead'], ['ios', 'a5']],
  all_dead: [['ios_voip', 'dead', -3], ['ios_voip', 'bad0', -1], ['ios_voip', 'bad1', -2], ['ios', 'a6']],
  dead_and_busy: [['ios_voip', 'dead', -1], ['ios_voip', 'bad3', -2], ['ios', 'a7']],
  busy: [['ios_voip', 'bad3'], ['ios_voip', 'bad4'], ['ios', 'a8']],
  too_large: [['ios_voip', 'bad2'], ['ios', 'dead']],
  only_voip: [['ios_voip', 'a9'], ['ios_voip', 'aa']],
  android: [['android', 'x:'], ['android', 'gone:'], ['android', 'bad3:']],
  browsers: [['web', '201'], ['web', '410'], ['web', '500']],
  all: [['ios_voip', 'ab'], ['ios', 'ac'], ['android', 'y:'], ['web', '201']],
  all_but_voip: [['ios', 'ad'], ['android', 'z:'], ['web', '201'], ['ios_voip', 'bad0']],
} as const;
let phones: Record<keyof typeof PHONES, Pair>;
let quoted: Pair;

const ring: Story = {
  name: 'ring: every kind of phone',
  more(world) {
    phones = friends(world, Object.keys(PHONES) as Array<keyof typeof PHONES>);
    let n = 10;
    for (const [name, theirs] of Object.entries(PHONES)) {
      const { b } = phones[name as keyof typeof PHONES];
      for (const [kind, token, day] of theirs as ReadonlyArray<readonly [string, string, number?]>) {
        const more = { created_at: world.at((day ?? -1) * 24 * HOUR) };
        if (kind === 'web') world.browser(b, token, more);
        else world.phone(b, kind as 'ios' | 'ios_voip' | 'android', `${token}${n++}`, more);
      }
    }
    // Whoever doesn't want to be disturbed is rung all the same.
    ({ quoted } = friends(world, ['quoted']));
    world.phone(quoted.b, 'ios', 'ae');
    for (const row of world.tables.get('users')!) {
      if (row.id === quoted.a.id) row.display_name = 'é "x" <b> 🌷';
      if (row.id === quoted.b.id) Object.assign(row, { status: 'dnd', chosen_status: 'dnd' });
    }
    haveCalled(world);
  },
  async tell(twin) {
    const { join, leave } = calling(twin);
    for (const { a, b, dm } of [...Object.values(phones), quoted]) {
      await join(a, dm);
      await join(b, dm);
      await leave(b, dm);
      // Rung again, by whoever is still there or was gone.
      await join(a, dm);
      await leave(a, dm);
      await join(b, dm);
      await leave(b, dm);
    }
  },
};

const NAMES = ['rings', 'talks', 'elsewhere', 'nobody', 'theirs', 'away', 'silent', 'waits'] as const;
let pairs: Record<(typeof NAMES)[number], Pair>;

const declined: Story = {
  name: 'ring: everyone declines',
  more(world, town) {
    cameLater(world);
    pairs = friends(world, NAMES);
    const there = (who: Person, dm: string) => world.talks(who, dm, { joined_at: world.at(-20 * SECOND) });
    for (const name of ['rings', 'elsewhere', 'away', 'silent', 'waits'] as const) {
      const { a, dm } = pairs[name];
      calls(world, dm, { started: -20 * SECOND, by: a });
      if (name !== 'elsewhere') there(a, dm);
    }
    world.member(town.garden, pairs.elsewhere.a);
    there(pairs.elsewhere.a, town.channels.voice);
    const { talks, theirs, waits } = pairs;
    calls(world, talks.dm, { started: -20 * SECOND, answered: -10 * SECOND, by: talks.a });
    for (const who of [talks.a, talks.b]) there(who, talks.dm);
    // They called, and are in it alone.
    calls(world, theirs.dm, { started: -20 * SECOND, by: theirs.b });
    there(theirs.b, theirs.dm);
    world.message(waits.dm, waits.b, 'read this once', { expire_after_seconds: 60 });
    haveCalled(world);
  },
  async tell(twin) {
    const { decline } = calling(twin);
    const { olga, pam, ban, lena, nick, mona, channels, thread, garden, dms } = twin.town;
    for (const [dm, people] of inside(twin.town)) for (const who of [null, olga, pam, ban, lena, ...people]) await decline(who, dm);
    for (const channel of [channels.voice, channels.goneVoice, channels.general, thread, garden, '1']) for (const who of [nick, mona]) await decline(who, channel);
    const { away, silent, ...others } = pairs;
    for (const { a, b, dm } of Object.values(others)) for (const who of [b, a, b]) await decline(who, dm);
    // LiveKit doesn't know them, or doesn't say anything.
    twin.livekitSays('not_found');
    await decline(away.b, away.dm);
    twin.livekitSays('nothing');
    await decline(silent.b, silent.dm);
    twin.livekitSays('yes');
    for (const { a, dm } of Object.values(pairs)) await twin.get(a, `/channels/${dm}/messages`);
    await twin.post(nick, `/channels/${dms.open}/voice/decline`, undefined, { shaken: true });
  },
};

const TOKENS = ['good', 'again', 'later', 'answered', 'over', 'forged', 'zeros', 'odd', 'gone'] as const;
let rung: Record<(typeof TOKENS)[number], Pair>;

const byToken: Story = {
  name: 'ring: declined without signing in',
  more(world, town) {
    rung = friends(world, TOKENS);
    for (const { b } of Object.values(rung)) {
      world.phone(b, 'android', `${b.name}:`);
      world.browser(b, '201');
    }
    for (const name of ['forged', 'zeros', 'odd', 'gone'] as const) {
      const { a, dm } = rung[name];
      calls(world, dm, { started: -5 * SECOND, by: a });
      world.talks(a, dm, { joined_at: world.at(-5 * SECOND) });
    }
    for (const row of world.tables.get('channels')!) if (row.id === rung.gone.dm) row.deleted_at = world.at(-SECOND);
    calls(world, town.dms.group, { started: -5 * SECOND, by: town.nick });
    haveCalled(world);
  },
  async tell(twin) {
    const { join, leave } = calling(twin);
    const { post, rang, world, town } = twin;
    const decline = (token: string, who: Person | null = null) => post(who, '/call-decline', { token });
    const calledBy = async ({ a, dm }: Pair) => {
      await join(a, dm);
      return rang();
    };
    const { good, again, later, answered, over, forged, zeros, odd, gone } = rung;
    const first = await calledBy(good);
    await decline(first);
    await decline(first);
    await twin.get(good.b, `/channels/${good.dm}/messages`);
    // Rung once more: the button of the first one does nothing any more.
    const old = await calledBy(again);
    await leave(again.a, again.dm);
    const next = await calledBy(again);
    await decline(old);
    // Signed in or not is the same.
    await decline(next, town.olga);
    // Rung a second time in the same call.
    const before = await calledBy(later);
    await calledBy(later);
    await decline(before);
    await decline(rang());
    const answer = await calledBy(answered);
    await join(answered.b, answered.dm);
    await decline(answer);
    for (const who of [answered.a, answered.b]) await leave(who, answered.dm);
    await decline(answer);
    // Whoever called went somewhere else.
    const lost = await calledBy(over);
    await join(over.a, good.dm);
    await decline(lost);

    const until = Math.floor(Date.now() / 1000) + 300;
    const started = world.now - 5 * SECOND;
    const { a, b, dm } = forged;
    const right = world.declines(b.id, dm, a.id, started, until);
    const signature = right.split('.')[6]!;
    for (const token of [
      right.slice(0, -1), `${right}A`, `${right}.`, right.replace(b.id, a.id), right.replace(`.${until}.`, `.${until + 1}.`), right.replace('v1', 'v2'),
      right.replace(signature, signature.toLowerCase()), right.replace(signature, ''), right.replace(signature, 'é'.repeat(43)), 'v1', '.', '......', ' ', `${right} `,
    ]) {
      await decline(token);
    }
    // Rightly signed, whatever it says. Some of the last ones do decline it.
    for (const token of [
      world.declines(b.id, dm, town.nick.id, started, until), world.declines(b.id, dm, a.id, started + 1, until), world.declines(town.nick.id, dm, a.id, started, until), world.declines(a.id, dm, b.id, started, until),
      world.declines(b.id, '1', a.id, started, until), world.declines(town.nick.id, town.dms.group, town.nora.id, started, until), world.declines(town.nick.id, town.channels.voice, town.mona.id, started, until),
      world.declines(gone.b.id, gone.dm, gone.a.id, started, until),
      world.declines(b.id, dm, a.id, started, until - 301), world.declines(b.id, dm, a.id, started, Math.floor(Date.now() / 1000)), world.declines(b.id, dm, a.id, started, ''),
      world.declines(b.id, dm, a.id, started, -until), world.declines(b.id, dm, a.id, started, `${until}.5`), world.declines(b.id, dm, a.id, 'x', until),
      world.declines(b.id, dm, a.id, started, '9'.repeat(21)), world.declines(b.id, dm, a.id, until), world.declines(b.id, dm, a.id, started, until, 1),
      world.declines(b.id, dm, a.id, started, '9'.repeat(18)), world.declines(`00${zeros.b.id}`, zeros.dm, `0${zeros.a.id}`, `0${started}`, `0${until}`),
    ]) {
      await decline(token);
    }
    await post(null, '/call-decline', { token: world.declines(odd.b.id, odd.dm, odd.a.id, started, until) }, { shaken: true });
    for (const length of [512, 513]) await decline('v'.repeat(length));
  },
};

interface Tie {
  friends?: boolean;
  asked?: boolean;
  /** Who blocks the other. */
  blocks?: 'a' | 'b';
  /** Both are in one, and whether B lets its people write. */
  server?: 'open' | 'closed';
  /** Whom B's guardian lets write, or both of theirs. */
  policy?: 'none' | 'friends' | 'all';
  both?: boolean;
}

/** What two people are to each other. */
const TIES = {
  friends: { friends: true },
  strangers: {},
  asked: { asked: true },
  neighbours: { server: 'closed' },
  open: { server: 'open' },
  blocks: { blocks: 'a', server: 'open' },
  blocked: { blocks: 'b', server: 'open' },
  child: { friends: true, policy: 'friends' },
  child_of_neighbour: { server: 'open', policy: 'friends' },
  child_for_nobody: { friends: true, policy: 'none' },
  child_for_all: { server: 'open', policy: 'all' },
  children: { friends: true, policy: 'friends', both: true },
} satisfies Record<string, Tie>;
type Ties = Record<keyof typeof TIES, Pair>;
let ties: Ties;
let answering: Ties;

function tied(world: World, prefix: string, guardian: Person): Ties {
  const pair = ([name, { friends, asked, blocks, server, policy, both }]: [string, Tie]) => {
    const [a, b] = ['a', 'b'].map((one) => world.person(`${prefix}${name}_${one}`, { allow_dms_from_server_members: one === 'b' && server === 'open' })) as [Person, Person];
    const is = (x: Person, y: Person, type: string) => world.add('relationships', { user_id: x.id, target_id: y.id, type, created_at: world.at(-HOUR) });
    if (friends) for (const [x, y] of [[a, b], [b, a]] as const) is(x, y, 'friend');
    if (blocks) is(...(blocks === 'a' ? [a, b] as const : [b, a] as const), 'blocked');
    if (asked) {
      is(a, b, 'outgoing_request');
      is(b, a, 'incoming_request');
    }
    if (server) world.member(world.guild(name, a), b);
    for (const child of policy ? (both ? [a, b] : [b]) : []) {
      world.add('parent_child_links', { parent_id: guardian.id, child_id: child.id, status: 'active', accepted_at: world.at(-HOUR) });
      world.add('child_restrictions', { child_id: child.id, dm_policy: policy });
    }
    return [name, { a, b, dm: world.dm([a, b]) }];
  };
  return Object.fromEntries(Object.entries(TIES).map(pair)) as Ties;
}

const whom: Story = {
  name: 'ring: whom one can call',
  more(world, { pam }) {
    ties = tied(world, 'to_', pam);
    answering = tied(world, 'in_', pam);
    for (const { a, dm } of Object.values(answering)) {
      calls(world, dm, { started: -5 * SECOND, by: a });
      world.talks(a, dm, { joined_at: world.at(-5 * SECOND) });
    }
    haveCalled(world);
  },
  async tell(twin) {
    const { join, leave } = calling(twin);
    for (const { a, b, dm } of Object.values(ties)) {
      for (const who of [a, b]) {
        await join(who, dm);
        await leave(who, dm);
      }
    }
    for (const { a, b, dm } of Object.values(answering)) for (const who of [b, a]) await join(who, dm);
  },
};

export default [ring, declined, byToken, whom] satisfies Story[];
