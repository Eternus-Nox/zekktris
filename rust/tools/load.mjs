// node load.mjs <people> [connects/s] : one run of the real gateway under load; prints one line per phase.
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
import { FakeRedis } from './fake-redis.mjs';
const [people = '1000', rate = '500'] = process.argv.slice(2); const N = Number(people);
const S = new URL('.', import.meta.url).pathname; const T = '/Users/adamrpowell94/Desktop/zekktris/rust/target/release/';
const SECRET = 'test-only-jwt-secret-minimum-32-characters-long'; const b = 400000000000000000n;
const redis = new FakeRedis(); const rport = await redis.listen(0); const P = 24100;
const ports = [P, P + 1, P + 2, P + 3];
const env = { DATABASE_URL: 'postgres://test:test@127.0.0.1:5432/zk_load', REDIS_URL: `redis://127.0.0.1:${rport}`, JWT_SECRET: SECRET, HOST: '127.0.0.1', PORT: String(P), GATEWAY_EXTRA_PORTS: ports.slice(1).join(','), GATEWAY_THREADS: process.env.GW_THREADS ?? '4', LOG_LEVEL: 'info', GATEWAY_CONNECTS_PER_MINUTE_PER_IP: '0', GATEWAY_READY_PER_SECOND: process.env.READY_RATE ?? '600', PATH: process.env.PATH };
const wait = (ms) => new Promise((r) => setTimeout(r, ms)); const logs = []; let gw;
async function start() { gw = spawn(T + 'zk-gateway', [], { env, stdio: ['ignore', 'pipe', 'pipe'] }); gw.stdout.on('data', (d) => logs.push(d)); gw.stderr.on('data', (d) => logs.push(d));
  for (;;) { try { if ((await fetch(`http://127.0.0.1:${P}/health/ready`)).status === 200) break; } catch {} await wait(20); } }
await start();
const ps = () => { const [rss, time] = execFileSync('ps', ['-o', 'rss=,time=', '-p', String(gw.pid)]).toString().trim().split(/\s+/); const [m, s] = time.split(':'); return { rssMB: Math.round(rss / 1024), cpu: Number(m) * 60 + Number(s) }; };
const empty = ps();
const tool = spawn(T + 'zk-load', [], { env: { TARGETS: ports.map((p) => `127.0.0.1:${p}`).join(','), REDIS: `127.0.0.1:${rport}`, JWT_SECRET: SECRET, PEOPLE: S + 'people.txt', GUILD: String(b + 2000000n), CHANNEL: String(b + 2200000n + 1n), THREADS: '3' }, stdio: ['pipe', 'pipe', 'inherit'] });
const lines = createInterface({ input: tool.stdout })[Symbol.asyncIterator]();
let peak = 0; const sampler = setInterval(() => { try { peak = Math.max(peak, ps().rssMB); } catch {} }, 500);
process.on('exit', () => { try { gw.kill('SIGKILL'); } catch {} try { tool.kill('SIGKILL'); } catch {} });
const out = [{ phase: 'started', ...empty }]; console.log(JSON.stringify(out[0]));
async function phase(command) { const before = ps(); const at = Date.now(); peak = 0; tool.stdin.write(command + '\n'); const r = JSON.parse((await lines.next()).value.replace(/"closed":\{(.*?)\},"kinds":\{(.*?)\}\}$/, (_, c, k) => `"closed":${JSON.stringify(c)},"kinds":${JSON.stringify(k)}}`)); const after = ps();
  const line = { phase: command, rssMB: after.rssMB, peakMB: Math.max(peak, after.rssMB), cpuPercent: Math.round((after.cpu - before.cpu) / ((Date.now() - at) / 1000) * 100), seconds: r.seconds, ready: r.ready, resumed: r.resumed, startOver: r.startOver, frames: r.frames, MB: r.megabytes, outOfOrder: r.outOfOrder, signInMs: r.signInMs, arrivalMs: r.arrivalMs, closed: r.closed }; out.push(line); console.log(JSON.stringify(line)); }
await phase(`connect ${N} ${rate}`); await phase('quiet 20'); await phase('say 10 30'); await phase('signal'); await phase(`drop ${Math.floor(N / 10)}`); await phase('quiet 10');
{ const t = Date.now(); const old = gw; const gone = new Promise((r) => old.on('exit', r)); old.kill('SIGTERM'); await gone; await start(); console.log(`restarted in ${Date.now() - t} ms`); await phase(`await ${2 * N + Math.floor(N / 10)} 240`); await phase('quiet 10'); await phase('say 10 20'); }
const health = await (await fetch(`http://127.0.0.1:${P}/health/ready`)).text(); console.log(health.slice(0, 300));
await phase('leave'); clearInterval(sampler); tool.stdin.end();
const t = Date.now(); gw.kill('SIGTERM'); const code = await new Promise((r) => gw.on('exit', r)); console.log(`stopped in ${Date.now() - t} ms, exit ${code}; unknown redis commands ${JSON.stringify(redis.unknown)}`);
const text = Buffer.concat(logs).toString(); const bad = text.split('\n').filter((l) => /"level":"(warn|error)"/.test(l)); console.log(`warnings and errors: ${bad.length}`, bad.slice(0, 5)); console.log(Object.fromEntries(redis.counts));
writeFileSync(`${S}load-${N}.json`, JSON.stringify(out, null, 1)); await redis.stop(); process.exit(0);
