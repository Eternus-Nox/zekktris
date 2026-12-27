import { DEFAULT_EVERYONE_PERMISSIONS as USUAL, Permissions as P } from '@zekktris/shared/permissions';
import type { Story } from '../twin';
import type { Person, Town, World } from '../world';
import { cameLater } from './closing';
import { everyone } from './small-changes-of-servers';
import { calling, haveCalled } from './voice';

const movers: Story = {
  name: 'moving: everyone moves somebody',
  more(world) {
    cameLater(world);
    haveCalled(world);
  },
  async tell({ post, get, town }) {
    const { olga, mona, nora, nick, mute, kid, otto, channels, dms, garden, meadow } = town;
    const move = (who: Person | null, whom: Person, channelId: string) => post(who, '/channels/move', { userId: whom.id, channelId });
    for (const who of [null, ...everyone(town)]) {
      if (who === town.bob) continue;
      // To where few may go, and back.
      for (const channel of [channels.clubVoice, channels.voice]) await move(who, mona, channel);
      await move(who, nick, channels.voice);
    }
    // Whoever is somewhere they can't be found, is in a DM, or in no call.
    for (const who of [mona, nick, olga, otto, kid]) for (const whom of [nora, mute, otto, olga, kid, who, town.bea]) for (const channel of [channels.clubVoice, channels.voice, channels.goneVoice, dms.open]) await move(who, whom, channel);
    for (const channel of [channels.stage, channels.general, channels.goneVoice, dms.open, garden, meadow, '1']) for (const who of [olga, mona]) await move(who, nick, channel);
    await get(olga, `/guilds/${garden}/voice/states`);
  },
};

/** A server in which some may move people, and some doors are closed to them. */
function hall(world: World, { olga, mona, nick, nora, adam, pete, timo, otto }: Town) {
  const id = world.guild('Hall', olga);
  const roles = { mover: world.role(id, 'Mover', P.MOVE_MEMBERS, 2), admin: world.role(id, 'Admin', P.ADMINISTRATOR, 3) };
  const channel = (name: string, more = {}) => world.channel(id, 'guild_voice', name, more);
  const channels = { here: channel('Here'), there: channel('There'), closed: channel('Closed'), hidden: channel('Hidden'), off: channel('Off', { voice_disabled: true }) };
  const elsewhere = world.channel(world.guild('Elsewhere', olga), 'guild_voice', 'Elsewhere');
  world.override(channels.closed, 'role', id, 0n, P.CONNECT);
  world.override(channels.closed, 'member', nick.id, P.CONNECT, 0n);
  world.override(channels.hidden, 'role', id, 0n, P.VIEW_CHANNEL);
  // Not from there.
  world.override(channels.there, 'member', mona.id, 0n, P.MOVE_MEMBERS);
  for (const row of world.tables.get('roles')!) if (row.id === id) row.permissions = String(USUAL);
  for (const [who, theirs, more] of [
    [mona, [roles.mover]], [nick, []], [nora, []], [adam, [roles.admin]], [pete, [roles.mover], { membership_state: 'pending' }],
    [timo, [roles.mover], { communication_disabled_until: world.at(3_600_000) }],
  ] as Array<[Person, string[], object?]>) world.member(id, who, theirs, more as never);
  // Isn't in the server, whatever is left over.
  world.talks(otto, channels.here);
  for (const who of [nick, nora, adam]) world.talks(who, channels.here);
  return { id, channels, elsewhere };
}

let made: ReturnType<typeof hall>;

const doors: Story = {
  name: 'moving: from where, and to where',
  more(world, town) {
    world.tables.set('voice_states', []);
    made = hall(world, town);
    cameLater(world);
    haveCalled(world);
  },
  async tell(twin) {
    const { post, get } = twin;
    const { join, leave } = calling(twin);
    const { olga, mona, nick, nora, adam, pete, timo, otto } = twin.town;
    const { id, channels, elsewhere } = made;
    const { here, there, closed, hidden, off } = channels;
    const move = (who: Person, whom: Person, channelId: string) => post(who, '/channels/move', { userId: whom.id, channelId });
    for (const who of [mona, pete, timo, nick, adam, olga]) {
      for (const whom of [nick, nora, otto, adam]) for (const channel of [closed, hidden, elsewhere, off, there, here, here]) await move(who, whom, channel);
      await get(olga, `/guilds/${id}/voice/states`);
    }
    // Moved twice, their app follows, or doesn't and hangs up where it was.
    for (const channel of [there, off]) await move(olga, nick, channel);
    await leave(nick, there);
    await leave(nick, here);
    await join(nora, here);
    for (const channel of [there, off]) await move(olga, nora, channel);
    await join(nora, off);
    await leave(nora, here);
    await post(olga, '/channels/move', { userId: adam.id, channelId: there }, { shaken: true });
    await get(olga, `/guilds/${id}/voice/states`);
  },
};

/** For minutes it is asked again and again to put them out of the room they were
 *  in: by itself, or it would never be quiet. */
const silent = (says: 'nothing' | 'not_found'): Story => ({
  name: `moving: LiveKit says ${says}`,
  async tell({ post, livekitSays, town: { olga, mona, channels } }) {
    livekitSays(says);
    await post(olga, '/channels/move', { userId: mona.id, channelId: channels.clubVoice });
    livekitSays('yes');
  },
});

export default [silent('nothing'), silent('not_found'), movers, doors] satisfies Story[];
