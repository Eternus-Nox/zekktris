// The smallest honest stand-in for Redis: real TCP, real RESP2, one shared
// keyspace with expiry, pub/sub in publish order, MULTI/EXEC, and the exact
// Lua scripts Zekktris sends (matched by text; an unknown script is an ERROR,
// never a guess). An unknown command is an error too, so a new use of Redis in
// the code shows up as a failing test and not as a silent pass.
import net from 'node:net';

const norm = (s) => s.replace(/\s+/g, ' ').trim();
const OK = { simple: 'OK' };
const err = (m) => ({ error: m });

export class FakeRedis {
  constructor() {
    this.data = new Map(); // key -> { type, value, expireAt|null }
    this.subs = new Map(); // channel -> Set<conn>
    this.conns = new Set();
    this.counts = new Map(); // command -> n (what the servers really used)
    this.published = []; // { channel, message, at }
    this.unknown = []; // unknown commands/scripts seen: must end empty
    this.paused = false; // accept bytes, answer nothing (a hung Redis)
    this.dropPublish = null; // (channel, message) => boolean: lose this one
    this.onPublish = null; // (channel, message) => void: observer
    this.held = [];
    this.now = () => Date.now();
  }
  listen(port = 0, host = '127.0.0.1') {
    this.server = net.createServer((s) => this.accept(s));
    this.port = port;
    return new Promise((r) => this.server.listen(port, host, () => { this.port = this.server.address().port; r(this.port); }));
  }
  /** Refuse new connections and cut the open ones (Redis stopped). */
  async stop() { const s = this.server; this.server = null; for (const c of this.conns) c.sock.destroy(); if (s) await new Promise((r) => s.close(() => r())); }
  async start() { await this.listen(this.port); }
  /** Cut every open connection; new ones are accepted at once (a blip). */
  cut() { for (const c of [...this.conns]) c.sock.destroy(); }
  pause() { this.paused = true; }
  resume() { this.paused = false; const h = this.held.splice(0); for (const [c, a] of h) this.run(c, a); }
  flushAll() { this.data.clear(); }
  /** Publish as an outside party (the harness): same path as a client's PUBLISH. */
  publish(channel, message) { return this.doPublish(channel, message); }

  accept(sock) {
    const conn = { sock, buf: Buffer.alloc(0), multi: null, subs: new Set(), id: this.conns.size + 1 };
    sock.setNoDelay(true);
    this.conns.add(conn);
    sock.on('data', (d) => { conn.buf = conn.buf.length ? Buffer.concat([conn.buf, d]) : d; this.drain(conn); });
    const gone = () => { this.conns.delete(conn); for (const ch of conn.subs) this.subs.get(ch)?.delete(conn); };
    sock.on('close', gone); sock.on('error', () => {});
  }
  drain(conn) {
    for (;;) {
      const p = parse(conn.buf, 0);
      if (!p) return;
      conn.buf = conn.buf.subarray(p.next);
      if (this.paused) { this.held.push([conn, p.value]); continue; }
      this.run(conn, p.value);
    }
  }
  run(conn, args) {
    if (conn.sock.destroyed) return;
    const cmd = args[0].toUpperCase();
    const label = cmd === 'CLIENT' ? `CLIENT ${args[1].toUpperCase()}` : cmd;
    this.counts.set(label, (this.counts.get(label) ?? 0) + 1);
    let reply;
    if (conn.multi && cmd !== 'EXEC' && cmd !== 'DISCARD') { conn.multi.push(args); reply = { simple: 'QUEUED' }; }
    else if (cmd === 'MULTI') { conn.multi = []; reply = OK; }
    else if (cmd === 'EXEC') { const q = conn.multi ?? []; conn.multi = null; reply = q.map((a) => this.exec(conn, a)); }
    else reply = this.exec(conn, args);
    if (reply !== undefined) conn.sock.write(encode(reply));
    if (cmd === 'QUIT') conn.sock.end();
  }
  live(key, type) {
    const e = this.data.get(key);
    if (!e) return null;
    if (e.expireAt !== null && e.expireAt <= this.now()) { this.data.delete(key); return null; }
    if (type && e.type !== type) throw new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
    return e;
  }
  ensure(key, type, make) { let e = this.live(key, type); if (!e) { e = { type, value: make(), expireAt: null }; this.data.set(key, e); } return e; }
  doPublish(channel, message) {
    this.published.push({ channel, message, at: this.now() });
    if (this.onPublish) this.onPublish(channel, message);
    if (this.dropPublish && this.dropPublish(channel, message)) return 0;
    const set = this.subs.get(channel); let n = 0;
    if (set) for (const c of set) { c.sock.write(encode(['message', channel, message])); n++; }
    return n;
  }
  exec(conn, args) {
    try { return this.cmd(conn, args); } catch (e) { return err(e.message.startsWith('WRONGTYPE') ? e.message : 'ERR ' + e.message); }
  }
  cmd(conn, args) {
    const [c, ...a] = args; const C = c.toUpperCase();
    switch (C) {
      case 'PING': return a.length ? a[0] : { simple: 'PONG' };
      case 'INFO': return '# Server\r\nredis_version:7.2.0\r\n# Persistence\r\nloading:0\r\n';
      case 'SELECT': case 'AUTH': case 'QUIT': return OK;
      case 'CLIENT': return OK; // SETINFO / SETNAME
      case 'SUBSCRIBE': { for (const ch of a) { if (!this.subs.has(ch)) this.subs.set(ch, new Set()); this.subs.get(ch).add(conn); conn.subs.add(ch); conn.sock.write(encode(['subscribe', ch, conn.subs.size])); } return undefined; }
      case 'UNSUBSCRIBE': { for (const ch of a.length ? a : [...conn.subs]) { this.subs.get(ch)?.delete(conn); conn.subs.delete(ch); conn.sock.write(encode(['unsubscribe', ch, conn.subs.size])); } return undefined; }
      case 'PUBLISH': return this.doPublish(a[0], a[1]);
      case 'GET': return this.live(a[0], 'string')?.value ?? null;
      case 'GETDEL': { const v = this.live(a[0], 'string')?.value ?? null; this.data.delete(a[0]); return v; }
      case 'SET': {
        let expireAt = null, nx = false;
        for (let i = 2; i < a.length; i++) { const o = a[i].toUpperCase(); if (o === 'NX') nx = true; else if (o === 'EX') expireAt = this.now() + Number(a[++i]) * 1000; else if (o === 'PX') expireAt = this.now() + Number(a[++i]); else throw new Error('syntax error'); }
        if (nx && this.live(a[0])) return null;
        this.data.set(a[0], { type: 'string', value: a[1], expireAt }); return OK;
      }
      case 'DEL': { let n = 0; for (const k of a) if (this.live(k)) { this.data.delete(k); n++; } return n; }
      case 'EXISTS': { let n = 0; for (const k of a) if (this.live(k)) n++; return n; }
      case 'PEXPIRE': case 'EXPIRE': { const e = this.live(a[0]); if (!e) return 0; e.expireAt = this.now() + Number(a[1]) * (C === 'EXPIRE' ? 1000 : 1); return 1; }
      case 'PTTL': case 'TTL': { const e = this.live(a[0]); if (!e) return -2; if (e.expireAt === null) return -1; const ms = e.expireAt - this.now(); return C === 'TTL' ? Math.ceil(ms / 1000) : ms; }
      case 'INCR': { const e = this.ensure(a[0], 'string', () => '0'); e.value = String(BigInt(e.value) + 1n); return Number(e.value); }
      case 'HSET': { const e = this.ensure(a[0], 'hash', () => new Map()); let n = 0; for (let i = 1; i < a.length; i += 2) { if (!e.value.has(a[i])) n++; e.value.set(a[i], a[i + 1]); } return n; }
      case 'HSETNX': { const e = this.ensure(a[0], 'hash', () => new Map()); if (e.value.has(a[1])) return 0; e.value.set(a[1], a[2]); return 1; }
      case 'HGET': return this.live(a[0], 'hash')?.value.get(a[1]) ?? null;
      case 'HEXISTS': return this.live(a[0], 'hash')?.value.has(a[1]) ? 1 : 0;
      case 'HGETALL': { const e = this.live(a[0], 'hash'); return e ? [...e.value].flat() : []; }
      case 'HDEL': { const e = this.live(a[0], 'hash'); if (!e) return 0; let n = 0; for (const f of a.slice(1)) if (e.value.delete(f)) n++; if (e.value.size === 0) this.data.delete(a[0]); return n; }
      case 'HINCRBY': { const e = this.ensure(a[0], 'hash', () => new Map()); const v = BigInt(e.value.get(a[1]) ?? '0') + BigInt(a[2]); e.value.set(a[1], String(v)); return Number(v); }
      case 'SADD': { const e = this.ensure(a[0], 'set', () => new Set()); let n = 0; for (const m of a.slice(1)) if (!e.value.has(m)) { e.value.add(m); n++; } return n; }
      case 'SPOP': { const e = this.live(a[0], 'set'); if (!e) return a[1] === undefined ? null : []; const out = [...e.value].slice(0, a[1] === undefined ? 1 : Number(a[1])); for (const m of out) e.value.delete(m); if (e.value.size === 0) this.data.delete(a[0]); return a[1] === undefined ? out[0] : out; }
      case 'SCARD': return this.live(a[0], 'set')?.value.size ?? 0;
      case 'EVAL': return this.eval(a[0], Number(a[1]), a.slice(2));
      default: this.unknown.push(args.slice(0, 3).join(' ')); throw new Error(`unknown command '${c}'`);
    }
  }
  /** Atomic by construction: one JS turn, no await. */
  eval(script, nkeys, rest) {
    const K = rest.slice(0, nkeys), V = rest.slice(nkeys); const r = (...x) => this.cmd(null, x.map(String));
    const s = norm(script);
    if (s === SCRIPT.window) { const n = r('INCR', K[0]); if (n === 1) r('PEXPIRE', K[0], V[0]); return [n, r('PTTL', K[0])]; }
    if (s === SCRIPT.leaderRenew) return r('GET', K[0]) === V[0] ? r('PEXPIRE', K[0], V[1]) : 0;
    if (s === SCRIPT.leaderRelease) return r('GET', K[0]) === V[0] ? r('DEL', K[0]) : 0;
    if (s === SCRIPT.replayPut) { r('HSET', K[0], 'v', V[0], 'n', 0); r('EXPIRE', K[0], V[1]); return 1; }
    if (s === SCRIPT.replaySpend) { if (r('EXISTS', K[0]) === 0) return 0; const n = r('HINCRBY', K[0], 'n', 1); if (n >= Number(V[0])) r('DEL', K[0]); return n > Number(V[0]) ? 0 : 1; }
    if (s === SCRIPT.replayNote) { const cap = Number(V[2]); if (r('SCARD', K[0]) >= cap) return cap; r('SADD', K[0], V[0]); if (r('TTL', K[0]) < 0) r('EXPIRE', K[0], V[1]); return r('SCARD', K[0]); }
    this.unknown.push('EVAL ' + s.slice(0, 80)); throw new Error('unknown script');
  }
}

const SCRIPT = {
  window: norm(`local c = redis.call('INCR', KEYS[1]) if c == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end return {c, redis.call('PTTL', KEYS[1])}`),
  leaderRenew: norm(`if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`),
  leaderRelease: norm(`if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`),
  replayPut: norm(`redis.call('HSET', KEYS[1], 'v', ARGV[1], 'n', 0) redis.call('EXPIRE', KEYS[1], ARGV[2]) return 1`),
  replaySpend: norm(`if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end local n = redis.call('HINCRBY', KEYS[1], 'n', 1) local cap = tonumber(ARGV[1]) if n >= cap then redis.call('DEL', KEYS[1]) end if n > cap then return 0 end return 1`),
  replayNote: norm(`local cap = tonumber(ARGV[3]) if redis.call('SCARD', KEYS[1]) >= cap then return cap end redis.call('SADD', KEYS[1], ARGV[1]) if redis.call('TTL', KEYS[1]) < 0 then redis.call('EXPIRE', KEYS[1], ARGV[2]) end return redis.call('SCARD', KEYS[1])`),
};

/** One RESP array of bulk strings, or null if more bytes are needed. */
function parse(buf, at) {
  const line = (i) => { const j = buf.indexOf('\r\n', i); return j < 0 ? null : [buf.toString('latin1', i, j), j + 2]; };
  const h = line(at); if (!h) return null;
  if (h[0][0] !== '*') throw new Error('inline command not supported: ' + h[0]);
  let i = h[1]; const out = [];
  for (let k = Number(h[0].slice(1)); k > 0; k--) {
    const l = line(i); if (!l) return null; const n = Number(l[0].slice(1));
    if (buf.length < l[1] + n + 2) return null;
    out.push(buf.toString('utf8', l[1], l[1] + n)); i = l[1] + n + 2;
  }
  return { value: out, next: i };
}
function encode(v) {
  if (v === null) return '$-1\r\n';
  if (typeof v === 'number') return `:${v}\r\n`;
  if (Array.isArray(v)) return `*${v.length}\r\n` + v.map(encode).join('');
  if (typeof v === 'object') return v.error ? `-${v.error}\r\n` : `+${v.simple}\r\n`;
  return `$${Buffer.byteLength(v)}\r\n${v}\r\n`;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const r = new FakeRedis(); const port = await r.listen(Number(process.argv[2] ?? 16379));
  console.log('fake redis on', port);
  const report = () => { console.log(JSON.stringify({ counts: Object.fromEntries([...r.counts].sort()), unknown: r.unknown, published: r.published.length })); };
  process.on('SIGUSR2', report); process.on('SIGTERM', () => { report(); process.exit(0); });
}
