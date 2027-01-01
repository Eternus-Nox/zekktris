import type { Json } from '../json';
import type { Story } from '../twin';
import type { Person, Town } from '../world';

/** Those who may the least go first: what they are refused is still there for the rest. */
const everyone = (town: Town) => [...town.everyone, ...Object.values(town.family)].toReversed();

/** Nobody can see some of these, or not what is in them. */
export const NAMES: Json[] = [
  'Rosie', '  Rosie  ', 'é "x" \\', '🌷 tulip', '👨‍👩‍👧', '🏴󠁧󠁢󠁥󠁮󠁧󠁿', '🏴󠁧󠁢 x', '', ' ', '\u200b', '\u200b\u200d', 'a\u200bb', 'a\u202eb', 'می‌خواهم', 'ന്‍', 'a\nb', '\ta\t', 'a\u2028b', 'x\u0000y', '\ud83c', 'a\u0301\u0302',
  'x'.repeat(32), 'x'.repeat(33), '🌷'.repeat(32), '🌷'.repeat(33), `${' '.repeat(40)}x`, `${'\u200b'.repeat(990)}x`, 'x'.repeat(1025), 'ǆur', 'ßa', 'ﬁ', 'weeds', 'WEEDS', 'some weeds here', 'seaweeds', 'we\u00adeds', 'ｗｅｅｄｓ', '𝐰𝐞𝐞𝐝𝐬', 'weeds_', '(weeds)', 'nettle', 5, null, ['x'],
];

const bar: Story = {
  name: 'small changes: everyone arranges their servers',
  async tell({ get, patch, town }) {
    const { garden, meadow, lost, nick, olga, nora } = town;
    const all = [lost, garden, garden, '7', `0${meadow}`, meadow, garden];
    for (const who of everyone(town)) {
      await patch(who, '/users/@me/guild-order', { guildIds: all });
      await patch(who, '/users/@me/guild-folders', { folders: [{ id: 'fldr_home', name: ' Home ', guildIds: all }] });
      await get(who, '/users/@me');
    }
    const folder = (id: string, more: { [key: string]: Json } = {}): Json => ({ id: `fldr_${id}`, name: id, color: null, guildIds: [garden], ...more });
    for (const folders of [
      [], [folder('one1'), folder('two2', { guildIds: [garden, meadow] })], [folder('none', { guildIds: [] }), folder('none', { guildIds: [meadow] }), folder('more')],
      [folder('blank', { name: '  ' }), folder('blank'), folder('last', { guildIds: ['1', lost, meadow] })], [folder('abc')], [folder('abcd')], [folder('x'.repeat(40))], [folder('x'.repeat(41))], [folder('a b c')], [folder('_-_-')],
      [folder('long', { name: 'x'.repeat(40) })], [folder('long', { name: 'x'.repeat(41) })], [folder('long', { name: '🌷'.repeat(40) })], [folder('empty', { name: '' })],
      ...['#aabbcc', '#AABB09', '#abc', 'aabbcc', '#gggggg', '#aabbccd', '', 5].map((color) => [folder('color', { color })]), [{ id: 'fldr_plain', name: 'x', guildIds: [meadow] }],
      [folder('extra', { extra: 1 })], [folder('padded', { guildIds: [`0${garden}`, meadow] })], Array.from({ length: 50 }, (_, n) => folder(`many${n}`)), Array.from({ length: 51 }, (_, n) => folder(`many${n}`)), [folder('full', { guildIds: Array(500).fill(garden) })], [folder('full', { guildIds: Array(501).fill(garden) })],
    ]) await patch(nick, '/users/@me/guild-folders', { folders: folders as Json });
    for (const guildIds of [[], [`0${garden}`, meadow], [meadow, garden], Array(500).fill(meadow), Array(501).fill('x'), ['x', garden, ''], [garden, 5]]) await patch(olga, '/users/@me/guild-order', { guildIds });
    await patch(nora, '/users/@me/guild-order', { guildIds: [garden] }, { shaken: true });
    await patch(nora, '/users/@me/guild-folders', { folders: [{ id: 'fldr_home', name: 'Home', color: '#aabbcc', guildIds: [garden, meadow] }] }, { shaken: true });
    for (const who of [nick, olga, nora]) await get(who, '/users/@me');
  },
};

const settings: Story = {
  name: 'small changes: everyone sets things up',
  async tell({ get, patch, put, town }) {
    const { garden, meadow, lost, nick, nora, bea, channels, dms } = town;
    const all = '/users/@me/notification-settings';
    for (const [n, who] of everyone(town).entries()) {
      const level = ['all', 'mentions', 'nothing', null][n % 4]!;
      for (const [targetType, targetId] of [['guild', garden], ['channel', channels.general], ['channel', dms.open], ['guild', '7']] as const) await put(who, all, { targetType, targetId, level });
      await patch(who, '/users/@me/voice-prefs', { voicePrefs: { gain: n / 4, muted: [who.id] } });
      await get(who, '/users/@me/voice-prefs');
      await get(who, all);
    }
    for (const level of ['all', 'nothing', 'nothing', null, null, 'mentions']) {
      for (const [targetType, targetId] of [['guild', garden], ['guild', channels.general], ['channel', garden], ['channel', channels.general], ['guild', meadow], ['guild', lost]] as const) await put(nick, all, { targetType, targetId, level });
      await get(nick, all);
    }
    // As long as it may be, by JavaScript's measure, and a little longer.
    const long = (text: string) => ({ a: text.repeat(Math.floor((32_768 - 8) / text.length)) });
    for (const voicePrefs of [
      {}, { a: null, 'é "': { b: [1, 1.5, -0, 1e21, 1e-7, 123456789012345680000, 0.1] } }, { 2: 'b', 1: 'a', x: 1, 0: 0 }, { a: { __proto__: null, x: 1 } }, long('x'), { ...long('x'), b: 1 }, long('🌷'), { a: long('🌷').a + '🌷' }, long('"'), long('\u0007'), [], null, 'x',
    ] as Json[]) {
      await patch(bea, '/users/@me/voice-prefs', { voicePrefs });
      await get(bea, '/users/@me/voice-prefs');
    }
    await patch(nora, '/users/@me/voice-prefs', { voicePrefs: { a: 1, b: { c: ['x'] } } }, { shaken: true });
    await get(nora, '/users/@me/voice-prefs');
    await put(nora, all, { targetType: 'guild', targetId: garden, level: 'nothing' }, { shaken: true });
    await get(nora, all);
  },
};

const nicknames: Story = {
  name: 'small changes: everyone gives nicknames',
  alone: 'each program looks at the list of words a few times a minute, unless it has changed it itself',
  async tell({ get, post, put, delete: remove, patch, town }) {
    const { olga, nick, nora, otto, stan, dan, dms } = town;
    for (const [word, severity] of [['weeds', 'blocked'], ['nettle', 'watch']] as const) await post(stan, '/admin/security/words', { word, severity });
    const of = (who: { id: string }) => `/users/@me/dm-nicknames/${who.id}`;
    const all = everyone(town);
    for (const [n, who] of all.entries()) {
      for (const other of [who, all[(n + 1) % all.length]!, nora, dan, { id: '7' }, { id: dms.open }]) await put(who, of(other), { nickname: `N${n}` });
      if (n % 2) await remove(who, of(nora));
      await get(who, '/users/@me/dm-nicknames');
    }
    for (const nickname of NAMES) await put(nick, of(otto), { nickname });
    await put(nick, of(nick), { nickname: '' });
    await get(nick, '/users/@me/dm-nicknames');
    await patch(stan, '/admin/security/config', { wordFilterEnabled: false });
    for (const nickname of ['weeds', 'nettle']) await put(nick, of(otto), { nickname });
    await patch(stan, '/admin/security/config', { wordFilterEnabled: true });
    for (const nickname of ['weeds', 'nettle']) await put(nick, of(otto), { nickname });
    for (const word of ['weeds', 'nettle']) await remove(stan, `/admin/security/words/${word}`);
    for (const nickname of ['weeds', 'nettle']) await put(nick, of(otto), { nickname });
    await put(olga, of(nick), { nickname: 'Nicky' }, { shaken: true });
    await remove(olga, of(nick), undefined, { shaken: true });
    await remove(olga, of(nick));
    await get(olga, '/users/@me/dm-nicknames');
  },
};

const bots: Story = {
  name: 'small changes: everyone makes bots',
  async tell({ get, post, put, patch, delete: remove, town, world }) {
    const { olga, nick, nora, mona, bots, garden, meadow } = town;
    const mine = '/users/@me/bots';
    const as = (token: string): Person => ({ ...olga, name: 'the new bot', token: `Bot ${token}` });
    for (const [n, who] of everyone(town).entries()) {
      const made = await post(who, mine, { username: ` Bot${n}_${world.number} `, displayName: `bot ${n}` });
      await get(who, mine);
      for (const bot of [bots[n % bots.length]!, bots[0]!]) {
        await patch(who, `${mine}/${bot.id}`, { displayName: 'mine' });
        await post(who, `${mine}/${bot.id}/commands`, { name: `by${n}`, description: 'd' });
        await post(who, `${mine}/${bot.id}/token`);
      }
      const { bot, token } = (made.json ?? {}) as { bot?: { id: string }; token?: string };
      if (!bot || !token) continue;
      await get(as(token), '/users/@me');
      const { token: next } = (await post(who, `${mine}/${bot.id}/token`)).json as { token: string };
      for (const each of [token, next]) await get(as(each), '/users/@me');
      await remove(n % 2 ? who : nora, `${mine}/${bot.id}`);
      await get(as(next), '/users/@me');
    }

    // How it is called, and how many there can be.
    for (const username of [`nick_${world.number}`, `NICK_${world.number}`, 'a', 'x'.repeat(32), 'x'.repeat(33), 'a.b', 'a..b', '.', 'a b', 'a-b', 'é', 'admin', '', 5]) await post(mona, mine, { username, displayName: 'Bot' });
    for (const [n, displayName] of NAMES.entries()) await post(n % 2 ? olga : mona, mine, { username: `name${n}_${world.number}`, displayName });
    await get(mona, mine);
    for (const username of ['weeds', `weeds_${world.number}`]) await post(olga, mine, { username, displayName: 'Bot' });
    await post(nora, mine, { username: `shaken_${world.number}`, displayName: 'Shaken' }, { shaken: true });

    const { bot } = (await post(nick, mine, { username: `well_${world.number}`, displayName: 'Well' })).json as { bot: { id: string } };
    const its = `${mine}/${bot.id}`;
    for (const change of [
      {}, { bio: 'I \u202e am\u200b a "bot"\n' }, { bio: null }, { bio: 'x'.repeat(200) }, { bio: 'x'.repeat(201) }, { bio: `${'x'.repeat(200)}\u200b` }, { avatarUrl: '/cdn/1/a.png' }, { avatarUrl: 'https://example.test/a.png' }, { avatarUrl: null }, { avatarUrl: `/cdn/${'x'.repeat(2044)}` }, { avatarUrl: '/cdn' }, { avatarUrl: '' },
      { displayName: 'all', bio: 'b', avatarUrl: '/cdn/2/b.png' }, { username: 'other', id: '7' }, { displayName: null }, ...NAMES.slice(0, 20).map((displayName) => ({ displayName })),
    ] as Json[]) await patch(nick, its, change);
    await patch(nick, its, { displayName: 'All', bio: 'b', avatarUrl: '/cdn/2/b.png' }, { shaken: true });
    await get(nick, mine);

    const commands = `${its}/commands`;
    for (const name of [' Play ', 'play', 'PLAY', 'a_b-c', 'a b', 'é', 'İ', 'K', '', ' ', 'x'.repeat(32), 'x'.repeat(33), `  ${'x'.repeat(32)}  `, 5]) {
      for (const guildId of [garden, undefined]) await post(nick, commands, { name, description: ' Plays "it" ', ...(guildId ? { guildId } : {}) });
    }
    for (const description of ['', ' ', 'x'.repeat(200), 'x'.repeat(201), '🌷'.repeat(100), '🌷'.repeat(101), '🌷'.repeat(200), 'a\nb']) await post(nick, commands, { name: `d${String(description).length}`, description, guildId: meadow });
    for (const guildId of ['0', '7', town.lost, nick.id, null, 'x']) await post(nick, commands, { name: 'where', description: 'd', guildId });
    await post(nick, commands, { name: 'shaken', description: 'd', guildId: garden }, { shaken: true });
    const { commands: known } = (await get(nick, commands)).json as { commands: Array<{ id: string }> };
    for (let n = known.length; n < 51; n++) await post(nick, commands, { name: `n${n}`, description: 'd' });
    for (const who of [olga, nick, nick]) await remove(who, `${commands}/${known[0]!.id}`);
    // By the command alone, whatever bot the path says.
    await remove(nick, `${mine}/7/commands/${known[1]!.id}`);
    await remove(nick, `${mine}/${bots[0]!.id}/commands/${known[2]!.id}`);
    for (const row of world.tables.get('bot_commands')!) await remove(olga, `${commands}/${row.id}`);
    await remove(nick, `${commands}/${known[3]!.id}`, undefined, { shaken: true });
    await get(nick, commands);
    await get(nick, `/guilds/${garden}/commands`);
    await post(nick, `${its}/token`, undefined, { shaken: true });
    await put(nick, `${its}/event-config`, { url: null });

    for (let n = 0; n < 26; n++) await post(town.adam, mine, { username: `many${n}_${world.number}`, displayName: 'Many' });
    await post(olga, `/guilds/${garden}/transfer`, { newOwnerId: bots[0]!.id });
    for (const { id } of bots) await remove(olga, `${mine}/${id}`);
    await remove(nick, its, undefined, { shaken: true });
    for (const { id } of [bot, nick, { id: garden }]) await remove(nick, `${mine}/${id}`);
    for (const who of [olga, nick]) await get(who, mine);
  },
};

export default [bar, settings, nicknames, bots] satisfies Story[];
