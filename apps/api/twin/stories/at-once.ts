import type { Json } from '../json';
import type { Story } from '../twin';
import type { Person } from '../world';
import { calls } from './closing';
import { friends } from './rings';
import { haveCalled } from './voice';

const SECOND = 1000;
const NAMES = ['rings', 'rung', 'talks', 'alone', 'left'] as const;
let pairs: ReturnType<typeof friends<(typeof NAMES)[number]>>;

/** Somebody has the app open on several devices, and a tap that seems to be
 *  lost is sent again. What is to happen once happens once. */
const ending: Story = {
  name: 'at once: a call ends on several devices',
  more(world) {
    pairs = friends(world, NAMES);
    const { rings, rung, talks, alone, left } = pairs;
    for (const { a, dm } of [rings, rung]) calls(world, dm, { started: -20 * SECOND, by: a });
    for (const { a, dm } of [talks, alone]) calls(world, dm, { started: -20 * SECOND, answered: -10 * SECOND, by: a });
    const seats = [[rings.a, rings], [rung.a, rung], [talks.a, talks], [talks.b, talks], [alone.b, alone], [left.a, left]] as const;
    for (const [who, { dm }] of seats) world.talks(who, dm, { joined_at: world.at(-20 * SECOND) });
    haveCalled(world);
  },
  async tell({ atOnce, get }) {
    const { rings, rung, talks, alone, left } = pairs;
    const leave = (who: Person, dm: string) => atOnce(4, who, 'DELETE', `/channels/${dm}/voice`);
    await leave(rings.a, rings.dm);
    await atOnce(4, rung.b, 'POST', `/channels/${rung.dm}/voice/decline`);
    for (const who of [talks.a, talks.b]) await leave(who, talks.dm);
    await leave(alone.b, alone.dm);
    await leave(left.a, left.dm);
    for (const { a, dm } of Object.values(pairs)) await get(a, `/channels/${dm}/messages`);
  },
};

const taps: Story = {
  name: 'at once: the same tap several times',
  more(world, { garden, channels, roles, olga }) {
    haveCalled(world);
    const menu = world.message(channels.general, olga, 'tap for a role');
    world.add('reaction_roles', { message_id: menu, emoji: 'club', guild_id: garden, channel_id: channels.general, role_id: roles.club, created_at: world.at(-SECOND) });
  },
  async tell({ atOnce, world, town }) {
    const { nick, nora, otto, kid, olga, channels, dms, messages } = town;
    const menu = String(world.tables.get('messages')!.find((one) => one.content === 'tap for a role')!.id);
    const thrice = (who: Person, method: string, path: string, body?: Json) => atOnce(3, who, method, path, body);
    for (const [message, emoji] of [[messages.hello, 'a'], [menu, 'club']]) {
      for (const method of ['PUT', 'DELETE']) await thrice(kid, method, `/channels/${channels.general}/messages/${message}/reactions/${emoji}/@me`);
    }
    const stage = `/channels/${channels.stage}/stage`;
    for (const who of [olga, nora]) await thrice(who, 'POST', `${stage}/join`);
    for (const method of ['POST', 'DELETE', 'POST']) await thrice(nora, method, `${stage}/hand`);
    for (const isSpeaker of [true, false]) await thrice(olga, 'POST', `${stage}/speakers`, { userId: nora.id, isSpeaker });
    await thrice(olga, 'PATCH', `${stage}/topic`, { topic: 'About' });
    await thrice(nora, 'POST', `${stage}/leave`);
    await thrice(nick, 'POST', `/channels/${channels.voice}/voice/state`, { selfMute: true });
    await thrice(nick, 'DELETE', `/users/@me/channels/${dms.open}`);
    await thrice(otto, 'DELETE', `/users/@me/channels/${dms.group}`);
  },
};

export default [ending, taps] satisfies Story[];
