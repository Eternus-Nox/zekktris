/** What the staff see of the calls: who is in them, and whether there can be any. */
import type { Json } from '../json';
import type { Page } from '../post-office';
import type { Story, Twin } from '../twin';
import type { Person, World } from '../world';

const LIVE = '/admin/voice-live';
const CHECK = '/admin/voice-diagnostic';
/** What a server has found out is good for two seconds. */
const later = (ms = 2100) => new Promise((done) => setTimeout(done, ms));
const says = (is: Json): Page => ({ body: JSON.stringify(is) });
const others = ({ town }: Twin) => [null, town.nick, town.moda, town.lena, town.ban];

/** What may be there instead of LiveKit, or is wrong with it. */
const OF_NO_USE: Page[] = [
  { status: 401, body: 'invalid API key' }, { status: 403, body: '{"code":"permission_denied","msg":"no"}' }, { status: 404, body: '404 page not found' }, { status: 502, body: `<html>${'x'.repeat(300)}` },
  { status: 500, body: '{"code":"internal","msg":"redis://:a@10.0.0.1:6379, HTTP://b:c@d/e@f ://g@ 1+x://h i@j"}' }, { status: 503 }, { status: 500, body: '{"msg":7}' }, { status: 500, body: `  ${'🌷'.repeat(120)}` },
  { body: '{"rooms":"x","participants":{}}' }, { body: '{"rooms":[7],"participants":[null]}' }, { body: '{"rooms":[{"num_publishers":"1"}],"participants":[{"tracks":[{"muted":"yes"}]}]}' },
  { body: '{"rooms":[{"creation_time":5}],"participants":[{"permission":{"can_publish_sources":"CAMERA"}}]}' }, { body: '{"rooms":[{"active_recording":1}],"participants":[{"kind":{}}]}' },
  { body: '<html>' }, { body: '' }, { body: '[]' }, { body: 'null' }, { body: '"x"' }, { status: 0 }, { status: 500, headers: { 'content-length': '9' }, body: 'x', cut: true },
];

/** The stories before have left people in calls. These go on, in an order that is
 *  the same on both sides. */
const onlyIn = ({ change }: Twin, channels: string[]): Promise<void> =>
  change(`CREATE TABLE kept AS SELECT * FROM voice_states WHERE channel_id = ANY('{${channels.join()}}'); TRUNCATE voice_states;
    INSERT INTO voice_states SELECT * FROM kept ORDER BY joined_at, user_id; DROP TABLE kept`);

/** One for each look, so that each look leaves a line behind: who looks again
 *  soon doesn't, and that each server knows only for itself. */
const admins = new WeakMap<World, Person[]>();
const withAdmins = (world: World): void => void admins.set(world, Array.from({ length: 12 }, (_, i) => world.person(`admin${i}`, { is_admin: true })));

const live: Story = {
  name: 'calls: who is in them',
  more(world, town) {
    withAdmins(world);
    // So many that not all of them are shown. In two there are more.
    for (let i = 0; i < 46; i++) {
      const channel = world.channel(town.garden, 'guild_voice', `calls ${i}`);
      for (let n = 0; n < (i % 20 === 15 ? 2 : 1); n++) world.talks(world.person(`talks${i}x${n}`), channel);
    }
  },
  async tell(twin) {
    const { get, livekitAnswers, town, world } = twin;
    const { garden, channels, dms, nick, adam, timo, lena, pete, dan, otto } = town;
    const look = async () => {
      await get(admins.get(world)!.shift()!, LIVE);
      await later();
    };
    await onlyIn(twin, world.tables.get('channels')!.map(({ id }) => String(id)));
    for (const who of others(twin)) await get(who, LIVE);
    // LiveKit knows of nobody.
    await look();

    const talk = `g${garden}-c${channels.voice}`;
    const inDm = `dm-c${dms.open}`;
    const rooms: Json[] = [
      { name: 'lobby', num_participants: 3 }, {}, { name: '', numParticipants: 2 },
      { sid: 'RM_1', name: talk, num_participants: 3, num_publishers: 2, creation_time: '1766700004', creation_time_ms: '1766700004123', active_recording: true, turn_password: 'nobody may see that', metadata: 'x' },
      { name: inDm, numParticipants: 1, numPublishers: 1, creationTime: '1766700004', creationTimeMs: '0', activeRecording: false },
      { name: 'null', num_participants: null, num_publishers: null, creation_time: null, creation_time_ms: null, active_recording: null },
      { name: `g00${garden}-c0${channels.clubVoice}`, creation_time_ms: '-1', creation_time: '-5' }, { name: 'early', creation_time_ms: '-1', creation_time: '1766700004' }, { name: `g1-c${channels.goneVoice}`, creation_time_ms: '8640000000000001' }, { name: `dm-c${channels.stage}`, creation_time: '9223372036854775807' },
    ];
    for (const name of ['g9223372036854775808-c1', 'g1-c9223372036854775808', 'dm-c9223372036854775808', 'dm-c9223372036854775807', `x${talk}`, `${talk} `, `${inDm}\n`, 'dm-c', 'g-c1', 'g1-c٣', 'dm-c123456789012345678901']) rooms.push({ name });
    livekitAnswers('ListRooms', says({ rooms }));
    const mic = { type: 'AUDIO', source: 'MICROPHONE', muted: true, encryption: 'GCM', width: 5, height: 5, name: 'somebody’s telephone' };
    livekitAnswers(`ListParticipants ${talk}`, says({
      participants: [
        {
          sid: 'PA_1', identity: nick.id, state: 'ACTIVE', kind: 'STANDARD', is_publisher: true, joined_at: '1766700005', joined_at_ms: '1766700005678', region: 'nobody may see that', permission: { can_publish: true },
          tracks: [
            mic, { ...mic, type: 'VIDEO', source: 'CAMERA', encryption: 'NONE', muted: false, width: 1280, height: 720 }, { type: 'VIDEO', source: 'SCREEN_SHARE', encryption: 'CUSTOM', width: 9 }, { source: 'SCREEN_SHARE_AUDIO' },
            { type: 'DATA', source: 'UNKNOWN' }, {}, { type: 7, source: 9, encryption: 3 }, { type: null, source: null, muted: null, encryption: null, width: null, height: null }, { type: 'NEWER', source: 'NEWER', encryption: 'NEWER' },
          ],
        },
        { identity: adam.id, state: 'JOINED', tracks: null, isPublisher: true, joinedAt: '17' }, { identity: timo.id, state: 'DISCONNECTED', joined_at_ms: '253402300799999' },
        { identity: lena.id }, { identity: pete.id, state: 'DISCONNECTED' }, { identity: dan.id, state: 'JOINING' }, { identity: otto.id, state: 'NEWER' }, { identity: otto.id, state: 4 },
        ...['AGENT', 'EGRESS', 'SIP', 'INGRESS', 'CONNECTOR', 8].map((kind) => ({ identity: `${kind} 1`, kind })),
        { identity: `0${nick.id}` }, { identity: nick.id }, { identity: '' }, {}, { identity: null, state: null, kind: null, is_publisher: null, joined_at: null, joined_at_ms: null }, { identity: '9223372036854775808' }, { identity: '1'.repeat(21) },
      ],
    }));
    await look();

    // It says who is where, and no more about some of them.
    OF_NO_USE.forEach((page, i) => livekitAnswers(`ListParticipants ${i}`, page));
    livekitAnswers(`ListParticipants ${talk}`, { after: 3300 });
    livekitAnswers('ListRooms', says({ rooms: [{ name: talk, num_participants: 3 }, ...OF_NO_USE.map((_, i) => ({ name: String(i), num_participants: 1 }))] }));
    await look();
    // It is so slow that there is no time for all of them.
    const slow = Array.from({ length: 15 }, (_, i) => ({ name: i === 14 ? inDm : `slow ${i}` }));
    for (const { name } of slow) livekitAnswers(`ListParticipants ${name}`, { ...says({}), after: 2700 });
    livekitAnswers('ListRooms', { ...says({ rooms: slow }), after: 900 });
    await look();

    // More rooms than are shown, and more people than are looked up.
    const many = Array.from({ length: 130 }, (_, i) => ({ name: `room ${i}`, num_participants: i % 7, num_publishers: i % 3 }));
    many[9]!.name = `ListParticipants of ${talk}`;
    livekitAnswers('ListRooms', says({ rooms: [...many, { name: talk, num_participants: 99 }, { name: inDm }] }));
    livekitAnswers(`ListParticipants ${talk}`, says({ participants: [nick.id, ...Array.from({ length: 498 }, (_, i) => String(i + 1)), adam.id, timo.id, lena.id].map((identity) => ({ identity })) }));
    await look();

    for (const page of [{ status: 401, body: 'no' }, { status: 0 }, { after: 3300 }]) {
      livekitAnswers('ListRooms', page);
      await look();
    }
    livekitAnswers('ListRooms', says({}));
    await onlyIn(twin, []);
    await look();
  },
};

const again: Story = {
  name: 'calls: who looks at them all the time',
  alone: 'each server knows for itself who has looked, and what it has found out',
  more: withAdmins,
  async tell(twin) {
    const { atOnce, get, databaseRefuses, livekitAnswers, world } = twin;
    await onlyIn(twin, []);
    const [one, two, three] = admins.get(world)!;
    const knows = (name: string, after = 0) => livekitAnswers('ListRooms', { ...says({ rooms: [{ name }] }), after });
    // All of them wait for the same one.
    knows('first', 700);
    await atOnce(6, one!, 'GET', LIVE);
    knows('second');
    for (const who of [one, two]) await get(who!, LIVE);
    await later(700);
    await get(one!, LIVE);
    await later();
    for (const who of [one, two]) await get(who!, LIVE);
    // Nobody waits for the log.
    await databaseRefuses('INSERT ON security_events');
    await get(three!, LIVE);
    await databaseRefuses(null);
    await get(three!, LIVE);
  },
};

const check: Story = {
  name: 'calls: whether there can be any',
  async tell(twin) {
    const { get, livekitAnswers, town: { stan } } = twin;
    for (const who of others(twin)) await get(who, CHECK);
    await get(stan, CHECK);
    for (const page of [says({ rooms: [{}] }), says({ rooms: [{}, {}] }), says({ rooms: null }), ...OF_NO_USE, { body: 'x'.repeat(16 * 1024 * 1024 + 1) }, { ...says({}), after: 4600 }, { after: 5300 }]) {
      livekitAnswers('ListRooms', page);
      await get(stan, CHECK);
    }
  },
};

/** What whoever runs the server has set, or forgotten. */
const SET: Array<[what: string, settings: Record<string, string>]> = [
  ['no key', { LIVEKIT_API_KEY: '', LIVEKIT_API_SECRET: '' }],
  ['nothing', { LIVEKIT_API_KEY: '', LIVEKIT_API_SECRET: '', LIVEKIT_HTTP_URL: '', PUBLIC_URL: 'http://localhost:3000/x' }],
  ['no address', { LIVEKIT_HTTP_URL: '' }],
  ['only the address for the apps', { LIVEKIT_HTTP_URL: '', LIVEKIT_WS_URL: 'WS://{livekit}/a/?b=c#d' }],
  ['only one with encryption, where there is none', { LIVEKIT_HTTP_URL: '', LIVEKIT_WS_URL: 'wss://{livekit}/' }],
  ['two addresses', { LIVEKIT_HTTP_URL: 'ws://{livekit}//', LIVEKIT_WS_URL: 'wss://a:b@calls.example.test/' }],
  ['a password in the address', { LIVEKIT_HTTP_URL: 'http://a:b@{livekit}/c?d=e' }],
  ['not an address', { LIVEKIT_HTTP_URL: 'http://livekit:port', LIVEKIT_WS_URL: 'wss://calls.example.test' }],
  ['half an address', { LIVEKIT_HTTP_URL: 'livekit:7880' }],
  ['nobody there', { LIVEKIT_HTTP_URL: 'http://localhost:2' }],
  ['a port for something else', { LIVEKIT_HTTP_URL: 'http://127.0.0.1:25/' }],
];

const set = SET.map(([what, settings]): Story => ({
  name: `calls: set up with ${what}`,
  settings,
  async tell(twin) {
    await onlyIn(twin, [twin.town.dms.open!]);
    for (const path of [CHECK, LIVE]) await twin.get(twin.town.stan, path);
  },
}));

export default [live, again, check, ...set];
