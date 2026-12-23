import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { FakeRedis } from './fake-redis.mjs';
const require = createRequire('/Users/adamrpowell94/Desktop/zekktris/apps/api/package.json');
const WebSocket = require('ws'); const postgres = require('postgres');
const DB = 'postgres://test:test@127.0.0.1:5432/zk_sec_smoke';
const SECRET = 'test-only-jwt-secret-minimum-32-characters-long';
const sql = postgres(DB, { max: 2, onnotice: () => {} });
const redis = new FakeRedis(); const rport = await redis.listen(0);
const PORT = 24000 + Math.floor(Math.random() * 900);
const bin = process.env.BIN ?? '/Users/adamrpowell94/Desktop/zekktris/rust/target/debug/zk-gateway';
const gw = spawn(bin, [], { env: { DATABASE_URL: DB, REDIS_URL: `redis://127.0.0.1:${rport}`, JWT_SECRET: SECRET, PORT: String(PORT), HOST: '127.0.0.1', LOG_LEVEL: 'debug', GATEWAY_THREADS: process.env.THREADS ?? '3', ZK_GW_TEST: '1', ZK_GW_TEST_CLOSE_GRACE_MS: '300', ZK_GW_TEST_VOICE_GRACE_MS: '1500', ZK_GW_TEST_RESUME_WINDOW_MS: '3000' } });
gw.stdout.on('data', (d) => process.stdout.write('  gw| ' + String(d).trimEnd().replaceAll('\n', '\n  gw| ') + '\n'));
gw.stderr.on('data', (d) => process.stdout.write('  gw! ' + String(d).trimEnd().replaceAll('\n', '\n  gw! ') + '\n'));
const exited = new Promise((r) => gw.on('exit', (c, s) => r([c, s])));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, what, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await f(); if (v) return v; await wait(10); } throw new Error('timed out: ' + what); };
const b64 = (x) => Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)).toString('base64url');
const token = (sub, sid, exp = 900) => { const now = Math.floor(Date.now() / 1000); const h = b64({ alg: 'HS256', typ: 'JWT' }) + '.' + b64({ sid: String(sid), sub: String(sub), iat: now, exp: now + exp, iss: 'zekktris', aud: 'zekktris-web' }); return h + '.' + createHmac('sha256', SECRET).update(h).digest('base64url'); };
class C {
  constructor(name) { this.name = name; this.got = []; this.ws = new WebSocket(`ws://127.0.0.1:${PORT}/gateway`); this.ws.on('message', (d) => { const s = d.toString(); this.got.push(s); const m = JSON.parse(s); if (m.s) this.s = m.s; if (m.t === 'READY') this.sid = m.d.session_id; }); this.closed = new Promise((r) => this.ws.on('close', (c, why) => { this.close = [c, why.toString()]; r(this.close); })); this.ws.on('error', (e) => { this.err = e.message; }); }
  send(o) { this.ws.send(JSON.stringify(o)); }
  async see(re, ms) { return until(() => this.got.find((x) => re.test(x)), `${this.name} ${re}`, ms); }
}
let failed = 0; const ok = (cond, what) => { console.log((cond ? 'ok   ' : 'FAIL ') + what); if (!cond) failed++; };
try {
  await until(async () => { try { const r = await fetch(`http://127.0.0.1:${PORT}/health/ready`); return r.status === 200; } catch { return false; } }, 'ready', 15000);
  const users = (await sql`select id::text from users order by id limit 2`).map((r) => r.id);
  const [a, b] = users;
  const sids = []; for (const [i, u] of users.entries()) { const id = String(7700000000000000000n + BigInt(i) + BigInt(Date.now()) * 1000n % 1000000000n); sids.push(id); await sql`insert into sessions (id, user_id, refresh_token_hash, expires_at) values (${id}, ${u}, ${'gw-smoke-' + id}, now() + interval '1 day')`; }
  const guild = (await sql`select guild_id::text g from guild_members where user_id = ${a} limit 1`)[0]?.g;
  const chan = guild && (await sql`select id::text from channels where guild_id = ${guild} and type = 'guild_text' and deleted_at is null limit 1`)[0]?.id;
  console.log({ a, b, guild, chan });
  const A = new C('A');
  ok(await A.see(/"op":7/) === '{"op":7,"d":{"heartbeat_interval":30000}}', 'HELLO first');
  A.send({ op: 2, d: { token: token(a, sids[0]), properties: { device: 'web' }, presence: { active: true } } }); A.send({ op: 1, d: { seq: null } });
  const ready = JSON.parse(await A.see(/"t":"READY"/));
  ok(ready.s === 1 && ready.d.user.id === a && ready.d.guilds.length > 0, 'READY');
  console.log('   ', JSON.stringify(ready.d).slice(0, 260));
  ok(/"chosen_status":"online"/.test(await A.see(/"chosen_status"/)), 'own status right after');
  ok(A.got.includes('{"op":8}'), 'heartbeat answered');
  await until(async () => (await sql`select status from users where id = ${a}`)[0].status === 'online', 'row online');
  const B = new C('B'); await B.see(/"op":7/); B.send({ op: 2, d: { token: token(b, sids[1]), presence: { active: true } } }); await B.see(/"t":"READY"/);
  let n = 0; const pub = (t, d, au) => redis.publish('zekktris:gateway', JSON.stringify({ i: 'api-1', t, d, a: au, n: ++n }));
  pub('MESSAGE_CREATE', { id: '1', content: 'hi 🐾' }, { kind: 'channel', channelId: chan, guildId: guild });
  ok(/hi 🐾/.test(await A.see(/MESSAGE_CREATE/)), 'channel event arrives');
  A.send({ op: 3, d: { active: false } });
  await until(async () => (await sql`select status from users where id = ${a}`)[0].status === 'idle', 'row idle');
  ok(true, 'idle after op 3');
  const last = A.s; A.ws.terminate(); await wait(60);
  pub('MESSAGE_CREATE', { id: '2', content: 'missed' }, { kind: 'user', userId: a });
  const A2 = new C('A2'); await A2.see(/"op":7/); A2.send({ op: 4, d: { token: token(a, sids[0]), session_id: A.sid, seq: last, presence: { active: true } } });
  await A2.see(/"t":"RESUMED"/); { const g = A2.got.slice(1).map((x) => JSON.parse(x)); const r = g.findIndex((m) => m.t === 'RESUMED'); const rising = g.every((m, i) => m.s > (i ? g[i - 1].s : last)); const fine = /missed/.test(A2.got[1]) && g.slice(1, r).every((m) => m.t === 'PRESENCE_UPDATE') && rising; ok(fine, 'resumed with what was missed' + (g[0].s === last + 1 ? '' : ` (from ${last} on: ${g.map((m) => m.t + ' ' + m.s)})`)); }
  await until(async () => (await sql`select status from users where id = ${a}`)[0].status === 'online', 'row online again');
  const X = new C('X'); await X.see(/"op":7/); X.send({ op: 4, d: { token: token(a, sids[0]), session_id: 'nope', seq: 1 } }); await X.see(/"op":6/); X.send({ op: 2, d: { token: token(a, sids[0], -5) } }); await X.closed; ok(X.close[0] === 4004 && X.close[1] === 'invalid token', 'expired token refused: ' + X.close);
  redis.publish('zekktris:gateway', JSON.stringify({ i: 'api-1', t: '_zk.internal.force_disconnect', d: { userId: a }, a: { kind: 'user', userId: a }, n: ++n }));
  await A2.closed; ok(A2.close[0] === 4004 && A2.close[1] === 'account disabled', 'forced disconnect: ' + A2.close);
  await until(async () => (await sql`select status from users where id = ${a}`)[0].status === 'offline', 'row offline', 12000); ok(true, 'offline after the graces');
  ok(await B.see(new RegExp(`"user_id":"${a}","status":"offline"`)), 'B told');
  gw.kill('SIGTERM'); await B.closed; ok(B.close[0] === 1001 && B.close[1] === 'server shutting down', 'stop: ' + B.close);
  const [code] = await exited; ok(code === 0, 'exit ' + code);
  ok(redis.unknown.length === 0, 'unknown commands: ' + JSON.stringify(redis.unknown));
  console.log(Object.fromEntries(redis.counts));
  await sql`delete from sessions where refresh_token_hash like 'gw-smoke-%'`;
} catch (e) { console.log('ERROR', e.message); failed++; } finally { gw.kill('SIGKILL'); await sql.end(); await redis.stop(); console.log(failed ? `${failed} FAILED` : 'ALL OK'); process.exit(failed ? 1 : 0); }
