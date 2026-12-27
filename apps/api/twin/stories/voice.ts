import { DEFAULT_EVERYONE_PERMISSIONS as USUAL, Permissions as P } from '@zekktris/shared/permissions';
import type { Json } from '../json';
import type { Story, Twin } from '../twin';
import type { Person, Town, World } from '../world';
import { calls, cameLater } from './closing';
import { inside } from './conversations';
import { everyone } from './small-changes-of-servers';

const SECOND = 1000;
const HOUR = 3600 * SECOND;

/** The first call earns a badge, and whether it is counted before somebody looks
 *  would be a matter of luck. */
export function haveCalled(world: World): void {
  for (const { id } of world.tables.get('users')!) world.add('user_voice_stats', { user_id: id, joins: 3, total_seconds: 60 });
}

/** What the apps ask while somebody is in a call. */
export const calling = ({ post, delete: remove }: Twin) => ({
  join: (who: Person | null, channel: string) => post(who, `/channels/${channel}/voice/join`),
  say: (who: Person | null, channel: string, flags: Json) => post(who, `/channels/${channel}/voice/state`, flags),
  leave: (who: Person | null, channel: string) => remove(who, `/channels/${channel}/voice`),
  decline: (who: Person | null, channel: string) => post(who, `/channels/${channel}/voice/decline`),
});

/** A bot has a story of its own: it is asked of Node. */
const people = (town: Town) => [null, ...everyone(town).filter((who) => who !== town.bob)];

const everywhere: Story = {
  name: 'voice: everyone joins everywhere',
  more(world) {
    cameLater(world);
    haveCalled(world);
  },
  async tell(twin) {
    const { nick, mute, olga, otto, pete, family, channels, thread, area, garden, meadow } = twin.town;
    const { join, say, leave } = calling(twin);
    const bees = twin.world.tables.get('channels')!.find(({ guild_id, name }) => guild_id === meadow && name === 'Bees')!.id as string;
    for (const channel of [channels.voice, channels.clubVoice, bees]) {
      for (const who of people(twin.town)) await join(who, channel);
      for (const [i, who] of people(twin.town).entries()) await say(who, channel, { selfMute: i % 2 === 0 });
      // Some stay, and come from there to the next.
      for (const [i, who] of people(twin.town).entries()) if (i % 3) await leave(who, channel);
    }
    for (const channel of [channels.goneVoice, channels.stage, channels.general, channels.club, channels.gone, area, thread, garden, '1']) {
      for (const who of [nick, mute, olga, otto, pete, family.kim]) {
        await join(who, channel);
        await say(who, channel, { selfMute: true });
        await leave(who, channel);
      }
    }
    await twin.get(olga, `/guilds/${garden}/voice/states`);
  },
};

const dms: Story = {
  name: 'voice: everyone joins in their direct chats',
  more(world) {
    cameLater(world);
    haveCalled(world);
  },
  async tell(twin) {
    const { join, say, leave } = calling(twin);
    const { olga, pam, ban, lena } = twin.town;
    for (const [dm, theirs] of inside(twin.town)) {
      for (const who of [null, olga, pam, ban, lena, ...theirs, ...theirs]) await join(who, dm);
      for (const who of [olga, ...theirs]) await say(who, dm, { selfDeaf: true });
      // The next chat finds some of them here.
      for (const who of [null, olga, pam, ...theirs.slice(0, 1)]) await leave(who, dm);
    }
  },
};

/** One server with a channel for whatever can be different. */
function hall(world: World, { olga, nick, nora, adam, bea, otto, pete, timo, mute, hush, kid, family }: Town) {
  const id = world.guild('Hall', olga);
  const roles = {
    admin: world.role(id, 'Admin', P.ADMINISTRATOR, 5),
    speaker: world.role(id, 'Speaker', P.SPEAK | P.STREAM, 2),
    camera: world.role(id, 'Camera', P.STREAM, 1),
  };
  const channel = (name: string, more = {}, deny = 0n, allow = 0n) => {
    const made = world.channel(id, 'guild_voice', name, more);
    if (deny || allow) world.override(made, 'role', id, allow, deny);
    return made;
  };
  const channels = {
    open: channel('Open'),
    off: channel('Off', { voice_disabled: true }),
    away: channel('Away'),
    listen: channel('Listen', {}, P.SPEAK),
    blind: channel('Blind', {}, P.STREAM),
    neither: channel('Neither', {}, P.SPEAK | P.STREAM),
    locked: channel('Locked', {}, P.CONNECT),
    hidden: channel('Hidden', {}, P.VIEW_CHANNEL),
  };
  world.override(channels.listen, 'member', nick.id, P.SPEAK, P.STREAM);
  world.override(channels.neither, 'role', roles.camera, P.STREAM, 0n);
  world.override(channels.locked, 'member', nick.id, P.CONNECT, 0n);
  world.override(channels.hidden, 'member', nora.id, P.VIEW_CHANNEL, P.CONNECT);
  for (const row of world.tables.get('guilds')!) if (row.id === id) row.afk_channel_id = channels.away;
  for (const row of world.tables.get('roles')!) if (row.id === id) row.permissions = String(USUAL);
  const { kim, toby, unsaid, almost, grown } = family;
  const guests: Array<[Person, string[], object?]> = [
    [adam, [roles.admin]], [nick, []], [nora, [roles.camera]], [bea, [roles.speaker]], [otto, [], { communication_disabled_until: world.at(-SECOND) }],
    [pete, [], { membership_state: 'pending' }], [timo, [], { communication_disabled_until: world.at(HOUR) }],
    [mute, []], [hush, [roles.admin]], [kid, []], [kim, []], [toby, []], [unsaid, [roles.admin]], [almost, []], [grown, []],
  ];
  for (const [who, theirs, more] of guests) world.member(id, who, theirs, more as never);
  return { id, roles, channels, guests: [olga, ...guests.map(([who]) => who)] };
}

let made: ReturnType<typeof hall>;

const sending: Story = {
  name: 'voice: what may be sent there',
  more(world, town) {
    world.tables.set('voice_states', []);
    haveCalled(world);
    made = hall(world, town);
  },
  async tell(twin) {
    const { join, leave } = calling(twin);
    const { channels, guests, id, roles } = made;
    for (const channel of Object.values(channels)) for (const who of [...guests, twin.town.pam]) await join(who, channel);
    // Rights change while somebody is somewhere else.
    const { olga, nora, nick } = twin.town;
    for (const permissions of [USUAL & ~P.SPEAK, USUAL & ~P.CONNECT, USUAL & ~P.VIEW_CHANNEL, USUAL]) {
      await twin.patch(olga, `/guilds/${id}/roles/${id}`, { permissions: String(permissions) }, { fresh: ['permission-change'] });
      twin.again('permission-change');
      for (const who of [nick, nora]) for (const channel of [channels.open, channels.blind]) await join(who, channel);
    }
    await twin.delete(olga, `/guilds/${id}/roles/${roles.camera}`);
    twin.again('permission-change');
    await join(nora, channels.neither);
    await leave(nora, channels.neither);
    await twin.get(olga, `/guilds/${id}/voice/states`);
  },
};

const PAIRS = ['rings', 'talks', 'answers', 'stale', 'half', 'before', 'waits', 'group', 'moved'] as const;
let pairs: Record<(typeof PAIRS)[number], { dm: string; a: Person; b: Person }>;
let third: Person;

const switching: Story = {
  name: 'voice: from one call to another',
  more(world, town) {
    pairs = Object.fromEntries(PAIRS.map((name) => {
      const [a, b] = ['a', 'b'].map((one) => world.person(`${name}_${one}`)) as [Person, Person];
      for (const [x, y] of [[a, b], [b, a]] as const) world.add('relationships', { user_id: x.id, target_id: y.id, type: 'friend', created_at: world.at(-HOUR) });
      for (const who of [a, b]) world.member(town.garden, who);
      return [name, { a, b, dm: world.dm([a, b], name === 'group' ? 'group_dm' : 'dm') }];
    })) as typeof pairs;
    third = world.person('third');
    const { rings, talks, answers, stale, half, before, waits, group, moved } = pairs;
    const there = (who: Person, channel: string, ago = 90 * SECOND, more = {}) => world.talks(who, channel, { joined_at: world.at(-ago), ...more });
    const { voice, clubVoice, goneVoice } = town.channels;
    calls(world, rings.dm, { started: -5 * SECOND, by: rings.a });
    there(rings.a, rings.dm, 5 * SECOND);
    calls(world, talks.dm, { started: -90 * SECOND, answered: -80 * SECOND, by: talks.a });
    for (const who of [talks.a, talks.b]) there(who, talks.dm);
    // Rung for a while, and only one of them has a call at all.
    calls(world, answers.dm, { started: -20 * SECOND, by: answers.a });
    there(answers.a, answers.dm, 20 * SECOND, { self_mute: true, self_deaf: true, self_mute_at: world.at(-10 * SECOND) });
    // Left over: a call that nobody is in, and one that nobody ended.
    calls(world, stale.dm, { started: -25 * HOUR, answered: -25 * HOUR, by: stale.b });
    there(stale.a, stale.dm, 25 * HOUR);
    calls(world, half.dm, { answered: -5 * SECOND });
    there(half.a, half.dm);
    calls(world, before.dm, { started: -HOUR, answered: -HOUR, by: before.b });
    calls(world, waits.dm, { started: -5 * SECOND, by: waits.a });
    there(waits.a, waits.dm);
    world.message(waits.dm, waits.b, 'read this once', { expire_after_seconds: 60 });
    there(group.a, group.dm);
    there(moved.a, clubVoice, 90 * SECOND, { moved_from_channel_id: voice, self_mute: true, self_mute_at: world.at(-HOUR) });
    there(moved.b, goneVoice);
    haveCalled(world);
  },
  async tell(twin) {
    const { join, leave } = calling(twin);
    const { voice, clubVoice } = twin.town.channels;
    const { rings, talks, answers, stale, half, before, waits, group, moved } = pairs;
    // Whoever calls goes somewhere else before anybody answers.
    await join(rings.a, voice);
    await join(rings.a, rings.dm);
    await join(rings.a, rings.dm);
    await join(rings.b, voice);
    await join(rings.b, rings.dm);
    // One after the other leaves a call for another place.
    for (const who of [talks.a, talks.b]) await join(who, voice);
    for (const who of [talks.b, talks.a, talks.b, talks.a]) await join(who, talks.dm);
    // The answer, and both once more.
    for (const who of [answers.b, answers.a, answers.b]) await join(who, answers.dm);
    for (const { a, b, dm } of [stale, half, before]) for (const who of [a, b, a]) await join(who, dm);
    await join(waits.a, voice);
    for (const who of [group.a, group.b]) await join(who, group.dm);
    for (const who of [group.b, group.a]) await join(who, voice);
    for (const who of [moved.a, moved.b]) await join(who, moved.dm);
    await join(moved.a, voice);
    for (const who of [moved.a, third]) await join(who, clubVoice);
    for (const { a, b, dm } of [rings, talks, answers, stale, half, before, waits, group, moved]) for (const who of [a, b]) {
      await leave(who, dm);
      await twin.get(who, `/channels/${dm}/messages`);
    }
    await twin.get(twin.town.olga, `/guilds/${twin.town.garden}/voice/states`);
  },
};

const FLAGS = [undefined, true, false];

const flags: Story = {
  name: 'voice: who is muted',
  more(world, town) {
    cameLater(world);
    haveCalled(world);
    world.talks(town.bea, town.dms.shy, { self_mute: true });
    world.talks(town.hush, town.channels.voice, { self_mute: true, self_deaf: true, self_mute_at: world.at(-HOUR) });
  },
  async tell(twin) {
    const { say, leave, join } = calling(twin);
    const { nick, nora, olga, pete, bea, hush, channels, dms } = twin.town;
    const change = (selfMute?: boolean, selfDeaf?: boolean) => ({ ...(selfMute === undefined ? {} : { selfMute }), ...(selfDeaf === undefined ? {} : { selfDeaf }) });
    for (const [who, channel] of [[nick, channels.voice], [bea, dms.shy], [hush, channels.voice]] as const) {
      await say(who, channel, {});
      for (const mute of FLAGS) for (const deaf of FLAGS) for (const next of [{ selfMute: true }, { selfMute: false }]) {
        await say(who, channel, change(mute, deaf));
        await say(who, channel, next);
      }
    }
    // Where they aren't, and where nobody is.
    for (const channel of [channels.clubVoice, channels.general, channels.gone, '1']) await say(nick, channel, { selfMute: true });
    for (const channel of [channels.voice, dms.open]) await say(pete, channel, { selfDeaf: true });
    // What is changed by one app in the wrong place is changed all the same.
    await twin.get(nick, `/channels/${channels.voice}/voice/states`);
    await twin.post(nick, `/channels/${channels.voice}/voice/state`, { selfMute: true, selfDeaf: false }, { shaken: true });
    await twin.post(nora, `/channels/${dms.open}/voice/join`, undefined, { shaken: true });
    await twin.delete(nora, `/channels/${dms.open}/voice`, undefined, { shaken: true });
    // They were put into the club, and hang up where they had been.
    await join(olga, channels.voice);
    for (const channel of [channels.voice, channels.clubVoice, channels.clubVoice]) for (const who of [nora, olga]) await leave(who, channel);
  },
};

const putElsewhere: Story = {
  name: 'voice: hanging up where one was before',
  more(world) {
    cameLater(world);
    haveCalled(world);
  },
  async tell(twin) {
    const { leave } = calling(twin);
    const { nora, mute, otto, nick, adam, channels, dms, garden } = twin.town;
    for (const channel of [channels.general, channels.voice, channels.voice, channels.clubVoice]) await leave(nora, channel);
    for (const channel of [channels.voice, channels.goneVoice]) await leave(mute, channel);
    for (const channel of [dms.shy, dms.open]) await leave(otto, channel);
    for (const who of [nick, adam]) await leave(who, channels.voice);
    await twin.get(twin.town.olga, `/guilds/${garden}/voice/states`);
  },
};

const bot: Story = {
  name: 'voice: a bot joins',
  more: haveCalled,
  async tell(twin) {
    const { join, say, leave, decline } = calling(twin);
    const { bob, channels, dms } = twin.town;
    for (const channel of [channels.voice, channels.clubVoice, dms.open]) {
      await join(bob, channel);
      await say(bob, channel, { selfMute: true });
      await decline(bob, channel);
      await leave(bob, channel);
    }
  },
};

/** The same few, wherever LiveKit is. */
const elsewhere = (name: string, settings: Record<string, string>): Story => ({
  name: `voice: ${name}`,
  settings,
  more: haveCalled,
  async tell(twin) {
    const { join, leave } = calling(twin);
    const { nick, nora, mona, mute, kid, channels, dms } = twin.town;
    for (const who of [nick, nora, mona, mute, kid]) await join(who, channels.voice);
    for (const who of [nick, nora]) await join(who, dms.open);
    await leave(nick, dms.open);
  },
});

export default [
  everywhere, dms, sending, switching, flags, putElsewhere, bot,
  elsewhere('LiveKit has an address of its own', { LIVEKIT_WS_URL: 'wss://livekit.example.test:7443/sfu' }),
  elsewhere('without TLS, on a port', { PUBLIC_URL: 'http://twin.test:8080' }),
  elsewhere('not set up', { LIVEKIT_API_KEY: '', LIVEKIT_API_SECRET: '' }),
] satisfies Story[];
