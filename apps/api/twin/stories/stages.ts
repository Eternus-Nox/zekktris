import { Permissions as P } from '@zekktris/shared/permissions';
import type { Story, Twin } from '../twin';
import type { Person, Town, World } from '../world';
import { everyone } from './small-changes-of-servers';

/** What the apps ask of a stage. */
const on = ({ post, patch, delete: remove }: Twin, stage: string) => ({
  join: (who: Person | null) => post(who, `/channels/${stage}/stage/join`),
  leave: (who: Person | null) => post(who, `/channels/${stage}/stage/leave`),
  hand: (who: Person | null) => post(who, `/channels/${stage}/stage/hand`),
  noHand: (who: Person | null) => remove(who, `/channels/${stage}/stage/hand`),
  speaks: (who: Person | null, whom: Person, isSpeaker: boolean) => post(who, `/channels/${stage}/stage/speakers`, { userId: whom.id, isSpeaker }),
  topic: (who: Person | null, topic: string | null) => patch(who, `/channels/${stage}/stage/topic`, { topic }),
});

const everywhere: Story = {
  name: 'stage: everyone does everything',
  async tell(twin) {
    const { olga, nick, kid, mute, pete, bob, channels, dms, thread, garden } = twin.town;
    const people = [null, ...everyone(twin.town).filter((who) => who !== bob)];
    const stage = on(twin, channels.stage);
    for (const who of people) await stage.join(who);
    for (const who of people) await stage.hand(who);
    for (const who of people) await stage.speaks(who, kid, true);
    for (const who of people) await stage.speaks(who, kid, false);
    for (const who of people) await stage.noHand(who);
    for (const [i, who] of people.entries()) await stage.topic(who, `topic ${i}`);
    for (const who of people.toReversed()) await stage.leave(who);
    for (const channel of [channels.goneStage, channels.voice, channels.general, channels.forum, channels.gone, dms.open, thread, garden, '1']) {
      const there = on(twin, channel);
      for (const who of [olga, nick, mute, pete]) {
        await there.join(who);
        await there.hand(who);
        await there.speaks(who, mute, true);
        await there.speaks(who, who, false);
        await there.noHand(who);
        await there.topic(who, null);
        await there.leave(who);
      }
    }
    await twin.get(olga, `/channels/${channels.stage}/stage`);
  },
};

/** Stages that one or the other can't come to, or may lead. */
function theatre(world: World, { olga, mona, nick, nora, adam, mute, hush, pete, timo, kid, family, otto }: Town) {
  const id = world.guild('Theatre', olga);
  const roles = { host: world.role(id, 'Host', P.MANAGE_CHANNELS, 2), admin: world.role(id, 'Admin', P.ADMINISTRATOR, 3) };
  const stage = (name: string) => world.channel(id, 'guild_stage', name, { topic: 'About' });
  const stages = { open: stage('Open'), locked: stage('Locked'), hidden: stage('Hidden'), led: stage('Led'), quiet: stage('Quiet') };
  world.override(stages.locked, 'role', id, 0n, P.CONNECT);
  world.override(stages.hidden, 'role', id, 0n, P.VIEW_CHANNEL);
  world.override(stages.led, 'member', nick.id, P.MANAGE_CHANNELS, 0n);
  world.override(stages.led, 'member', mona.id, 0n, P.MANAGE_CHANNELS);
  world.override(stages.quiet, 'role', id, 0n, P.SPEAK | P.STREAM);
  const { kim, toby, unsaid } = family;
  const guests: Array<[Person, string[], object?]> = [
    [mona, [roles.host]], [nick, []], [nora, []], [adam, [roles.admin]], [mute, [roles.host]], [hush, []], [pete, [roles.host], { membership_state: 'pending' }],
    [timo, [roles.host], { communication_disabled_until: world.at(3_600_000) }], [kid, [roles.host]], [kim, [roles.host]], [toby, [roles.host]], [unsaid, [roles.host]],
  ];
  for (const [who, theirs, more] of guests) world.member(id, who, theirs, more as never);
  return { stages, guests: [olga, ...guests.map(([who]) => who), otto] };
}

let made: ReturnType<typeof theatre>;

const first: Story = {
  name: 'stage: whoever comes first',
  more(world, town) {
    made = theatre(world, town);
  },
  async tell(twin) {
    const { stages, guests } = made;
    // Each comes to an empty one, comes once more, and goes.
    for (const stage of Object.values(stages)) {
      const { join, leave } = on(twin, stage);
      for (const who of guests) for (const does of [join, join, leave]) await does(who);
    }
    // One after the other.
    for (const stage of [stages.open, stages.quiet]) {
      const { join, leave } = on(twin, stage);
      for (const who of [...guests, ...guests]) await join(who);
      for (const who of guests) await leave(who);
    }
  },
};

const speakers: Story = {
  name: 'stage: who speaks',
  more(world, town) {
    made = theatre(world, town);
    for (const who of made.guests) for (const stage of [made.stages.open, made.stages.led]) world.sits(who, stage, { hand_raised: who === town.nora });
  },
  async tell(twin) {
    const { olga, mona, nick, nora, bea, mute, hush, kid } = twin.town;
    const { stages, guests } = made;
    const open = on(twin, stages.open);
    for (const speaks of [true, true, false, false]) for (const whom of guests) {
      await open.speaks(mona, whom, speaks);
      await open.join(whom);
      await open.hand(whom);
    }
    const led = on(twin, stages.led);
    for (const who of [olga, mona, nick, nora, kid, bea]) for (const [whom, speaks] of [[nora, true], [bea, true], [mute, true], [hush, false], [nora, false]] as const) await led.speaks(who, whom, speaks);
    // LiveKit doesn't know them, or doesn't say anything.
    twin.livekitSays('not_found');
    await open.speaks(olga, nora, true);
    twin.livekitSays('nothing');
    await open.speaks(olga, nora, false);
    twin.livekitSays('yes');
    await twin.get(olga, `/channels/${stages.open}/stage`);
    await twin.post(olga, `/channels/${stages.open}/stage/speakers`, { userId: nora.id, isSpeaker: true }, { shaken: true });
  },
};

const shaken: Story = {
  name: 'stage: with something wrong',
  async tell(twin) {
    const { olga, kid, channels } = twin.town;
    const { topic } = on(twin, channels.stage);
    for (const text of ['  with room around it  ', '', '   ', '\u2003é🌷\u2003', 'x'.repeat(1024), `${' '.repeat(10)}${'x'.repeat(1015)}`, 'é'.repeat(1024), '🌷'.repeat(512), '🌷'.repeat(513), 'line\nline', null]) await topic(olga, text);
    for (const what of ['join', 'hand', 'leave']) await twin.post(kid, `/channels/${channels.stage}/stage/${what}`, undefined, { shaken: true });
    await twin.delete(olga, `/channels/${channels.stage}/stage/hand`, undefined, { shaken: true });
    await twin.patch(olga, `/channels/${channels.stage}/stage/topic`, { topic: 'About' }, { shaken: true });
  },
};

const bot: Story = {
  name: 'stage: a bot does everything',
  async tell(twin) {
    const { bob, kid, channels } = twin.town;
    const { join, hand, speaks, noHand, topic, leave } = on(twin, channels.stage);
    for (const does of [join, hand, noHand]) await does(bob);
    await speaks(bob, kid, true);
    await topic(bob, 'About');
    await leave(bob);
  },
};

const noLivekit: Story = {
  name: 'stage: LiveKit is not set up',
  settings: { LIVEKIT_API_KEY: '', LIVEKIT_API_SECRET: '' },
  more: (world, town) => void (made = theatre(world, town)),
  async tell(twin) {
    const { olga, nora } = twin.town;
    const { join, speaks, leave } = on(twin, made.stages.open);
    for (const who of [olga, nora]) await join(who);
    for (const isSpeaker of [true, false]) await speaks(olga, nora, isSpeaker);
    await leave(olga);
  },
};

export default [everywhere, first, speakers, shaken, bot, noLivekit] satisfies Story[];
