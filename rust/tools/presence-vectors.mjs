// What Node says of who is online, for the tests of crates/zk-core/src/status.rs.
// In apps/api, with DATABASE_URL, JWT_SECRET and JWT_REFRESH_SECRET (the database
// isn't asked for anything):
//   node --import @zekktris/tsconfig/run ../../rust/tools/presence-vectors.mjs ../../rust/crates/zk-core/tests/vectors/presence.json [how many at random] [seed]
import { writeFileSync } from 'node:fs';
import { mock } from 'node:test';

const api = (file) => import(new URL(`../../apps/api/src/${file}`, import.meta.url).href);
const { decide, effectiveStatus, parseEntry, PresenceEngine, serializeEntry } = await api('gateway/presence.ts');
const { Connection } = await api('gateway/connection.ts');
const { clientHasNoAutomaticAway } = await api('lib/legacyClients.ts');
const { shownChosenStatus } = await api('lib/dto.ts');

const [file, many = '400', seed = '1'] = process.argv.slice(2);
let state = Number(seed);
const random = (below) => (state = (state * 48271) % 2147483647) % below;
const one = (list) => list[random(list.length)];
const times = (n, make) => Array.from({ length: n }, (_, i) => make(i));
/** Mostly few, often none. */
const few = () => (random(2) ? 0 : random(4));

const PICKS = ['online', 'idle', 'dnd', 'invisible'];
const NOW = 1_800_000_000_000;

/** A process's counts that make sense, in the order [l, a, w, h, r, g]. */
function tally() {
  const [a, w, pocket] = [few(), few(), few()];
  if (a + w + pocket === 0 && random(2)) return [1, 0, 0, 1, 0, few()]; // one that has left
  return [a + w + pocket, a, w, 0, a ? random(a + 1) : 0, few()];
}
const named = ([l, a, w, h, r, g]) => ({ l, a, w, h, r, g });
const counts = (e) => e && [e.l, e.a, e.w, e.h, e.r, e.g];
const summary = ([live, active, away, held, reported, legacy]) => ({ live, active, away, held, reported, legacy });
const summed = (s) => [s.live, s.active, s.away, s.held, s.reported, s.legacy];

const effective = PICKS.flatMap((pick) =>
  [0, 1, 2].flatMap((active) =>
    [0, 1, 2].map((away) => [pick, active, away, effectiveStatus(pick, { live: 5, active, away })]),
  ),
);
const shown = PICKS.flatMap((pick) => [false, true].map((auto) => [pick, auto, shownChosenStatus(pick, auto)]));

// ── Entries ─────────────────────────────────────────────────────────────────

const written = times(40, tally).map((t) => [t, serializeEntry(named(t), NOW)]);
const read = [
  '{"l":5,"a":2,"w":1,"h":1,"r":2,"g":2,"t":1800000000000}',
  '{"l":1,"a":0,"t":1800000000000}',
  // What the servers of 2026 wrote.
  '{"l":5,"a":3,"h":1,"ha":1,"r":2,"hr":1,"g":2,"t":1790000000000}',
  '{"l":1,"a":0,"h":1,"ha":1,"hr":1,"c":1789999999000,"t":1790000000000}',
  '{"l":0,"a":0,"g":1,"t":1790000000000}',
  '{"t":7,"g":1,"a":1,"l":1}',
  '{"l":1,"a":1,"t":7,"x":[1,2],"note":"later version"}',
  ' { "l" : 1 , "a" : 1 , "t" : 7 } ',
  '{"l":1,"a":1,"w":"1","h":"1","r":true,"g":{},"t":7}',
  '{"l":1,"a":1,"w":null,"h":[1],"t":7}',
  '{"a":1,"t":7}',
  '{"l":1,"t":7}',
  '{"l":1,"a":1}',
  '{"l":"1","a":1,"t":7}',
  '{"l":1,"a":1,"t":null}',
  'garbage',
  '',
  'null',
  '5',
  '[]',
  '"l"',
  '{"l":1,"a":1,"t":7',
  '{"l":-1,"a":0,"t":7}',
  '{"l":1e0,"a":0,"t":1.79e12}',
  '{"l":1,"l":2,"a":0,"t":7}',
].map((text) => [text, counts(parseEntry(text)), parseEntry(text)?.t ?? null]);

/** Our own counts and what others have written: what it adds up to. */
async function added() {
  const [l, a, w, , r, g] = tally();
  const ages = [0, 1_000, 44_999, 45_000, 45_001, 90_000];
  const others = Object.fromEntries(
    times(1 + random(3), (i) => [
      i ? `other ${i}` : one(['me', 'other 0']),
      random(8) ? serializeEntry(named(tally()), NOW - one(ages)) : one(read)[0],
    ]),
  );
  const answer = { hset() {}, pexpire() {}, hdel() {}, hgetall() {}, exec: async () => [[null, others]] };
  const engine = new PresenceEngine({
    source: { presenceSummary: () => ({ live: l, active: a, away: w, reported: r, legacy: g }) },
    redis: { multi: () => answer },
    instanceId: 'me',
  });
  return [[l, a, w, 0, r, g], others, summed(await engine.clusterSummary(1n))];
}

// ── Deciding ────────────────────────────────────────────────────────────────

const FLAGS = ['afterServerLoss', 'recheck', 'newLegacySession', 'settledIn', 'partial'];
function decided() {
  const auto = random(4) > 0;
  const chosenStatus = auto ? 'idle' : one(PICKS);
  const status = chosenStatus === 'invisible' ? 'invisible' : one(['online', 'idle', 'dnd', 'offline', 'invisible']);
  const flags = FLAGS.filter((flag) => random(flag === 'settledIn' ? 4 : 3) === 0 || (flag === 'settledIn' && random(2)));
  const has = Object.fromEntries(FLAGS.map((flag) => [flag, flags.includes(flag)]));
  const t = tally();
  const d = decide({ status, chosenStatus, chosenStatusAuto: auto }, { ...summary(t), partial: has.partial }, has);
  const row = (r) => [r.status, r.chosenStatus, r.chosenStatusAuto];
  return [
    [status, chosenStatus, auto],
    t,
    flags,
    row(d.row),
    ['cameOrWent', 'lookAgain', 'remember'].filter((what) => d[what]),
  ];
}

// ── What a device says ──────────────────────────────────────────────────────

const WAIT = 100;
/** In one step, a timer would see the time at the end of it. */
const pass = (ms) => times(ms, () => mock.timers.tick(1));
/** What counts from when on, if it says this at these moments and then closes:
 *  until when it counts on, and what it has said last. */
function says() {
  const socket = { readyState: 1, OPEN: 1, send() {}, close() {} };
  const device = new Connection(socket);
  device.activity = one(['active', 'away', 'absent']);
  const first = device.activity;
  const began = Date.now();
  const counted = [];
  const said = [];
  for (let at = 0, n = 2 + random(7); n > 0; n--) {
    const next = one([0, 1, 30, 60, 99, 100, 101, 150]);
    at += next;
    pass(next);
    const activity = one(['active', 'away', 'absent']);
    said.push([at, activity]);
    device.reportActivity(activity, WAIT, () => counted.push([Date.now() - began, device.activity]));
  }
  const closes = one([0, 1, 50, 99, 100, 150]);
  pass(closes);
  const end = Date.now() - began;
  device.handlePeerClosed();
  const resumed = new Connection(socket);
  const on = device.countsFor(WAIT);
  resumed.adoptResumedSession(device);
  return { first, said, closes: end, counted, until: end + on, last: resumed.activity };
}

const agents = [
  null,
  '',
  'ktor-client',
  'Ktor-Client/2.3',
  'ktor-clientX',
  'okhttp/4.12.0',
  'OkHttp/5.0',
  'okhttp',
  'x ktor-client',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
  'mozilla/5.0 (X11)',
  'Mozilla 5.0',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Zekktris/1.4.0 Chrome/138.0.0.0 Electron/37.2.0 Safari/537.36',
  'Mozilla/5.0 Electron Safari/537.36',
  'Mozilla/5.0 XElectron/1.0',
  'Mozilla/5.0 electron/37.2.0',
  'Zekktris/412 CFNetwork/1568.100.1 Darwin/24.0.0',
  'curl/8.7.1',
].map((agent) => [agent, !clientHasNoAutomaticAway(agent ?? undefined)]);

mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
const sums = [];
for (let i = 0; i < 80; i++) sums.push(await added());
const groups = {
  effective,
  shown,
  agents,
  written,
  read,
  sums,
  decided: times(Number(many), decided),
  says: times(Number(many) / 4, says),
};
const lines = Object.entries(groups).map(
  ([name, cases]) => `"${name}":[\n${cases.map((each) => JSON.stringify(each)).join(',\n')}\n]`,
);
writeFileSync(file, `{${lines.join(',\n')}}\n`);
process.exit(0);
