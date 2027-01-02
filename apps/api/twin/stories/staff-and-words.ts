/** What the log of an instance says, and what those who run it set for everyone: words that nobody may write, and how fast people may. */
import { BLOCKED_WORDS_PRESET, WATCH_WORDS_PRESET } from '../../src/data/bannedWordsPreset';
import type { Json } from '../json';
import type { Row } from '../side';
import type { Story, Twin } from '../twin';
import type { Person, World } from '../world';

const HOUR = 3_600_000;
const LOG = '/admin/security/events';
const WORDS = '/admin/security/words';
const PRESET = `${WORDS}/preset`;
const SETTINGS = '/admin/security/config';

const ROUTES: Array<[method: string, path: string, body?: Json]> = [
  ['GET', LOG], ['GET', WORDS], ['POST', WORDS, { word: 'slug' }], ['DELETE', `${WORDS}/slug`], ['GET', PRESET], ['POST', PRESET], ['GET', SETTINGS], ['PATCH', SETTINGS, { spamMaxMessages: 9 }],
];

/** Somebody else who may do all this. */
const others = new WeakMap<World, Person>();
const another = (world: World): void => void others.set(world, world.person('sue', { is_admin: true }));

/** One half of a change, then what happens meanwhile, and the other half. */
export async function slowly(twin: Twin, who: Person, method: string, path: string, body: Json, happens: string): Promise<void> {
  const raw = Buffer.from(JSON.stringify(body));
  const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const parts = async function* () {
    yield raw.subarray(0, 9);
    await pause(1500);
    yield raw.subarray(9);
  };
  const sent = twin.call(who, method, path, undefined, { headers: { 'content-type': 'application/json' }, upload: { length: raw.length, parts } });
  await Promise.all([sent, pause(700).then(() => twin.change(happens))]);
}

const gate: Story = {
  name: 'staff and words: who gets in',
  more: another,
  async tell(twin) {
    const { nick, ban, lena, moda, stan } = twin.town;
    for (const [method, path, body] of ROUTES) for (const who of [null, nick, ban, lena, moda]) await twin.call(who, method, path, body);
    for (const path of [LOG, WORDS, PRESET, SETTINGS, `${WORDS}/slug`]) for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) await twin.call(moda, method, path, {});
    await twin.get(stan, '/admin/security');
    // They are an admin when they begin.
    const sue = others.get(twin.world)!;
    for (const [rights, word, spamCooldownSeconds] of [
      ['is_admin = true', 'late', 601], ['is_admin = false, is_moderator = true', 'later', 602],
      // Nobody could set these: which of the two they are told.
      ['is_admin = false, is_moderator = false', ' ', 0],
    ] as const) {
      const happens = `UPDATE users SET ${rights} WHERE id = ${sue.id}`;
      await slowly(twin, sue, 'POST', WORDS, { word }, happens);
      await twin.change(`UPDATE users SET is_admin = true WHERE id = ${sue.id}`);
      await slowly(twin, sue, 'PATCH', SETTINGS, { spamCooldownSeconds }, happens);
      await twin.change(`UPDATE users SET is_admin = true WHERE id = ${sue.id}`);
    }
    await twin.patch(stan, SETTINGS, { spamCooldownSeconds: 600 });
    await twin.delete(stan, `${WORDS}/late`);
  },
};

const KINDS = ['spam_limited', 'banned_word', 'watch_word', 'staff_ban', 'staff_observe', 'staffing', 'refresh_replay_repeated', 'user_self_delete'];

const log: Story = {
  name: 'staff and words: what the log says',
  more(world, { garden, lost, channels, nick, nora, dan, stan, moda }) {
    const line = (kind: string, more: Row = {}) => world.add('security_events', { id: world.id(), kind, detail: `${kind} "x"\n🌷`, created_at: world.at(-HOUR), ...more });
    for (const kind of KINDS) {
      line(kind, { user_id: nick.id, guild_id: garden, channel_id: channels.general, content_snapshot: 'a "slug"\n🌷' });
      line(kind, { user_id: dan.id, actor_id: stan.id, guild_id: lost });
      // Whoever it was has gone.
      line(kind);
    }
    line('staff_guild_delete', { actor_id: moda.id, guild_name: 'what it was called' });
    for (let n = 0; n < 60; n++) line(n % 2 ? 'watch_word' : 'staff_mute', { user_id: nora.id, detail: `no. ${n}` });
    world.turn('security_events');
  },
  async tell({ get, world, town: { stan, moda } }) {
    const one = String(world.tables.get('security_events')!.find((line) => line.detail === 'no. 30')!.id);
    for (const who of [stan, moda]) {
      await get(who, LOG);
      for (const kind of [...KINDS, 'staff', 'STAFF', '', 'staff&kind=staff']) await get(who, `${LOG}?kind=${kind}`);
      for (const query of ['limit=1', 'limit=100', 'limit=0', 'limit=101', 'limit=x', 'before=0', 'before=', 'before=x', 'before=1', `before=${one}`, `kind=staff&before=${one}&limit=3`, `kind=watch_word&before=${one}`]) await get(who, `${LOG}?${query}`);
    }
    for (const kind of ['', 'kind=staff&', 'kind=watch_word&']) {
      let before = '';
      for (let page = 0; page < 4; page++) {
        const { json } = await get(moda, `${LOG}?${kind}limit=25${before}`);
        const last = (json as { events: Array<{ id: string }> }).events.at(-1)?.id;
        if (last) before = `&before=${last}`;
      }
    }
    await get(stan, `${LOG}?kind=staff&before=${one}&limit=2`, { shaken: true });
  },
};

const words: Story = {
  name: 'staff and words: the ones that nobody may write',
  more: another,
  async tell({ get, post, delete: remove, atOnce, change, databaseRefuses, world, town: { stan } }) {
    const sue = others.get(world)!;
    const add = (word: string, severity?: string, who = stan) => post(who, WORDS, severity === undefined ? { word } : { word, severity });
    await get(stan, WORDS);
    await change('DELETE FROM security_banned_words');
    await get(stan, WORDS);
    await add('slug');
    await add(' SLUG\n', 'watch', sue);
    await add('slug');
    for (const word of ['zwei Wörter', 'a.b', 'a/b', '100%', 'a%2Fb', '🐌', 'ΣΑΣ', 'snail', 'x'.repeat(64), 'x'.repeat(65), 'İ'.repeat(32), 'İ'.repeat(33), '🌷'.repeat(32), '🌷'.repeat(33), ' \n', '\u200b', '', '\ufefffirst\ufeff', '\u0085next\u0085']) await add(word, 'watch');
    await post(stan, WORDS, { word: 'snail', severity: 'watch' }, { shaken: true });
    await atOnce(3, sue, 'POST', WORDS, { word: 'at once' });
    await change("INSERT INTO security_banned_words (word, severity) VALUES ('worm', 'unknown')");
    await get(sue, WORDS, { shaken: true });
    for (const word of ['slug', 'slug', 'SNAIL', '%20a.b%20', 'a%2Fb', 'a%25252Fb', '100%25', '%F0%9F%90%8C', '%CE%A3%CE%91%CE%A3', 'zwei%2520W%25C3%25B6rter', '%', '%zz', '%C3', 'nothing', '%E2%80%8B', 'preset', '%00']) await remove(stan, `${WORDS}/${word}`);

    await get(stan, PRESET, { shaken: true });
    // One of them is there already, and not as strictly.
    await add(BLOCKED_WORDS_PRESET[0]!, 'watch');
    await add(WATCH_WORDS_PRESET[0]!);
    await post(stan, PRESET);
    await remove(sue, `${WORDS}/${encodeURIComponent(WATCH_WORDS_PRESET[1]!)}`);
    await post(sue, PRESET, {}, { shaken: true });
    // As it was.
    await change('DELETE FROM security_banned_words');
    await atOnce(2, stan, 'POST', PRESET);
    // The disk is full.
    await databaseRefuses('INSERT OR UPDATE OR DELETE ON security_banned_words', '53100');
    await add('new');
    await remove(stan, `${WORDS}/${WATCH_WORDS_PRESET[0]!}`);
    await post(stan, PRESET);
    await databaseRefuses(null);
    await get(stan, WORDS);
  },
};

const AT_FIRST = { spamEnabled: false, spamMaxMessages: 8, spamWindowSeconds: 10, spamCooldownSeconds: 600, wordFilterEnabled: true };

const settings: Story = {
  name: 'staff and words: how fast people may write',
  async tell({ get, patch, atOnce, change, databaseRefuses, town: { stan } }) {
    const set = (values: object) => patch(stan, SETTINGS, values as Json);
    await get(stan, SETTINGS);
    for (const values of [{}, { unknown: 1 }, { spamEnabled: true }, { spamMaxMessages: 2 }, { spamWindowSeconds: 300 }, { spamCooldownSeconds: 86_400 }, { wordFilterEnabled: false }, AT_FIRST]) await set(values);
    // A number in whatever way.
    for (const n of ['5', ' 0x10 ', '', null, true, [], [7], ['8'], [[9]], [1, 2], [null], [true], {}, 1, 100, 101, 2.5, 'x', '1e1', -0]) await set({ spamMaxMessages: n });
    for (const values of [{ spamWindowSeconds: 1 }, { spamWindowSeconds: 301 }, { spamCooldownSeconds: 59 }, { spamCooldownSeconds: 86_401 }, { spamEnabled: 'true' }, { wordFilterEnabled: null }, { spamEnabled: 1, spamMaxMessages: 1, spamWindowSeconds: 'x', spamCooldownSeconds: {}, wordFilterEnabled: 0 }]) await set(values);
    await patch(stan, SETTINGS, AT_FIRST, { shaken: true });
    await get(stan, SETTINGS, { shaken: true });
    // While nobody has set anything.
    for (const values of [{}, { spamWindowSeconds: 11 }, AT_FIRST]) {
      await change('DELETE FROM security_config');
      await get(stan, SETTINGS);
      await set(values);
      await get(stan, SETTINGS);
    }
    await change('DELETE FROM security_config');
    await atOnce(3, stan, 'PATCH', SETTINGS, AT_FIRST);
    await get(stan, SETTINGS);
    await databaseRefuses('INSERT OR UPDATE ON security_config', '53100');
    await set({ spamMaxMessages: 9 });
    await databaseRefuses(null);
    await get(stan, SETTINGS);
  },
};

const atOnce: Story = {
  name: 'staff and words: what they set counts at once',
  settings: { TWIN_STORY: 'staff and words' },
  alone: 'each program looks at what is set a few times a minute, unless it has changed it itself',
  async tell({ get, post, patch, delete: remove, town: { stan, nick, nora, channels } }) {
    const say = (who: Person, content: string) => post(who, `/channels/${channels.general}/messages`, { content });
    const both = async () => {
      for (const text of ['a slug', 'a snail', BLOCKED_WORDS_PRESET[0]!]) await say(nick, text);
    };
    await both();
    for (const [word, severity] of [['slug', 'blocked'], ['snail', 'watch'], ['slug', 'watch'], ['snail', 'blocked']]) {
      await post(stan, WORDS, { word: word!, severity: severity! });
      await both();
    }
    for (const word of ['slug', 'snail', encodeURIComponent(BLOCKED_WORDS_PRESET[0]!)]) {
      await remove(stan, `${WORDS}/${word}`);
      await both();
    }
    await post(stan, PRESET);
    await both();
    for (const wordFilterEnabled of [false, true]) {
      await patch(stan, SETTINGS, { wordFilterEnabled });
      await both();
    }
    await patch(stan, SETTINGS, { spamEnabled: true, spamMaxMessages: 3 });
    for (let n = 0; n < 5; n++) await say(nora, `no. ${n}`);
    await patch(stan, SETTINGS, AT_FIRST);
    for (let n = 5; n < 10; n++) await say(nora, `no. ${n}`);
    await get(stan, LOG);
  },
};

export default [gate, log, words, settings, atOnce] satisfies Story[];
