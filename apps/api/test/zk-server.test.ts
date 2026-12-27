import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A stand-in for zk-server: writes down what it was given and does what the
// file `do` says.
const PROGRAM = `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const say = (line) => appendFileSync(process.env.SAID, line + '\\n');
const what = readFileSync(process.env.DO, 'utf8');
say('start ' + process.env.NODE_ADDRESS + ' ' + process.pid);
if (what === 'end') process.exit(3);
require('node:http').createServer((request, answer) => {
  say('asked ' + request.url);
  if (what !== 'hang') answer.end('ok');
}).listen(process.env.PORT, process.env.HOST.startsWith('::') ? '::1' : '127.0.0.1');
if (what !== 'stay') process.stdin.on('end', () => setTimeout(() => { say('stopped'); process.exit(); }, 100)).resume();
`;

let folder: string;
let zk: typeof import('../src/zkServer');
const takeOver = vi.fn();
const said = () => readFileSync(process.env.SAID!, 'utf8').trim().split('\n').filter(Boolean);
const starts = () => said().filter((line) => line.startsWith('start'));
const does = (what: string) => writeFileSync(process.env.DO!, what);

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), 'zk-server-'));
  const port = await new Promise<number>((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
  vi.stubEnv('ZK_SERVER', join(folder, 'program'));
  vi.stubEnv('SAID', join(folder, 'said'));
  vi.stubEnv('DO', join(folder, 'do'));
  vi.stubEnv('PORT', String(port));
  vi.stubEnv('HOST', '0.0.0.0');
  writeFileSync(process.env.SAID!, '');
  writeFileSync(process.env.ZK_SERVER!, PROGRAM);
  chmodSync(process.env.ZK_SERVER!, 0o755);
  does('answer');
  takeOver.mockReset();
  vi.resetModules();
  zk = await import('../src/zkServer');
});

afterEach(async () => {
  await zk.stopZkServer();
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true });
});

describe('zk-server as a child of the api', () => {
  it('is told where this process is, asked whether it answers, and stopped', async () => {
    zk.startZkServer(takeOver, 300);
    await vi.waitFor(() => expect(said()).toContain('asked /health/rust'), 5_000);
    expect(starts()).toHaveLength(1);
    expect(starts()[0]).toMatch(new RegExp(`^start 127\\.0\\.0\\.1:${Number(process.env.PORT) + 1} `));
    await zk.stopZkServer();
    // Waited for, and not started again.
    expect(said().at(-1)).toBe('stopped');
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(starts()).toHaveLength(1);
  });

  it.each(['', 'localhost', '::', '::1'])('is asked where it listens: HOST=%s', async (host) => {
    vi.stubEnv('HOST', host);
    vi.resetModules();
    zk = await import('../src/zkServer');
    zk.startZkServer(takeOver, 300);
    await vi.waitFor(() => expect(said()).toContain('asked /health/rust'), 5_000);
  });

  it('is not waited for when it hangs', async () => {
    does('stay');
    zk.startZkServer(takeOver, 300);
    await vi.waitFor(() => expect(said()).toContain('asked /health/rust'), 5_000);
    await zk.stopZkServer(300);
    const pid = Number(starts()[0]!.split(' ')[2]);
    expect(() => process.kill(pid, 0)).toThrow(); // it is gone
  });

  it('is started again when it ends', async () => {
    does('end');
    zk.startZkServer(takeOver, 300);
    await vi.waitFor(() => expect(starts()).toHaveLength(2), 5_000);
    does('answer');
    await vi.waitFor(() => expect(said().at(-1)).toBe('asked /health/rust'), 5_000);
    expect(starts()).toHaveLength(3);
    expect(takeOver).not.toHaveBeenCalled();
  });

  it('is left out when it keeps ending', async () => {
    does('end');
    zk.startZkServer(takeOver, 300);
    await vi.waitFor(() => expect(takeOver).toHaveBeenCalledTimes(1), 10_000);
    expect(starts()).toHaveLength(5);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(starts()).toHaveLength(5);
    expect(takeOver).toHaveBeenCalledTimes(1);
  }, 15_000);

  it('is started again when it no longer answers', async () => {
    does('hang');
    zk.startZkServer(takeOver, 300);
    await vi.waitFor(() => expect(starts()).toHaveLength(1), 5_000);
    does('answer');
    await vi.waitFor(() => expect(starts()).toHaveLength(2), 5_000);
    const pid = Number(starts()[0]!.split(' ')[2]);
    expect(() => process.kill(pid, 0)).toThrow(); // it is gone
  });

  it('is left out when it is not there', async () => {
    chmodSync(process.env.ZK_SERVER!, 0o644);
    zk.startZkServer(takeOver, 300);
    expect(takeOver).toHaveBeenCalledTimes(1);
  });

  it('is tried again when it cannot be started, and stopping does not wait for it', async () => {
    writeFileSync(process.env.ZK_SERVER!, '#!/nowhere/at/all\n');
    zk.startZkServer(takeOver, 300);
    await new Promise((resolve) => setTimeout(resolve, 200));
    writeFileSync(process.env.ZK_SERVER!, PROGRAM);
    await vi.waitFor(() => expect(starts()).toHaveLength(1), 5_000);
  });
});

describe('the routes in Rust', () => {
  it('answer the addresses that these routes answer in Node, and no others', async () => {
    const crates = new URL('../../../rust/crates/', import.meta.url);
    const rust = readdirSync(crates, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.includes('/src/areas/') && file.endsWith('.rs'))
      .flatMap((file) => [...readFileSync(new URL(file, crates), 'utf8').matchAll(/^ +([A-Z]+) "(.+?)" => (\w+)/gm)])
      .map(([, method, path, who]) => ({ method: method!, path: path!.replace('*', ':'), isLeftToNode: who === 'node' }))
      // Words before names (routes.rs).
      .sort((a, b) => (a.path.replaceAll(':', '\x7f') < b.path.replaceAll(':', '\x7f') ? -1 : 1));
    const { createApp } = await import('../src/server');
    const node = createApp().routes;

    const unnamed = (path: string) => path.replace(/:\w+/g, ':');
    const first = <R extends { method: string; path: string }>(routes: R[], { method, path }: { method: string; path: string }) => {
      const address = unnamed(path).replaceAll(':', '12');
      const fits = (route: string) => new RegExp(`^${route.replace(/:\w+(?:\{(.+?)\})?/g, (_, form = '[^/]+') => `(${form})`)}$`).test(address);
      return routes.find((route) => route.method === method && fits(route.path));
    };
    expect(new Set(rust.map(({ method }) => method))).toEqual(new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']));
    for (const route of rust) expect(unnamed(first(node, route)?.path ?? ''), `${route.method} ${route.path}`).toBe(unnamed(route.path));
    for (const route of node) {
      const taken = first(rust, route);
      if (taken && !taken.isLeftToNode) expect(unnamed(taken.path), `${route.method} ${route.path}`).toBe(unnamed(route.path));
    }
  });
});
