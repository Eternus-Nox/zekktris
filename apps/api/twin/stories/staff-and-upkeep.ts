/** What the staff see of the machine below, and ask of it. */
import type { Story, Twin } from '../twin';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const UUID = '0b7c1a52-3d0e-4c6b-9f11-2a77d3c1e5f0';

const bundle = (day: number, time = '033000'): string => `backups/zekktris-202612${String(day).padStart(2, '0')}-${time}.tar.gz`;
const job = (ago: number, name = UUID): string => `control/status/${Date.now() - ago}-${name}.log`;

/** Who gets no further than the door. */
const others = ({ town }: Twin) => [null, town.nick, town.moda, town.lena, town.ban];

const backups: Story = {
  name: 'upkeep: which backups there are',
  async tell(twin) {
    const { get, hostHas, town } = twin;
    const { stan } = town;
    const look = () => get(stan, '/admin/backups');
    for (const who of others(twin)) await get(who, '/admin/backups');
    // Nobody has set anything up.
    await look();
    await hostHas('backups', 'a file where the folder should be');
    await look();
    await hostHas('backups/', '');
    await look();

    // Nothing but what scripts/backup.sh makes counts.
    for (const name of ['zekktris-20261201-033000.tar.gz.part', 'zekktris-20261201-033000.tar', 'other-20261201-033000.tar.gz', 'zekktris.tar.gz', '.zekktris-1.tar.gz', 'notes.txt']) await hostHas(`backups/${name}`, 'x');
    await hostHas('backups/zekktris-a-folder.tar.gz/', '');
    await hostHas('backups/zekktris-was-moved.tar.gz', '', { leadsTo: 'nowhere' });
    await look();
    await hostHas('backups/zekktris-.tar.gz', '', { ago: 400 * 24 * HOUR });
    await hostHas('backups/zekktris-é "by hand".tar.gz', 'x'.repeat(1234), { ago: 36.2 * HOUR });
    await look();
    // A day and a half: a night that was left out is no reason to worry.
    for (const ago of [36.04 * HOUR, 40 * MINUTE, 90 * 1000, -2 * HOUR]) {
      await hostHas(bundle(20), 'x'.repeat(10), { ago });
      await look();
    }
    for (let day = 1; day <= 25; day++) await hostHas(bundle(day), 'x'.repeat(day), { ago: day * 24 * HOUR + 20 * MINUTE });
    await look();
    await hostHas(bundle(1), 'x', { ago: -60 * 365 * 24 * HOUR });
    await hostHas(bundle(2), 'x', { ago: 60 * 365 * 24 * HOUR });
    await look();
    await get(stan, '/admin/backups?limit=1', { shaken: true });
  },
};

const agent: Story = {
  name: 'upkeep: whether anybody takes what is asked',
  async tell({ get, hostHas, town }) {
    const look = () => get(town.stan, '/admin/backups');
    const last = (ago: number, more = '') => hostHas('control/status/last.json', `{"action":"backup","startedAt":"2026-12-20T03:30:00-05:00","finishedAt":"2026-12-20T03:31:00-05:00","exitCode":0,"ok":true,"output":"done: é \\u0000\\n"${more}}`, { ago });
    const schedule = (ago: number) => hostHas('control/status/schedule.json', '{"enabled":true,"nightly":"03:30 database-only","weekly":"Sun 04:00 full","paused":false}\n', { ago });
    await hostHas('control/status/', '');
    await look();
    for (const ago of [0, 2.9 * MINUTE, 3.1 * MINUTE, -HOUR]) {
      await schedule(ago);
      await look();
    }
    await hostHas('control/requests/1.json', '{}');
    await look();
    await hostHas('control/requests/1.json', null);
    await hostHas('control/requests/1.json.part', '{}');
    await look();

    // It is silent while it works on something.
    await schedule(2 * HOUR);
    await hostHas(job(HOUR), 'dumping…', { ago: 10 * MINUTE });
    await look();
    await last(30 * MINUTE);
    await look();
    await last(5 * MINUTE);
    await look();
    await hostHas(job(50 * MINUTE), 'another one', { ago: MINUTE });
    await look();
    await hostHas('control/status/', null);

    // None of these is a job that goes on.
    for (const [name, ago] of [
      [job(25 * HOUR), 0], [job(3 * HOUR), 61 * MINUTE], [job(HOUR, 'x'), 0], [job(HOUR, `${UUID}0`), 0], [`control/status/123456789-${UUID}.log`, 0], [`control/status/12345678901234567-${UUID}.log`, 0],
      [`control/status/a${Date.now()}-${UUID}.log`, 0], [job(HOUR).replace('.log', '.txt'), 0], [job(HOUR).replace('.log', '.log.1'), 0],
    ] as const) {
      await hostHas(name, 'x', { ago });
      await look();
    }
    await hostHas(job(HOUR, UUID.toUpperCase()).replace('.log', '.LOG'), 'x', { ago: 59 * MINUTE });
    await look();
    await hostHas('control/status/', null);
    // A clock that was wrong.
    await hostHas(job(-HOUR), 'x', { ago: -HOUR });
    await look();

    // As they are, unless they are nothing.
    for (const text of ['', ' ', 'null', '{', '[]', '[1,2.50,1e3,-0,1e400]', '"x"', '7', 'true', '\uFEFF{}', '{"b":1,"a":2,"b":3,"2":1,"1":2,"__proto__":{"x":1}}', '{"x":"\\ud83c"}', `{"x":${'['.repeat(100)}${']'.repeat(100)}}`, '{"a":1}}', "{'a':1}"]) {
      for (const name of ['last', 'schedule']) await hostHas(`control/status/${name}.json`, text);
      await look();
    }
    for (const name of ['last', 'schedule']) await hostHas(`control/status/${name}.json/`, '');
    await look();
    await last(0, ',"more":{"of":"it"}');
    await hostHas('control/status/last.json', '{"a":1}', { mode: 0 });
    await look();
  },
};

const guard: Story = {
  name: 'upkeep: what watches over the calls',
  async tell({ get, hostHas, town }) {
    const now = Math.floor(Date.now() / 1000);
    const iso = (ago: number) => `${new Date((now - ago) * 1000).toISOString().slice(0, 19)}Z`;
    const all = { version: 1, checkedAt: iso(20), checkedAtEpoch: now - 20, guard: 'on', health: 'ok', advice: 'none', uptimeSec: 90_000, rssMb: null, lastRestart: { at: iso(9999), reason: 'weekly', ok: null }, restarts24h: 0, gaveUp: false, occupancy: { rooms: 2 } };
    for (const text of [
      JSON.stringify(all),
      // The seconds count, and the other one only without them.
      ...[20, 890, 910, -250, -310, 1.5].map((ago) => JSON.stringify({ ...all, checkedAtEpoch: now - ago })),
      ...['soon', null, true, [now]].map((checkedAtEpoch) => JSON.stringify({ ...all, checkedAtEpoch, checkedAt: iso(890) })),
      ...[iso(910), iso(-290), iso(20).replace('Z', '+00:00'), iso(20 - 5 * 3600).replace('Z', '+05:00'), iso(20).replace('Z', '.500Z'), 'never', '', 5, null].map((checkedAt) => JSON.stringify({ health: 'down', checkedAt })),
      '{}', '{"ageSec":7,"checkedAtEpoch":1,"stale":false,"unreadable":"no","health":"ok"}', '{"checkedAtEpoch":1e400}', `{"checkedAtEpoch":${now},"checkedAtEpoch":1}`,
      '', 'null', '[]', '7', '"x"', '{', '\uFEFF{}', 'x'.repeat(65_537), `{"x":"${'x'.repeat(65_536 - 8)}"}`, `{"x":"${'x'.repeat(65_536 - 7)}"}`,
    ]) {
      await hostHas('control/status/livekit.json', text);
      await get(town.stan, '/admin/backups');
    }
    await hostHas('control/status/livekit.json/', '');
    await get(town.stan, '/admin/backups');
  },
};

const ACTIONS = ['backup', 'backup-full', 'verify', 'restore', 'update', 'restart', 'schedule-on', 'schedule-off', 'doctor', 'livekit-restart'];
const FILE = 'zekktris-20261220-033000.tar.gz';

const asking: Story = {
  name: 'upkeep: asking the machine for something',
  async tell(twin) {
    const { post, hostHas, databaseRefuses, town } = twin;
    const { stan } = town;
    const ask = (body: Record<string, string>, options = {}) => post(stan, '/admin/maintenance', body, options);
    /** As if it had begun with what was asked. */
    const taken = () => hostHas('control/requests', null);
    for (const who of others(twin)) await post(who, '/admin/maintenance', { action: 'backup' });
    for (const action of ACTIONS) {
      await ask({ action });
      await taken();
      await ask({ action, file: FILE });
      await ask({ action, file: FILE });
      await taken();
    }
    for (const file of ['', 'x', `${FILE} `, `../${FILE}`, `a/${FILE}`, `${FILE}\n`, FILE.replace('.tar', '-tar'), FILE.toUpperCase(), 'zekktris-20261220-33000.tar.gz', 'zekktris-٢٠٢٦١٢٢٠-033000.tar.gz', 'x'.repeat(128), 'x'.repeat(129), '🌷'.repeat(64), '🌷'.repeat(65)]) {
      await ask({ action: 'restore', file });
      await ask({ action: 'verify', file });
      await taken();
    }
    await ask({ action: 'restore', file: FILE }, { shaken: true });
    await taken();
    await ask({ action: 'verify' }, { shaken: true });
    await taken();

    // It is there already, or something else is.
    await hostHas('control/requests/', '');
    await ask({ action: 'backup' });
    await taken();
    await hostHas('control/requests/old.json/', '');
    await ask({ action: 'backup' });
    await taken();
    await hostHas('control/requests/.1.json.swp', 'x');
    await ask({ action: 'backup' });
    await taken();

    // Nobody waits for the log.
    await databaseRefuses('INSERT ON security_events');
    await ask({ action: 'doctor' });
    await databaseRefuses(null);
    await taken();

    for (const mode of [0o555, 0o300]) {
      await hostHas('control/requests/', '', { mode });
      await ask({ action: 'backup' });
    }
    await hostHas('control/requests', 'a file');
    await ask({ action: 'backup' });
    await taken();
    await hostHas('control', 'a file');
    await ask({ action: 'backup' });
    await ask({ action: 'restore' });
  },
};

const twice: Story = {
  name: 'upkeep: asking for something twice at once',
  alone: 'Rust and the Node behind it would each take one',
  async tell({ atOnce, hostHas, town }) {
    for (const action of ['update', 'restore']) {
      await atOnce(6, town.stan, 'POST', '/admin/maintenance', { action, file: FILE });
      await hostHas('control/requests', null);
    }
  },
};

export default [backups, agent, guard, asking, twice];
