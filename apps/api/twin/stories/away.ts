/** What the server does by itself about people who are away, who have gone, and
 *  who have just come (src/jobs.ts, src/services/gatewayJobs.ts). */
import { Permissions as P } from '@zekktris/shared/permissions';
import type { Row } from '../side';
import type { Story, Twin } from '../twin';
import type { Person, Town, World } from '../world';
import { heaven, stars } from './badges';
import { calls, cameLater } from './closing';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// ── Away ────────────────────────────────────────────────────────────────────

const rooms = new WeakMap<World, { away: string; loft: string }>();

const away: Story = {
  name: 'by itself: whoever is away is moved',
  more(w, { nick, mona, nora, adam, timo, olga, kid, otto, mute, bea, pete, pam, stan, bob, garden, meadow, lost }) {
    cameLater(w);
    const server = (id: string, row: Row) => Object.assign(w.tables.get('guilds')!.find((one) => one.id === id)!, row);
    const room = (guild: string, more: Row = {}) => w.channel(guild, 'guild_voice', 'Away', more);
    const made = { away: room(garden), loft: w.channel(garden, 'guild_voice', 'Loft') };
    rooms.set(w, made);
    server(garden, { afk_channel_id: made.away, afk_timeout_seconds: 60 });
    w.override(made.away, 'member', bea.id, 0n, P.VIEW_CHANNEL);
    w.override(made.away, 'member', pete.id, 0n, P.CONNECT);
    for (const who of [bea, pete, pam]) w.talks(who, made.loft);
    w.talks(stan, made.away);
    const there = w.person('there');
    w.member(garden, there);
    w.talks(there, made.away);
    w.talks(bob, w.channel(meadow, 'guild_voice', 'Hive'));
    const inOneOf = (guild: string, name: string) => {
      const who = w.person(name);
      w.member(guild, who);
      w.talks(who, w.channel(guild, 'guild_voice', name));
      return who;
    };
    const muted = (who: Person, ago: number | null, more: Row = {}) => {
      const seat = w.tables.get('voice_states')!.find(({ user_id }) => user_id === who.id)!;
      Object.assign(seat, { self_mute: true, self_mute_at: ago === null ? null : w.at(-ago), ...more });
    };
    for (const who of [mona, nick, nora, olga, mute, bea, pete, stan, bob, otto, there]) muted(who, 2 * MINUTE);
    // Not any more, nobody knows since when, and not for long enough.
    muted(adam, HOUR, { self_mute: false });
    muted(timo, null);
    muted(kid, 20 * SECOND);
    // One that is gone, one in a server that is gone, and none.
    const [pond, far, still] = [w.guild('Ponds', olga), w.guild('Far', olga), w.guild('Still', olga)];
    server(pond, { afk_channel_id: room(pond, { deleted_at: w.at(-MINUTE) }) });
    server(lost, { afk_channel_id: room(lost) });
    for (const guild of [pond, lost, still]) muted(inOneOf(guild, `in ${guild}`), HOUR);
    // Five minutes, as long as nobody has said otherwise.
    server(far, { afk_channel_id: room(far) });
    muted(inOneOf(far, 'short'), 4 * MINUTE);
    muted(inOneOf(far, 'long'), 6 * MINUTE);
  },
  async tell({ job, get, change, meanwhile, livekitSays, world, town: { nick, olga, adam, timo, kid, garden } }) {
    const { away, loft } = rooms.get(world)!;
    await job('afk');
    await job('afk');
    for (const who of [nick, olga]) await get(who, `/guilds/${garden}/voice/states`);
    // LiveKit can't do it, and one of them has hung up in the meantime.
    await change(`UPDATE voice_states SET self_mute = true, self_mute_at = '${world.at(-HOUR)}' WHERE user_id IN (${adam.id}, ${timo.id}, ${kid.id})`);
    livekitSays('not_found');
    await meanwhile('UPDATE ON voice_states', `IF NEW.user_id = ${timo.id} THEN RETURN NULL; END IF; RETURN NEW`, () => job('afk'));
    livekitSays('yes');
    // They have come back, and go away once more.
    await change(`UPDATE voice_states SET channel_id = ${loft}, self_mute_at = '${world.at(-HOUR)}' WHERE channel_id = ${away}`);
    await job('afk');
  },
};

// ── Gone ────────────────────────────────────────────────────────────────────

const LIST = 'zekktris:gateway:gone';
/** They have a connection. */
const LIVE = { l: 1 };
/** The last one closed so long ago. They still count as connected for a moment. */
const held = (ago: number) => ({ l: 1, h: 1, ha: 0, c: ago });
/** Node held it, and doesn't say since when. */
const HELD_BY_NODE = { l: 1, h: 1, ha: 1 };

/** They are on the list since then, and this is what the programs that hold
 *  connections say of theirs. Such a program writes it again every 15 seconds. */
function gone({ inRedis, world }: Twin, who: Person, ago: number, ...says: Array<{ c?: number; t?: number; [count: string]: number | undefined }>): void {
  const when = (time: number) => Date.parse(world.at(-time));
  inRedis('HSET', LIST, who.id, String(when(ago)));
  for (const [n, { c, t = -MINUTE, ...counts }] of says.entries()) {
    const entry = { a: 0, ...counts, ...(c !== undefined && { c: when(c) }), t: when(t) };
    inRedis('HSET', `zekktris:presence:u:${who.id}`, `program-${n}`, JSON.stringify(entry));
  }
}

interface Pair {
  dm: string;
  a: Person;
  b: Person;
}
const pairs = new WeakMap<World, Record<'last' | 'both' | 'rings' | 'old', Pair>>();

function inCalls(w: World, { bob, pam, channels, meadow }: Town): void {
  cameLater(w);
  const pair = (name: string): Pair => {
    const [a, b] = [w.person(`${name}_a`), w.person(`${name}_b`)];
    return { a, b, dm: w.dm([a, b]) };
  };
  const made = { last: pair('last'), both: pair('both'), rings: pair('rings'), old: pair('old') };
  pairs.set(w, made);
  const call = ({ dm, a }: Pair, started: number, answered: number | null, ...there: Person[]) => {
    calls(w, dm, { started: -started, ...(answered !== null && { answered: -answered }), by: a });
    for (const who of there) w.talks(who, dm, { joined_at: w.at(-(answered ?? started)) });
  };
  call(made.last, 90 * SECOND, 80 * SECOND, made.last.b);
  call(made.both, 90 * SECOND, 80 * SECOND, made.both.a, made.both.b);
  call(made.rings, 50 * SECOND, null, made.rings.a);
  call(made.old, 30 * DAY, 30 * DAY, made.old.b);
  // The one who called has yet to read this, and waits with what comes after it.
  w.message(made.last.dm, made.last.b, 'read me', { expire_after_seconds: 60 });
  // In a call and on two stages, or on one, and a bot that plays something.
  w.talks(pam, channels.clubVoice);
  const stages = ['East', 'West'].map((name) => w.channel(meadow, 'guild_stage', name));
  for (const stage of stages) w.sits(pam, stage);
  w.sits(made.last.b, stages[0]!);
  w.talks(bob, channels.voice);
}

/** What LiveKit says. */
const ANSWERS: Record<string, { says?(twin: Twin): void; settings?: Record<string, string> }> = {
  'LiveKit sees them': {},
  "LiveKit doesn't see them": { says: ({ livekitSays }) => livekitSays('not_found') },
  "LiveKit can't say": {
    says({ livekitAnswers, world, town: { garden, channels } }) {
      const no = (status: number, code: string) => ({ status, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, msg: 'not_found' }) });
      for (const { channel_id: id, guild_id: guild } of world.tables.get('voice_states')!) livekitAnswers(`GetParticipant ${guild ? `g${guild}` : 'dm'}-c${id}`, no(503, 'unavailable'));
      // From whatever else is at that address.
      livekitAnswers(`GetParticipant g${garden}-c${channels.voice}`, { status: 404, body: 'not_found' });
      livekitAnswers(`GetParticipant g${garden}-c${channels.stage}`, no(404, 'bad_route'));
    },
  },
  'there is no LiveKit': { settings: { LIVEKIT_API_KEY: '', LIVEKIT_API_SECRET: '' } },
};

const left = Object.entries(ANSWERS).map(([what, { says, settings }]): Story => ({
  name: `by itself: whoever has gone leaves, and ${what}`,
  settings,
  more: inCalls,
  async tell(twin) {
    const { job, inRedis, forget, livekitSays, get, world, town } = twin;
    const { nick, mona, nora, adam, timo, olga, kid, pete, pam, bob, bea, mute, garden } = town;
    const { last, both, rings, old } = pairs.get(world)!;
    /** Then who is still on the list. */
    const look = async () => {
      await job('left-the-gateway');
      inRedis('HGETALL', LIST);
    };
    /** One after the other, or nobody could say what is heard first. */
    const each = async (ago: number, ...people: Person[]) => {
      for (const who of people) {
        gone(twin, who, ago);
        await look();
      }
    };
    // Whoever was in a call when the servers started is on it, too.
    forget(/^zekktris:gateway:/);
    says?.(twin);
    await look();
    await each(MINUTE, pam, last.b, both.a, rings.a, old.b, bea);
    gone(twin, kid, MINUTE, { ...LIVE, t: 50 * SECOND }, { l: 0 }, held(55 * SECOND));
    await look();
    // Too early, back again, back somewhere for a moment, and not ours to judge.
    gone(twin, timo, 20 * SECOND);
    // For as long it may be the word of a gateway that has been killed.
    gone(twin, olga, 20 * SECOND, LIVE);
    gone(twin, nora, MINUTE, held(MINUTE), LIVE);
    gone(twin, mona, MINUTE, held(MINUTE), held(20 * SECOND));
    gone(twin, nick, MINUTE, HELD_BY_NODE);
    for (const who of [adam, bob, { ...bea, id: '1' }]) gone(twin, who, MINUTE);
    inRedis('HSET', `zekktris:presence:u:${adam.id}`, 'unreadable', '{"l":');
    for (const [who, since] of [['nonsense', '1999999999999'], [pete.id, 'soon'], [mute.id, '5'], ['123456789012345678901', '1999999999999']] as const) inRedis('HSET', LIST, who, since);
    await look();
    // The others, now that it is time.
    forget(/^zekktris:presence:u:/);
    for (const who of [mona, nick]) gone(twin, who, MINUTE);
    await look();
    await each(MINUTE, olga, both.b, mute);
    // Whoever LiveKit sees for half an hour, and a bit longer.
    for (const who of [adam, pam, bob, last.b]) gone(twin, who, 30 * MINUTE);
    await look();
    await each(31 * MINUTE, adam, pam, bob, last.b, both.a, rings.a, old.b, kid, pete, both.b);
    livekitSays('yes');
    forget(/^zekktris:gateway:/);
    await get(nick, `/guilds/${garden}/voice/states`);
    for (const { a, dm } of [last, both, rings, old]) await get(a, `/channels/${dm}/messages`);
  },
}));

const trouble: Story = {
  name: 'by itself: whoever has gone, and something goes wrong',
  more: inCalls,
  async tell(twin) {
    const { job, inRedis, forget, redisRefuses, databaseRefuses, livekitSays, livekitAnswers, world, town: { nick, adam, pam, garden, channels } } = twin;
    const look = async () => {
      await job('left-the-gateway');
      inRedis('HGETALL', LIST);
    };
    forget(/^zekktris:gateway:/);
    livekitSays('not_found');
    // They come back while LiveKit is thinking about it.
    livekitAnswers(`GetParticipant g${garden}-c${channels.voice}`, { status: 404, headers: { 'content-type': 'application/json' }, body: '{"code":"not_found"}', after: 1500 });
    gone(twin, adam, MINUTE);
    const asking = job('left-the-gateway');
    await new Promise((done) => setTimeout(done, 900));
    gone(twin, adam, MINUTE, LIVE);
    await asking;
    inRedis('HGETALL', LIST);
    // Nobody knows whether they are connected.
    gone(twin, nick, MINUTE, LIVE);
    redisRefuses(/presence/);
    await look();
    redisRefuses(null);
    await look();
    // Out of the call and off the stages: what can be done is done, and the rest later.
    const { last, both } = pairs.get(world)!;
    for (const [what, who] of [['voice_states', pam], ['stage_participants', last.b]] as const) {
      await databaseRefuses(`DELETE ON ${what}`);
      gone(twin, who, MINUTE);
      await look();
    }
    await databaseRefuses(null);
    await look();
    // But not for ever.
    await databaseRefuses('DELETE ON voice_states');
    gone(twin, both.a, 31 * MINUTE);
    await look();
    await databaseRefuses(null);
    livekitSays('yes');
  },
};

// ── Come ────────────────────────────────────────────────────────────────────

const came: Story = {
  name: 'by itself: badges for whoever has just come',
  more: heaven,
  async tell({ job, inRedis, get, world, town: { everyone } }) {
    const they = [...Object.values(stars.get(world)!), ...everyone];
    const come = (...who: string[]) => inRedis('SADD', 'zekktris:gateway:achievements', ...who);
    await job('achievements');
    come(...they.map(({ id }) => id), 'nobody', '', '-1', '1', '99999999999999999999');
    await job('achievements');
    inRedis('EXISTS', 'zekktris:gateway:achievements');
    for (const who of they) await get(who, '/users/@me/achievements');
    // They were here a moment ago, and there is nothing new.
    come(...they.map(({ id }) => id));
    await job('achievements');
  },
};

export default [away, ...left, trouble, came] satisfies Story[];
