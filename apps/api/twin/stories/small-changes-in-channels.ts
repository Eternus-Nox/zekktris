import type { Json } from '../json';
import type { Story } from '../twin';
import type { Person, Town, World } from '../world';

export const said = (world: World, channel: string) =>
  (world.tables.get('messages') ?? []).filter((row) => row.channel_id === channel).map((row) => row.id as string).sort();

const inServer = ({ channels, thread, threads, area }: Town) => [...Object.values(channels), thread, ...Object.values(threads), area];
export const places = (town: Town) => [...inServer(town), ...Object.values(town.dms)];
/** Those who may the least go first: what they are refused is still there for the rest. */
const everyone = (town: Town) => [...town.everyone, ...Object.values(town.family)].toReversed();

export const EMOJI = ['👍', 'é', 'z', '👍👍', 'x'.repeat(64), 'x'.repeat(65), `é${'x'.repeat(62)}`, `é${'x'.repeat(63)}`, 'é'.repeat(40), '%', 'a/b', '.', '..', '%2e%2e', ' ', '+', '\u0000', ':wave:12', 'a?b', 'a;b', '1.5'];

/** What was written a moment ago can be taken back. */
function justNow(world: World, channel: string, by: Person | null, more: { [column: string]: Json } = {}): string {
  return world.message(channel, by, 'a slip', { created_at: world.at(Date.now() - world.now), ...more });
}

const typing: Story = {
  name: 'small changes: everyone types everywhere',
  async tell({ post, again, town }) {
    for (const who of everyone(town)) {
      for (const channel of places(town)) await post(who, `/channels/${channel}/typing`);
      again('typing'); // It counts for ten seconds only, and they'd be over in the middle of another request.
    }
    await post(town.nora, `/channels/${town.channels.general}/typing`, undefined, { shaken: true });
    await post(town.nora, `/channels/${town.dms.open}/typing`, {}, { shaken: true });
    again('typing');
    for (let n = 0; n < 12; n++) await post(town.nick, `/channels/${town.channels.general}/typing`);
    again('typing');
  },
};

const deleting: Story = {
  name: 'small changes: everyone deletes what others said',
  async tell({ delete: remove, town, world }) {
    for (const [n, who] of everyone(town).entries()) {
      for (const channel of places(town)) {
        const all = said(world, channel);
        if (all.length) await remove(who, `/channels/${channel}/messages/${all[n % all.length]}`);
      }
    }
  },
};

const slips: Story = {
  name: 'small changes: everyone takes back what they just said',
  more(world) {
    // Everyone in every channel, and in their DMs.
    const people = world.tables.get('users')!.filter((row) => !String(row.username).startsWith('guest')).map((row) => ({ id: row.id }) as Person);
    const members = new Set(world.tables.get('dm_recipients')!.map((row) => `${row.channel_id} ${row.user_id}`));
    for (const { id, guild_id } of world.tables.get('channels')!.filter((row) => row.type !== 'public_thread' || row.name === 'a thread')) {
      for (const by of people) if (guild_id || members.has(`${id} ${by.id}`)) justNow(world, id as string, by);
    }
  },
  async tell({ get, delete: remove, town, world }) {
    const { olga, nick, mona, nora, bea, channels, dms } = town;
    const own = (channel: string, who: Person) => (world.tables.get('messages') ?? []).filter((row) => row.channel_id === channel && row.author_id === who.id).map((row) => row.id as string).sort().at(-1)!;
    for (const who of everyone(town)) {
      for (const channel of places(town).filter((place) => own(place, who) && !Object.values(town.threads).includes(place))) await remove(who, `/channels/${channel}/messages/${own(channel, who)}`);
    }
    // The last one of a channel, and again the last one.
    for (const channel of [channels.busy, channels.general, channels.fresh, channels.club]) {
      const all = said(world, channel).toReversed();
      for (const id of all.slice(0, 80)) await remove(olga, `/channels/${channel}/messages/${id}`);
      await get(mona, `/channels/${channel}`);
    }
    for (const [who, dm] of [[nick, dms.shy], [nora, dms.open], [bea, dms.shy]] as const) await get(who, `/channels/${dm}/messages`);
  },
};

const KINDS = ['default', 'reply', 'system_join', 'system_pin', 'system_pet', 'system_disappearing', 'system_call'];

const odd: Story = {
  name: 'small changes: messages that stay, and wrong ways to delete one',
  more(world) {
    for (const { id, name, type } of world.tables.get('channels')!) {
      if (type !== 'dm' && name !== 'general') continue;
      const people = type === 'dm' ? world.tables.get('dm_recipients')!.filter((row) => row.channel_id === id).map((row) => row.user_id) : [world.tables.get('users')!.find((row) => String(row.username).startsWith('nora'))!.id];
      for (const kind of KINDS) for (const by of [...people, null]) justNow(world, id as string, by === null ? null : ({ id: by } as Person), { type: kind });
    }
  },
  async tell({ get, delete: remove, town, world }) {
    const { olga, nick, nora, bea, channels, dms } = town;
    const fresh = world.tables.get('messages')!.filter((row) => row.content === 'a slip');
    for (const who of [nick, nora, bea, olga]) for (const { id, channel_id } of fresh) await remove(who, `/channels/${channel_id}/messages/${id}`);
    for (const dm of Object.values(dms)) {
      for (const id of said(world, dm)) for (const who of [nick, nora]) await remove(who, `/channels/${dm}/messages/${id}`);
    }
    await remove(olga, `/channels/${channels.general}/messages/${town.messages.hello}`, undefined, { shaken: true });
    await remove(olga, `/channels/${channels.general}/messages/${town.messages.poll}`, {}, { shaken: true });
    await get(olga, `/channels/${channels.general}/messages`);
  },
};

const pins: Story = {
  name: 'small changes: everyone pins and unpins',
  async tell({ get, put, delete: remove, town, world }) {
    const { olga, mona, nick, channels, messages, forwards } = town;
    for (const [n, who] of everyone(town).entries()) {
      for (const channel of places(town)) {
        const all = said(world, channel);
        if (!all.length) continue;
        const id = all[n % all.length];
        await put(who, `/channels/${channel}/pins/${id}`);
        if (n % 3) await remove(who, `/channels/${channel}/pins/${id}`);
      }
    }
    for (const id of [...Object.values(messages), ...Object.values(forwards)]) for (const who of [olga, mona]) await put(who, `/channels/${channels.general}/pins/${id}`);
    await get(nick, `/channels/${channels.general}/pins`);
    for (const id of [...Object.values(messages), ...Object.values(forwards)]) await remove(mona, `/channels/${channels.general}/pins/${id}`);
    await put(mona, `/channels/${channels.general}/pins/${messages.poll}`, undefined, { shaken: true });
    await remove(mona, `/channels/${channels.general}/pins/${messages.poll}`, undefined, { shaken: true });
  },
};

const reactions: Story = {
  name: 'small changes: everyone takes reactions of others away',
  async tell({ get, delete: remove, town, world, alone }) {
    const { olga, mona, nick, nora, channels, messages, secret } = town;
    const up = encodeURIComponent('👍');
    for (const [n, who] of everyone(town).entries()) {
      for (const [m, channel] of places(town).entries()) {
        const path = `/channels/${channel}/messages/${said(world, channel).at(-1) ?? messages.hello}/reactions`;
        await remove(who, [`${path}/${up}/${nora.id}`, `${path}/${up}`, path][(n + m) % 3]!);
      }
    }
    const of = (message: string, channel = channels.general) => `/channels/${channel}/messages/${message}/reactions`;
    for (const what of [`${of(messages.liked)}/${up}/${nora.id}`, `${of(messages.liked)}/${up}/${nora.id}`, `${of(messages.liked)}/${up}/${messages.liked}`, `${of(messages.liked)}/%C3%A9/${nora.id}`, `${of(messages.liked)}/%C3%A9`, of(messages.liked)]) {
      await remove(mona, what);
      await get(nick, `/channels/${channels.general}/messages/${messages.liked}`);
    }
    for (const id of [messages.removed, messages.expired, messages.expiring, secret, nick.id]) for (const what of [`${of(id)}/a/${nick.id}`, `${of(id)}/a`, of(id)]) await remove(olga, what);
    for (const emoji of EMOJI) {
      for (const written of new Set([encodeURIComponent(emoji), encodeURIComponent(encodeURIComponent(emoji)), encodeURI(emoji)])) {
        // For Node a dot is a step, which leads to all those with a number for an emoji.
        if (!alone || written !== '.') await remove(mona, `${of(messages.hello)}/${written}/${mona.id}`);
        await remove(mona, `${of(messages.hello)}/${written}`);
      }
    }
    await remove(mona, `${of(messages.hello)}/z/${town.adam.id}`, undefined, { shaken: true });
    await remove(mona, `${of(messages.hello)}/a`, undefined, { shaken: true });
    await remove(mona, of(messages.poll), undefined, { shaken: true });
  },
};

const polls: Story = {
  name: 'small changes: everyone ends polls',
  more(world) {
    const messages = world.tables.get('messages')!;
    const of = new Set(world.tables.get('polls')!.map((row) => row.message_id));
    for (const { id } of world.tables.get('channels')!) {
      const last = messages.filter((row) => row.channel_id === id).at(0);
      for (const row of [last, ...(last ? [justNow(world, id as string, null), justNow(world, id as string, null, { deleted_at: world.at(0) }), justNow(world, id as string, null, { expires_at: world.at(-1000) })].map((message) => ({ id: message })) : [])]) {
        if (!row || of.has(row.id)) continue;
        const poll = world.add('polls', { id: world.id(), message_id: row.id, question: 'Now?', multiple_choice: false, closed_at: null }).id;
        world.add('poll_options', { id: world.id(), poll_id: poll, text: 'yes', position: 0 });
      }
    }
    const [general, nick] = [world.tables.get('channels')!.find((row) => row.name === 'general')!, world.tables.get('users')!.find((row) => String(row.username).startsWith('nick'))!];
    world.add('polls', { id: world.id(), message_id: justNow(world, general.id as string, { id: nick.id } as Person), question: 'Mine?', multiple_choice: false, closed_at: null });
  },
  async tell({ get, post, town, world }) {
    const { nick, mona, pete, channels, messages } = town;
    const all = world.tables.get('polls')!.map((row) => row.id as string);
    // Nick's own, who may do nothing else there.
    for (const who of [pete, nick]) await post(who, `/channels/${channels.general}/polls/${all.at(-1)}/end`);
    for (const [n, who] of everyone(town).entries()) {
      for (const [m, poll] of all.entries()) if (m % 4 === n % 4 || who === mona) await post(who, `/channels/${m % 7 ? channels.general : who.id}/polls/${poll}/end`);
      await post(who, `/channels/${channels.general}/polls/${messages.poll}/end`);
      await post(who, `/channels/${channels.general}/polls/${town.poll}/end`);
    }
    await get(nick, `/channels/${channels.general}/messages/${messages.poll}`);
    await post(mona, `/channels/${channels.general}/polls/${town.poll}/end`, undefined, { shaken: true });
  },
};

export default [typing, deleting, slips, odd, pins, reactions, polls] satisfies Story[];
