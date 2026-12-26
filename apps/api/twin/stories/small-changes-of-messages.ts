import type { Story } from '../twin';
import type { Person, Town, World } from '../world';

/** All there is in a channel, the oldest first: also what is gone. */
const said = (world: World, channel: string) =>
  (world.tables.get('messages') ?? []).filter((row) => row.channel_id === channel).map((row) => row.id as string).sort();

const places = ({ channels, dms, thread, threads, area }: Town) => [...Object.values(channels), thread, ...Object.values(threads), area, ...Object.values(dms)];

const marks = (kind: string, of: (town: Town) => string[]): Story => ({
  name: `small changes: everyone reads ${kind}`,
  async tell({ post, town, world }) {
    for (const who of [...town.everyone, ...Object.values(town.family)]) {
      for (const channel of of(town)) {
        const all = said(world, channel);
        const mark = world.tables.get('read_states')!.find((row) => row.channel_id === channel && row.user_id === who.id)?.last_message_id as string | undefined;
        // Where they are, on, back, on to the end, and once more.
        for (const id of [...(mark ? [mark] : []), all[1], all[0], all.at(-1), all.at(-1), town.messages.poll]) await post(who, `/channels/${channel}/messages/${id ?? who.id}/ack`);
      }
    }
  },
});

/** Each reads a part, the others the rest: the time runs from the first one on. */
const timers: Story = {
  name: 'small changes: what disappears begins to when it is read',
  more(world) {
    const settings = new Set((world.tables.get('dm_settings') ?? []).map((row) => row.channel_id));
    for (const { id } of world.tables.get('channels')!.filter((row) => row.type === 'dm' || row.type === 'group_dm')) {
      const dm = id as string;
      const people = (world.tables.get('dm_recipients') ?? []).filter((row) => row.channel_id === dm).map((row) => ({ id: row.user_id }) as Person);
      for (const by of [...people, null, ...people]) {
        world.message(dm, by, 'a timed one', { expire_after_seconds: 30 });
        world.message(dm, by, 'an untimed one');
      }
      world.message(dm, null, 'timed, and deleted', { expire_after_seconds: 30, deleted_at: world.at(-1000) });
      // Without this nothing in a DM can have a time. One stays without.
      if (!settings.has(dm) && people.length > 1) world.add('dm_settings', { channel_id: dm, ttl_seconds_after_read: 30 });
    }
  },
  async tell({ get, post, town, world }) {
    const { nick, nora, bea, otto, kid, pam, timo, dms, family } = town;
    for (const [dm, readers] of [
      [dms.open, [nick, nora]], [dms.shy, [bea, nick]], [dms.group, [nora, nick, otto]], [dms.secret, [otto, nick]], [dms.alone, [nick]], [dms.childGroup, [kid, nick, nora]],
      [dms.home, [pam, kid]], [dms.kim, [family.kim, nick]], [dms.blocked, [timo, nora]], [dms.unsaid, [family.unsaid]],
    ] as Array<[string, Person[]]>) {
      const all = said(world, dm);
      for (const upTo of [all.at(-6), all.at(-6), all.at(-3), all.at(-1)]) {
        for (const reader of readers) await post(reader, `/channels/${dm}/messages/${upTo ?? all[0]}/ack`);
      }
      for (const reader of readers) await get(reader, `/channels/${dm}/messages`);
    }
  },
};

const marksShaken: Story = {
  name: 'small changes: read marks, with something wrong',
  async tell({ post, get, town, world }) {
    const { nick, channels, dms, garden, meadow, messages } = town;
    await post(nick, `/channels/${channels.general}/messages/${messages.poll}/ack`, undefined, { shaken: true });
    await post(nick, `/channels/${dms.open}/messages/${said(world, dms.open).at(-1)}/ack`, {}, { shaken: true });
    await post(nick, `/guilds/${meadow}/read`, undefined, { shaken: true });
    await post(nick, `/guilds/${garden}/read`, undefined, { shaken: true });
    await get(nick, '/users/@me/read-states');
  },
};

const servers: Story = {
  name: 'small changes: everyone has read all of a server',
  async tell({ get, post, town }) {
    const { garden, meadow, lost, channels } = town;
    for (const who of town.everyone) {
      for (const guild of [garden, meadow, lost, channels.general, garden]) await post(who, `/guilds/${guild}/read`);
      await get(who, '/users/@me/read-states');
    }
  },
};

const kept: Story = {
  name: 'small changes: everyone saves, and clears their mentions',
  async tell({ get, post, delete: remove, town, world }) {
    const { olga, nick, nora, kid, ban, bea, otto, mona, pete, messages, forwards, secret } = town;
    const all = [...Object.values(messages), ...Object.values(forwards), secret, nick.id, ...places(town).flatMap((place) => said(world, place).slice(-1))];
    for (const who of [olga, nora, kid, ban, bea, otto, null]) {
      for (const id of all) await post(who, `/users/@me/saved/${id}`);
      for (const id of all) await remove(who, `/users/@me/saved/${id}`);
      await get(who, '/users/@me/saved?limit=100');
    }
    await post(nora, `/users/@me/saved/${secret}`, undefined, { shaken: true });
    await remove(nora, `/users/@me/saved/${secret}`, undefined, { shaken: true });

    for (const who of [nick, mona, pete, bea, kid]) {
      for (const id of [messages.mentions, messages.hello, said(world, town.channels.busy)[1], said(world, town.channels.busy)[1]]) await remove(who, `/users/@me/mentions/${id}`);
      await get(who, '/users/@me/mentions');
    }
    await remove(nick, `/users/@me/mentions/${said(world, town.channels.busy)[2]}`, undefined, { shaken: true });
    for (const who of [bea, pete, nick, nick]) {
      await post(who, '/users/@me/mentions/clear');
      await get(who, '/users/@me/mentions');
      await get(who, '/users/@me/read-states');
    }
    await post(mona, '/users/@me/mentions/clear', undefined, { shaken: true });
  },
};

const later: Story = {
  name: 'small changes: everyone writes something for later',
  async tell({ get, post, delete: remove, town, world }) {
    const { nick, nora, olga, mona, mute, messages, channels, dms } = town;
    const at = (seconds: number) => world.at(Date.now() - world.now + seconds * 1000);
    for (const who of [...town.everyone, ...Object.values(town.family)]) {
      for (const channel of places(town)) await post(who, `/channels/${channel}/scheduled-messages`, { content: `for later by ${who.name}`, scheduledFor: at(3600) });
    }
    // What the apps encrypt, and what only looks like it.
    for (const [dm, who] of [[dms.secret, nick], [dms.child, nick], [dms.childAlone, town.kid], [dms.childGroup, nora], [dms.open, nora]] as const) {
      for (const content of ['zkE2EE/3:AAAA', 'zkE2EE/12:', 'zkE2EE/:AAAA', 'zkE2EE/3a:AAAA', 'zkE2EE/３:AAAA', 'zkE2EE/3', ' zkE2EE/3:AAAA', 'zke2ee/3:AAAA']) {
        await post(who, `/channels/${dm}/scheduled-messages`, { content, scheduledFor: at(3600) });
      }
    }
    const general = `/channels/${channels.general}/scheduled-messages`;
    for (const seconds of [-60, 0, 50, 70, 364 * 86_400, 366 * 86_400, 1e10]) await post(nora, general, { content: 'when', scheduledFor: at(seconds) });
    for (const scheduledFor of ['2027-01-01', '2027-01-01T00:00:00Z', '2027-01-01T00:00:00.1234567Z', '2027-01-01T00:00:00+01:00', '2027-02-29T00:00:00Z', '2027-06-30T24:00:00Z', '0000-01-01T00:00:00Z', '9999-12-31T23:59:59Z', '']) {
      await post(nora, general, { content: 'when', scheduledFor });
    }
    for (const content of ['', ' ', 'x', 'x'.repeat(4000), 'x'.repeat(4001), '🌷'.repeat(4000), '\u0000', 'a\nb', '<@1>']) await post(nora, general, { content, scheduledFor: at(3600) });
    for (const replyToMessageId of [null, messages.hello, messages.removed, '0', '1', 5]) await post(nora, general, { content: 'to you', scheduledFor: at(3600), replyToMessageId });
    await post(nora, `/channels/${dms.open}/scheduled-messages`, { content: 'to you', scheduledFor: at(3600), replyToMessageId: messages.hello }, { shaken: true });
    await get(nora, '/users/@me/scheduled-messages');
    await post(mute, general, { content: '', scheduledFor: at(3600) });

    // Up to a hundred that wait.
    for (let n = 0; n < 64; n++) await post(nick, general, { content: `one more ${n}`, scheduledFor: at(7200 + n) });
    const { json } = await get(nick, '/users/@me/scheduled-messages');
    const [first, second] = (json as { items: Array<{ id: string }> }).items;
    for (const who of [nora, nick, nick]) await remove(who, `/users/@me/scheduled-messages/${first!.id}`);
    await remove(nick, `/users/@me/scheduled-messages/${second!.id}`, undefined, { shaken: true });
    for (const who of [nick, olga, mona]) await post(who, general, { content: 'again', scheduledFor: at(7200) });
    await get(nick, '/users/@me/scheduled-messages');
  },
};

export default [
  marks('in channels', ({ channels }) => Object.values(channels)),
  marks('in threads', ({ thread, threads, area }) => [thread, ...Object.values(threads), area]),
  marks('in conversations', ({ dms }) => Object.values(dms)),
  timers, marksShaken, servers, kept, later,
] satisfies Story[];
