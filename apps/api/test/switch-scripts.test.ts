/**
 * scripts/rust.sh and scripts/update.sh with a stand-in for Docker, and
 * ops/api-entrypoint.sh. Whatever doesn't come up on the way, the requests and
 * the live connections have to end with a program that is there, and .env has to
 * say what runs.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ROOT = join(__dirname, '../../..');
// A switch starts some hundred little programs.
vi.setConfig({ testTimeout: 30_000 });

/**
 * A container is a file in $STATE: what .env said when it was made. `broken`
 * there: `gateway` or `proxy` if it never comes up, `api=all,gateway` if the api
 * doesn't with these two settings.
 */
const DOCKER = `
said() { sed -n "s/^$1=//p" .env; }
now="$(said RUST_AREAS),$(said COMPOSE_PROFILES)"
broken() { grep -qx "$1" "$STATE/broken"; }
runs() { cat "$STATE/$1" 2>/dev/null; }
make() {
  runs "$1" >/dev/null || : > "$STATE/$1"
  [[ "$(runs "$1")" == "$now" ]] || echo "$now" > "$STATE/$1"
  [[ "$1" != proxy ]] || ! broken proxy
}
api_is_fine() { runs api >/dev/null && ! broken "api=$(runs api)"; }
gateway_is_fine() { runs gateway >/dev/null && ! broken gateway; }
case "$*" in
  "compose up -d"*)
    shift 3; [[ "$1" != --no-deps ]] || shift
    (( $# > 0 )) || { set -- api proxy; [[ "$now" != *,gateway ]] || set -- api gateway proxy; }
    for one in "$@"; do make "$one" || exit 1; done
    # The power goes: all scripts end at once.
    broken "cut=$*" || exit 0
    up=$PPID; all=""
    while [[ "$(ps -o command= -p $up)" == *bash*scripts/*.sh* ]]; do all="$up $all"; up=$(ps -o ppid= -p $up); done
    : > "$STATE/broken"; kill -9 $all ;;
  "compose build"*) shift 2; echo "$*" >> "$STATE/built" ;;
  "info --format {{.MemTotal}}") runs memory ;;
  "compose config --services") echo api; [[ "$now" != *,gateway ]] || echo gateway; echo proxy ;;
  "compose ps -q api") echo api ;;
  "compose ps "*" --format {{.State}}") echo running ;;
  "compose exec -T api printenv"*) runs api | cut -d, -f2 ;;
  "compose exec -T proxy printenv"*) runs proxy | cut -d, -f2 ;;
  "compose exec -T proxy wget"*) gateway_is_fine ;;
  "compose exec -T api wget"*/health/rust)
    api_is_fine || exit 1
    case "$(runs api)" in
      all,gateway) echo "2 routes are answered in Rust: nothing is wrong" ;;
      alone,gateway) echo "2 routes are answered in Rust without Node: nothing is wrong" ;;
      *) exit 1 ;;
    esac ;;
  "compose exec -T api wget"*) api_is_fine ;;
  "inspect -f {{.RestartCount}}"*) echo 9 ;;
  "inspect --format {{.Image}} zekktris-api") echo its-image ;;
  "inspect --format {{.Created}} its-image") echo 2026-12-02T12:00:00.5Z ;;
  "inspect"*zekktris-gateway) runs gateway >/dev/null || exit 1; if gateway_is_fine; then echo healthy; else echo starting; fi ;;
  "inspect"*) if api_is_fine; then echo healthy; else echo unhealthy; fi ;;
  "rm -f zekktris-gateway") rm -f "$STATE/gateway" ;;
esac`;

describe('the scripts that switch between Node and Rust', () => {
  let at: string;
  let env: NodeJS.ProcessEnv;
  const tool = (name: string, script: string) => writeFileSync(join(at, 'bin', name), `#!/bin/bash\n${script}\n`, { mode: 0o755 });
  const bash = (...words: string[]) => spawnSync('bash', words, { cwd: join(at, 'repo'), env, encoding: 'utf8' });
  const git = (...words: string[]) => execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@example.com', ...words], { cwd: join(at, 'repo'), encoding: 'utf8' }).trim();

  beforeEach(() => {
    at = mkdtempSync(join(tmpdir(), 'zk-switch-'));
    for (const folder of ['bin', 'state', 'repo']) mkdirSync(join(at, folder));
    cpSync(join(ROOT, 'scripts'), join(at, 'repo/scripts'), { recursive: true });
    tool('docker', DOCKER);
    // Time passes, but nobody waits for it.
    tool('sleep', '');
    tool('date', '[[ "$1" == +%s ]] || exec /bin/date "$@"; echo x >> "$STATE/date"; echo $(( $(wc -l < "$STATE/date") * 60 ))');
    tool('df', 'printf "h\\nx 1 1 99999999 1%% /\\n"');
    env = { ...process.env, PATH: `${join(at, 'bin')}:${process.env.PATH}`, STATE: join(at, 'state') };
  });
  afterEach(() => rmSync(at, { recursive: true, force: true }));

  /** `RUST_AREAS,COMPOSE_PROFILES` of .env, and of each container. */
  function begin(said: string, broken = '', runs: Record<string, string> = { api: said, proxy: said, ...(said.endsWith(',gateway') ? { gateway: said } : {}) }) {
    const [areas, profiles] = said.split(',');
    writeFileSync(join(at, 'repo/.env'), `A=1\nRUST_AREAS=${areas}\nCOMPOSE_PROFILES=${profiles}\n`);
    writeFileSync(join(at, 'state/broken'), `${broken}\n`);
    for (const [one, how] of Object.entries(runs)) writeFileSync(join(at, 'state', one), `${how}\n`);
  }
  /** The same everywhere, or what differs. */
  function end(): string {
    const text = readFileSync(join(at, 'repo/.env'), 'utf8');
    const said = ['RUST_AREAS', 'COMPOSE_PROFILES'].map((name) => new RegExp(`^${name}=(.*)$`, 'm').exec(text)![1]).join();
    const runs = (one: string) => readFileSync(join(at, 'state', one), 'utf8').trim();
    const gateway = existsSync(join(at, 'state/gateway')) ? 'gateway' : '';
    // The proxy reads only the second one.
    const same = runs('api') === said && runs('proxy').split(',')[1] === said.split(',')[1] && said.split(',')[1] === gateway;
    return same ? said : `.env ${said}, api ${runs('api')}, proxy ${runs('proxy')}, gateway ${gateway}`;
  }

  it.each([
    // .env and what runs, the command, what doesn't come up, how it ends
    [',', 'on', '', 'all,gateway', 0],
    [',', 'alone', '', 'alone,gateway', 0],
    ['all,gateway', 'alone', '', 'alone,gateway', 0],
    ['alone,gateway', 'on', '', 'all,gateway', 0],
    ['alone,gateway', 'off', '', 'off,', 0],
    [',', 'off', '', 'off,', 0],
    [',', 'on', 'gateway', ',', 1],
    ['off,', 'alone', 'gateway', 'off,', 1],
    [',', 'on', 'api=all,gateway', ',', 1],
    ['all,gateway', 'alone', 'api=alone,gateway', 'all,gateway', 1],
    // It ran and doesn't any more: Node does everything, until the next try.
    ['all,gateway', 'on', 'gateway', 'all,', 1],
  ])('%s, then %s, with "%s" broken: %s', (before, command, broken, after, code) => {
    begin(before, broken);
    const run = bash('scripts/rust.sh', command);
    expect([end(), run.status], run.stdout + run.stderr).toEqual([after, code]);
  });

  it.each([
    // .env got its new lines, and not all of the containers.
    ['on', 'all,gateway', { api: ',', proxy: ',' }],
    ['on', 'all,gateway', { api: ',', proxy: ',', gateway: 'all,gateway' }],
    ['alone', 'alone,gateway', { api: ',', proxy: 'alone,gateway', gateway: 'alone,gateway' }],
    ['off', 'off,', { api: 'off,', proxy: 'all,gateway', gateway: 'all,gateway' }],
    ['off', 'off,', { api: 'all,gateway', proxy: 'all,gateway', gateway: 'all,gateway' }],
  ])('%s is finished after a cut: %s', (command, said, runs) => {
    begin(said, '', runs as Record<string, string>);
    const run = bash('scripts/rust.sh', command);
    expect([end(), run.status], run.stdout + run.stderr).toEqual([said, 0]);
  });

  it('reads a line of .env as Docker Compose does, also with a comment behind it', () => {
    const lines = ['gateway', 'gateway # live', 'gateway\t# live', '"gateway" # live', "'gateway' # live", '"gateway"', 'gateway\r'];
    for (const line of lines) {
      writeFileSync(join(at, 'repo/.env'), `COMPOSE_PROFILES=${line}\n`);
      expect(bash('-c', '. scripts/lib/env-file.sh; env_val COMPOSE_PROFILES').stdout.trim(), line).toBe('gateway');
    }
    // No comment: a # in the middle of a word, or between quotes.
    writeFileSync(join(at, 'repo/.env'), 'A=b#c\nB="b #c"\n');
    expect(bash('-c', '. scripts/lib/env-file.sh; env_val A; env_val B').stdout.trim()).toBe('b#c\nb#c');
  });

  describe('an update', () => {
    let before: string;
    beforeEach(() => {
      git('init', '-q', '-b', 'master');
      for (const version of ['one', 'two']) {
        writeFileSync(join(at, 'repo/version'), version);
        git('add', 'scripts', 'version');
        // The first one is older than the image that runs.
        vi.stubEnv('GIT_COMMITTER_DATE', version === 'one' ? '2026-12-01T12:00:00Z' : undefined);
        git('commit', '-q', '-m', version);
      }
      before = git('rev-parse', '--short', 'HEAD~1');
    });

    it.each([
      // Not decided yet: the update does it. Whatever somebody has decided stays.
      [',', '', 'all,gateway'],
      ['off,', '', 'off,'],
      ['none,gateway', '', 'none,gateway'],
      ['alone,gateway', '', 'alone,gateway'],
      // The last try didn't get to its end.
      ['all,', '', 'all,gateway'],
      ['alone,', '', 'alone,gateway'],
      // The gateway, or the api with Rust, doesn't come up: no reason for an update to fail.
      [',', 'gateway', ','],
      ['all,gateway', 'gateway', ','],
      [',', 'api=all,gateway', ','],
    ])('with %s and "%s" broken ends with %s', (said, broken, after) => {
      begin(said, broken);
      const run = bash('scripts/update.sh', '--no-backup');
      expect([end(), run.status], run.stdout + run.stderr).toEqual([after, 0]);
    });

    /** From then on the server fetches its versions, and the newest one isn't there yet. */
    function fetches() {
      git('clone', '-q', '--bare', '.', '../origin.git');
      git('remote', 'add', 'origin', '../origin.git');
      git('fetch', '-q', 'origin');
      git('branch', '-q', '-u', `origin/${git('branch', '--show-current')}`);
      git('reset', '-q', '--hard', 'HEAD~1');
    }

    it('that was cut off while it switched is finished by the next one', () => {
      fetches();
      begin(',', 'cut=gateway');
      const first = bash('scripts/update.sh', '--no-backup');
      expect(git('log', '-1', '--format=%s'), first.stdout + first.stderr).toBe('two');
      expect(end()).toMatch(/^\.env all,gateway, api ,/);
      const run = bash('scripts/update.sh', '--no-backup');
      expect([end(), run.status], run.stdout + run.stderr).toEqual(['all,gateway', 0]);
    });

    it('that fails says how to go back, and that works', () => {
      begin('all,gateway', 'api=all,gateway');
      const run = bash('scripts/update.sh', '--no-backup');
      expect(run.status).toBe(1);
      const [, script, ...words] = /bash (\S+) (--to) (\S+)/.exec(run.stderr)!;
      expect(words).toEqual(['--to', before]);
      begin('all,gateway');
      expect(bash(script!, ...words, '--no-backup').status).toBe(0);
      expect(git('log', '-1', '--format=%s')).toBe('one');
    });

    it('that fails names the version that ran, however many were pushed since', () => {
      for (const version of ['three', 'four']) git('commit', '-q', '--allow-empty', '-m', version);
      begin('all,gateway', 'api=all,gateway', { api: 'off,', proxy: 'off,' });
      expect(bash('scripts/update.sh', '--no-backup').stderr).toContain(`update.sh --to ${before}`);
      // Still so if it is tried again.
      expect(bash('scripts/update.sh', '--no-backup').stderr).toContain(`update.sh --to ${before}`);
    });

    it('takes an exec bit that came or went for no edit', () => {
      fetches();
      begin('all,gateway');
      chmodSync(join(at, 'repo/version'), 0o755);
      const run = bash('scripts/update.sh', '--no-backup');
      expect([git('log', '-1', '--format=%s'), run.status], run.stdout + run.stderr).toEqual(['two', 0]);
    });
  });

  it('the Restart on the admin page builds one image after the other where memory is short', () => {
    begin('all,gateway');
    for (const words of [['init', '-q'], ['commit', '-q', '--allow-empty', '-m', 'one']]) git(...words);
    const restart = () => {
      rmSync(join(at, 'state/built'), { force: true });
      const run = bash('-c', `SCRIPT_DIR=scripts ROOT=.; eval "$(sed -n '/^restart_stack()/,/^}/p' scripts/agent.sh)"; restart_stack`);
      expect(run.status, run.stdout + run.stderr).toBe(0);
      return readFileSync(join(at, 'state/built'), 'utf8');
    };
    writeFileSync(join(at, 'state/memory'), '16000000000');
    expect(restart()).toBe('\n'); // all at once
    writeFileSync(join(at, 'state/memory'), '2000000000');
    expect(restart()).toBe('api\ngateway\nproxy\n');
    // From then on it is the version to go back to.
    expect(readFileSync(join(at, 'repo/.git/zekktris-update-healthy'), 'utf8').trim()).toBe(git('rev-parse', 'HEAD'));
  });

  it('the doctor takes a setting that says nothing for none', () => {
    begin('all,gateway');
    appendFileSync(join(at, 'repo/.env'), 'FCM_PROJECT_ID=\r\nFCM_CLIENT_EMAIL=""\nFCM_PRIVATE_KEY= # later\n');
    const { stdout } = bash('scripts/doctor.sh');
    expect(stdout).toContain('no FCM_* in .env');
    expect(stdout).toContain('FCM not configured');
  });

  it('the doctor gives back an exec bit that is gone, and no other', () => {
    mkdirSync(join(at, 'repo/ops'));
    for (const [file, mode] of Object.entries({ 'ops/had.sh': 0o755, 'ops/never.sh': 0o644 })) writeFileSync(join(at, 'repo', file), '', { mode });
    git('init', '-q');
    git('add', 'ops');
    chmodSync(join(at, 'repo/ops/had.sh'), 0o644);
    expect(bash('-c', `eval "$(sed -n '/^NOEXEC=()/,/^done/p' scripts/doctor.sh)"; echo "\${NOEXEC[*]}"`).stdout).toBe('ops/had.sh\n');
  });

  it.each([
    ['scripts/agent.sh', '^APPDATA=', 'echo "$APPDATA"'],
    ['scripts/backup.sh', '^APPDATA=', 'echo "$APPDATA"'],
    ['scripts/doctor.sh', '^APPDATA=', 'echo "$APPDATA"'],
    ['scripts/restore.sh', '^envval()', 'envval APPDATA_PATH .env'],
    ['install.sh', '^env_get()', 'env_get APPDATA_PATH'],
    ['ops/livekit-guard.sh', '^env_get() {', 'ROOT=. env_get APPDATA_PATH'],
  ])('%s knows the folder of an .env with Windows line ends', (file, from, then) => {
    writeFileSync(join(at, 'repo/.env'), 'A=1\r\nAPPDATA_PATH="/mnt/my data"\r\nB=2\r\n');
    const what = from.endsWith('{') ? `/${from}/,/^}/p` : `/${from}/{p;q;}`;
    expect(bash('-c', `eval "$(sed -n '${what}' "${ROOT}/${file}")"; ${then}`).stdout).toMatch(/^\/mnt\/my data\n?$/);
  });
});

describe('ops/api-entrypoint.sh', () => {
  const runs = (RUST_AREAS: string, GATEWAY: string) => {
    const say = (name: string) => `${name}() { echo "${name} $* \${NODE_ADDRESS:-}"; }`;
    // `exec` finds no functions: here it is only a word.
    const script = readFileSync(join(ROOT, 'ops/api-entrypoint.sh'), 'utf8').replaceAll(/\bexec "\$@"/g, '"$@"; exit');
    return execFileSync('sh', ['-c', `id() { echo 1000; }\n${say('node')}\nzk_server() { echo zk-server "\${NODE_ADDRESS:-}"; }\n${script.replace('set -- zk-server', 'set -- zk_server')}`, 'sh', 'node', 'bin/index.js'], {
      env: { PATH: process.env.PATH, RUST_AREAS, GATEWAY },
      encoding: 'utf8',
    }).trim();
  };

  it('leaves Node out only if nobody would miss it', () => {
    for (const profiles of ['gateway', 'other,gateway', 'gateway,other']) expect(runs('alone', profiles)).toBe('zk-server none');
    for (const profiles of ['', 'other', 'gateway-canary', 'a, gateway']) expect(runs('alone', profiles), profiles).toBe('node bin/index.js');
    for (const areas of ['', 'all', 'off', 'none', 'alone-not', 'messages']) expect(runs(areas, 'gateway'), areas).toBe('node bin/index.js');
  });
});
