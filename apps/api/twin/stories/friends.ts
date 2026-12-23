import type { Story } from '../twin';
import type { Town } from '../world';

const asking = ({ olga, nick, nora, timo, otto, kid, mute, ban, lena, stan, family }: Town) =>
  [nick, nora, timo, otto, kid, family.unsaid, family.kim, family.alone, family.young, olga, stan, mute, ban, lena, null];

const asked = ({ olga, adam, mona, nick, nora, pete, timo, otto, bea, dan, kid, ban, bob, garden, family }: Town) =>
  [olga.id, adam.id, mona.id, nick.id, nora.id, pete.id, timo.id, otto.id, bea.id, dan.id, kid.id, ban.id, bob.id, family.unsaid.id, family.alone.id, garden];

const requests: Story = {
  name: 'friends: everyone asks everyone',
  async tell({ get, post, again, town }) {
    for (const who of asking(town)) {
      for (const targetId of asked(town)) await post(who, '/users/@me/relationships/friends', { targetId });
      again('friend-request');
      // Once more, and those who were asked first.
      for (const targetId of asked(town).slice(0, 5)) await post(who, '/users/@me/relationships/friends', { targetId });
      await get(who, '/users/@me/relationships');
    }
  },
};

const byName: Story = {
  name: 'friends: asking by name',
  more(world) {
    // From before names had to be small letters.
    world.person('Vera');
  },
  async tell({ get, post, again, town, world }) {
    const { olga, mona, nora, bea, dan, ban, otto, timo, mute } = town;
    const n = world.number;
    const names = [
      `vera_${n}`,
      `mona_${n}`, `@mona_${n}`, `  @MONA_${n} `, `@ mona_${n}`, `@@mona_${n}`, `dan_${n}`, `ban_${n}`, `olga_${n}`, 'nobody at all', '@', ' ', '%', `m_na_${n}`, `mona_${n}\u0000`, 'x'.repeat(64), 'x'.repeat(65),
      ` ${'x'.repeat(64)} `, `İ_${n}`, `MONA_${n}\u200b`,
    ];
    for (const username of names) await post(olga, '/users/@me/relationships/friends', { username });
    again('friend-request');
    await post(olga, '/users/@me/relationships/friends', { username: `nora_${n}`, targetId: bea.id });
    await post(olga, '/users/@me/relationships/friends', { username: `nora_${n}`, targetId: null });
    await post(olga, '/users/@me/relationships/friends', {});
    await post(olga, '/users/@me/relationships/friends', { username: `nora_${n}` });
    again('friend-request');
    await post(mute, '/users/@me/relationships/friends', { username: `timo_${n}` }, { shaken: true });
    await post(mute, '/users/@me/relationships/friends', { targetId: otto.id }, { shaken: true });
    for (const who of [olga, mona, nora, bea, dan, ban, otto, timo]) await get(who, '/users/@me/relationships');
  },
};

const answers: Story = {
  name: 'friends: everyone accepts, and thinks better of it',
  async tell({ get, post, put, delete: remove, again, town }) {
    const { nick, kid, pete, family, garden } = town;
    // Someone has to have asked.
    for (const from of [nick, pete]) {
      for (const targetId of asked(town)) await post(from, '/users/@me/relationships/friends', { targetId });
    }
    again('friend-request');
    for (const who of asking(town)) {
      for (const id of asked(town)) await put(who, `/users/@me/relationships/friends/${id}/accept`);
      await get(who, '/users/@me/relationships');
    }
    for (const who of asking(town)) {
      for (const id of asked(town)) await remove(who, `/users/@me/relationships/friends/${id}`);
      await get(who, '/users/@me/relationships');
    }
    await post(nick, '/users/@me/relationships/friends', { targetId: kid.id });
    await put(kid, `/users/@me/relationships/friends/${nick.id}/accept`, undefined, { shaken: true });
    await remove(kid, `/users/@me/relationships/friends/${nick.id}`, undefined, { shaken: true });
    for (const id of [family.unsaid.id, garden]) await put(nick, `/users/@me/relationships/friends/${id}/accept`, { any: 'thing' });
  },
};

const blocks: Story = {
  name: 'friends: everyone blocks everyone',
  async tell({ get, post, delete: remove, again, town }) {
    const { nick, nora, bea, otto, timo } = town;
    // Whoever isn't blocked stays what they are.
    for (const who of [nick, nora]) {
      for (const id of asked(town)) await remove(who, `/users/@me/relationships/blocks/${id}`);
      await get(who, '/users/@me/relationships');
    }
    for (const who of asking(town)) {
      for (const targetId of asked(town)) await post(who, '/users/@me/relationships/blocks', { targetId });
      await post(who, '/users/@me/relationships/blocks', { targetId: nick.id });
      await get(who, '/users/@me/relationships');
      await get(who, '/users/@me/channels');
    }
    for (const who of asking(town)) {
      for (const id of asked(town)) await remove(who, `/users/@me/relationships/friends/${id}`);
      for (const id of asked(town)) await remove(who, `/users/@me/relationships/blocks/${id}`);
      await get(who, '/users/@me/relationships');
    }
    again('friend-request');
    for (const [who, whom] of [[nick, nora], [nora, nick], [bea, otto], [otto, bea]] as const) await post(who, '/users/@me/relationships/friends', { targetId: whom.id });
    await post(timo, '/users/@me/relationships/blocks', { targetId: bea.id }, { shaken: true });
    await remove(timo, `/users/@me/relationships/blocks/${bea.id}`, undefined, { shaken: true });
  },
};

const often: Story = {
  name: 'friends: asking too often',
  async tell({ post, town }) {
    const { olga, mona } = town;
    for (let n = 0; n < 32; n++) await post(olga, '/users/@me/relationships/friends', n % 2 ? { targetId: mona.id } : { username: `nobody ${n}` });
  },
};

/** By itself: Node answers a bot on either side, and each program looks once a
 *  minute by its own clock whether somebody has earned a badge. */
const bot: Story = {
  name: 'friends: a bot that wants some',
  async tell({ get, post, put, delete: remove, again, town }) {
    const { bob } = town;
    for (const targetId of asked(town)) await post(bob, '/users/@me/relationships/friends', { targetId });
    again('friend-request');
    for (const id of asked(town)) await put(bob, `/users/@me/relationships/friends/${id}/accept`);
    for (const id of asked(town)) await remove(bob, `/users/@me/relationships/friends/${id}`);
    for (const targetId of asked(town)) await post(bob, '/users/@me/relationships/blocks', { targetId });
    await get(bob, '/users/@me/relationships');
    for (const id of asked(town)) await remove(bob, `/users/@me/relationships/blocks/${id}`);
  },
};

export default [requests, byName, answers, blocks, often, bot] satisfies Story[];
