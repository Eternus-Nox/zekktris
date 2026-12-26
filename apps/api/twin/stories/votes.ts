import type { Story } from '../twin';
import type { Person, Town, World } from '../world';

const HOUR = 3_600_000;

const people = ({ olga, mona, nick, nora, pete, timo, otto, bea, kid, stan, mute, hush, ban, lena, family }: Town) =>
  [olga, mona, nick, nora, pete, timo, otto, bea, kid, stan, mute, hush, family.kim, ban, lena, null];

/** Asks "What now?", with three things to choose from. */
function ask(world: World, channel: string, by: Person | null, more = {}, message = {}): string {
  const id = world.add('polls', { id: world.id(), message_id: world.message(channel, by, '', message), question: 'What now?', created_at: world.at(-HOUR), ...more }).id;
  for (const [position, text] of ['this', 'that', 'neither'].entries()) {
    world.add('poll_options', { id: world.id(), poll_id: id, text, position, created_at: world.at(-HOUR) });
  }
  return id;
}

/** Every poll there is, with where it is and what one can choose. */
const polls = (world: World) => {
  const [asked, options, messages] = ['polls', 'poll_options', 'messages'].map((table) => world.tables.get(table)!);
  return asked!.map(({ id, message_id }) => ({
    id: String(id),
    channel: String(messages!.find((one) => one.id === message_id)!.channel_id),
    options: options!.filter((one) => one.poll_id === id).map((one) => String(one.id)),
  }));
};

const manyPolls: Story['more'] = (world, { mona, nick, nora, otto, olga, dan, channels, thread, dms, hook }) => {
  const several = { multiple_choice: true };
  for (const channel of [channels.general, channels.club, channels.lobby, channels.link, channels.gone, channels.voice, thread]) ask(world, channel, mona);
  ask(world, channels.general, nick, { expires_at: world.at(-1000) });
  ask(world, channels.general, nick, { closed_at: world.at(-1000), ...several });
  ask(world, channels.general, nick, several, { deleted_at: world.at(-1000) });
  ask(world, channels.general, otto, several, { expires_at: world.at(-1000), expire_after_seconds: 60 });
  ask(world, channels.general, null);
  ask(world, channels.general, olga, {}, { webhook_id: hook });
  ask(world, dms.open, nick);
  ask(world, dms.group, nora, several);
  ask(world, dms.blocked, nora);
  ask(world, dms.silent, dan);
  ask(world, dms.child, nick, several);
};

const everywhere: Story = {
  name: 'votes: everyone in every poll',
  more: manyPolls,
  async tell({ get, post, delete: remove, again, world, town }) {
    for (const { id, channel, options } of polls(world)) {
      again('poll-vote');
      const vote = (n: number) => `/channels/${channel}/polls/${id}/options/${options[n]}/vote`;
      for (const [n, who] of people(town).entries()) {
        const { status } = await post(who, vote(n % 3));
        // Once more, something else, and then none of it.
        if (status === 204 && n % 2) await post(who, vote(n % 3));
        if (status === 204 && n % 3) await post(who, vote((n + 1) % 3));
        if (n % 4 !== 1) await remove(who, vote(n % 3));
      }
      await get(town.olga, `/channels/${channel}/messages?limit=20`);
    }
  },
};

/** By itself: Node answers a bot on either side, and each program looks once a
 *  minute by its own clock whether somebody has earned a badge. */
const bot: Story = {
  name: 'votes: a bot in every poll',
  more: manyPolls,
  async tell({ post, delete: remove, again, world, town: { bob } }) {
    for (const { id, channel, options } of polls(world)) {
      again('poll-vote');
      const [first, second] = options.map((option) => `/channels/${channel}/polls/${id}/options/${option}/vote`);
      for (const vote of [first!, first!, second!]) await post(bob, vote);
      for (const vote of [first!, second!, second!]) await remove(bob, vote);
    }
  },
};

const elsewhere: Story = {
  name: 'votes: anywhere but where the poll is',
  more(world, { mona, channels }) {
    ask(world, channels.general, mona);
    ask(world, channels.lobby, mona);
  },
  async tell({ post, delete: remove, again, world, town }) {
    const { mona, nick, timo, bea, stan, dms, channels, area, garden } = town;
    const [first, second, third] = polls(world) as [Asked, Asked, Asked];
    const places = [first.channel, channels.club, channels.lobby, channels.gone, area, dms.open, dms.shy, dms.group, garden, '0', '12345'].filter(Boolean);
    for (const who of [mona, nick, timo, bea, stan]) {
      for (const channel of places) {
        again('poll-vote');
        for (const [poll, option] of [[second.id, second.options[0]], [first.id, second.options[0]], [third.id, third.options[1]], [second.options[0], second.id], ['12345', '12345']]) {
          await post(who, `/channels/${channel}/polls/${poll}/options/${option}/vote`);
          await remove(who, `/channels/${channel}/polls/${poll}/options/${option}/vote`);
        }
      }
    }
    const vote = `/channels/${second.channel}/polls/${second.id}/options/${second.options[2]}/vote`;
    again('poll-vote');
    await post(nick, vote, undefined, { shaken: true });
    await post(nick, vote, { any: 'thing' });
    await remove(nick, vote, undefined, { shaken: true });
    for (const path of ['x', '-1', '1.5', '%31', '99999999999999999999', '']) {
      await post(nick, vote.replace(second.id, path));
      await remove(nick, vote.replace(second.options[2]!, path));
    }
  },
};
type Asked = ReturnType<typeof polls>[number];

const tooOften: Story = {
  name: 'votes: more than there is time for',
  more(world, { mona, channels }) {
    ask(world, channels.general, mona);
  },
  async tell({ get, post, delete: remove, world, town }) {
    const { mona, nick, nora } = town;
    const [{ id, channel, options }] = polls(world) as [Asked];
    const vote = (option: string | undefined) => `/channels/${channel}/polls/${id}/options/${option}/vote`;
    // Voting and taking it back count together, and so does what leads nowhere.
    for (let n = 0; n < 33; n++) await (n % 3 === 2 ? remove : post)(nick, vote(n % 5 ? options[n % 2] : '12345'));
    for (const unread of [vote('x'), vote(options[0])]) await remove(nick, unread);
    // Nobody else waits for that.
    await post(nora, vote(options[2]));
    await get(mona, `/channels/${channel}/messages?limit=5`);
  },
};

/** One vote short of a badge. */
const news: Story = {
  name: 'votes: a badge for whoever asked',
  more(world, town) {
    const { mona, nora, otto, nick, kid, timo, channels, everyone } = town;
    for (const [by, votes] of [[mona, 2], [nora, 4], [otto, 3], [nick, 2], [kid, 2], [timo, 1]] as const) {
      const poll = ask(world, channels.general, by, { multiple_choice: true });
      const { options } = polls(world).find(({ id }) => id === poll)!;
      const voters = everyone.filter((one) => one.id !== by.id && one.name !== 'olga' && one.name !== 'bea' && one.name !== 'bob');
      for (const [n, voter] of voters.slice(0, votes).entries()) {
        for (const option of options.slice(n % 2)) world.add('poll_votes', { poll_id: poll, option_id: option, user_id: voter.id, created_at: world.at(-HOUR) });
      }
      // Whoever asked and a bot don't count.
      for (const voter of [by, town.bob]) world.add('poll_votes', { poll_id: poll, option_id: options[0]!, user_id: voter.id, created_at: world.at(-HOUR) });
    }
  },
  async tell({ post, get, delete: remove, world, town }) {
    const { olga, bea } = town;
    for (const { id, channel, options } of polls(world)) {
      for (const who of [olga, bea]) await post(who, `/channels/${channel}/polls/${id}/options/${options[1]}/vote`);
      await remove(olga, `/channels/${channel}/polls/${id}/options/${options[1]}/vote`);
    }
    for (const who of [town.mona, town.nora, town.otto, town.nick, town.kid, town.timo]) await get(who, '/users/@me/achievements');
  },
};

export default [everywhere, bot, elsewhere, tooOften, news] satisfies Story[];
