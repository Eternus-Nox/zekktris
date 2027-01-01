/** What people copy from docs/WEBHOOKS.md really posts, and waits when it is told to. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXAMPLES = fileURLToPath(new URL('../../../docs/examples/', import.meta.url));
const has = (program: string) => spawnSync(program, ['--version']).status === 0;
const got: Array<{ to: string; kind: string | undefined; body: Record<string, unknown> }> = [];
let zekktris: Server, address: string, folder: string;
/** What the server answers, one after the other; then 204. */
let answers: number[] = [];

beforeAll(async () => {
  zekktris = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    got.push({ to: `${req.method} ${req.url}`, kind: req.headers['content-type'], body: JSON.parse(body) });
    const status = answers.shift() ?? 204;
    res.writeHead(status, status === 429 ? { 'retry-after': '1' } : {}).end(status === 204 ? undefined : 'no');
  });
  zekktris.listen(0, '127.0.0.1');
  await once(zekktris, 'listening');
  address = `http://127.0.0.1:${(zekktris.address() as AddressInfo).port}/api/webhooks/1/test`;
  folder = await mkdtemp(join(tmpdir(), 'zk-webhook-guide-'));
});
afterAll(async () => {
  zekktris?.close();
  if (folder) await rm(folder, { recursive: true, force: true });
});
beforeEach(() => {
  got.length = 0;
  answers = [];
});

const run = async (program: string, args: string[], more: Record<string, string> = {}) => {
  const started = spawn(program, args, { env: { PATH: process.env.PATH, ZEKKTRIS_WEBHOOK: address, ...more }, stdio: 'ignore' });
  return (await once(started, 'exit'))[0] as number;
};
const posted = (body: unknown) => ({ to: 'POST /api/webhooks/1/test', kind: 'application/json', body });

describe.skipIf(!has('curl'))('the shell script', () => {
  const script = join(EXAMPLES, 'backup-finished.sh');

  it('saves a folder and says how large the archive is', async () => {
    expect(await run('sh', [script, EXAMPLES, folder])).toBe(0);
    expect((await readdir(folder)).filter((name) => /^backup-\d{4}-\d\d-\d\d\.tar\.gz$/.test(name))).toHaveLength(1);
    expect(got).toEqual([posted({ username: 'Backup', content: expect.stringMatching(/^The backup is done: +[\d.]+[BKMG]?\.$/) })]);
  });

  it('says that it failed, and fails too', async () => {
    expect(await run('sh', [script, join(folder, 'nothing-here'), folder])).toBe(1);
    expect(got).toEqual([posted({ username: 'Backup', content: '**The backup failed.** Please look at the server.' })]);
  });

  it('tries again when it was too fast', async () => {
    answers = [429];
    expect(await run('sh', [script, EXAMPLES, folder])).toBe(0);
    expect(got).toHaveLength(2);
  });
});

describe.skipIf(!has('python3'))('the Python example', () => {
  const say = (text: string) => run('python3', [join(EXAMPLES, 'webhook.py'), text]);

  it('posts, whatever is in the text', async () => {
    expect(await say('"Hello"\nWörld')).toBe(0);
    expect(got).toEqual([posted({ username: 'Python', content: '"Hello"\nWörld' })]);
  });

  it('tries again when it was too fast, and only then', async () => {
    answers = [429];
    expect(await say('a')).toBe(0);
    expect(got).toHaveLength(2);
    answers = [401];
    expect(await say('a')).toBe(1);
    expect(got).toHaveLength(3);
  });
});

describe('the Node example', () => {
  const say = (text: string) => run(process.execPath, [join(EXAMPLES, 'webhook.mjs'), text]);

  it('posts a card', async () => {
    expect(await say('Version 2.1')).toBe(0);
    expect(got).toEqual([posted({ username: 'Releases', embeds: [expect.objectContaining({ title: 'Version 2.1', color: 3066993 })] })]);
  });

  it('tries again when it was too fast, and only then', async () => {
    answers = [429];
    expect(await say('a')).toBe(0);
    expect(got).toHaveLength(2);
    answers = [401];
    expect(await say('a')).toBe(1);
    expect(got).toHaveLength(3);
  });
});

describe.skipIf(!has('jq') || !has('curl'))('the GitHub Action', () => {
  it('posts what was pushed, and runs nothing that stands in a commit message', async () => {
    const action = await readFile(join(EXAMPLES, 'github-action.yml'), 'utf8');
    const script = action.split('        run: |\n')[1]!.replace(/^ {10}/gm, '');
    const what = `fix: "quotes"\n$(touch ${folder}/ran) \`touch ${folder}/ran\``;
    expect(await run('bash', ['-eo', 'pipefail', '-c', script], { WHO: 'sam', WHAT: what, LINK: 'https://example.com/1' })).toBe(0);
    expect(got).toEqual([posted({ username: 'GitHub', embeds: [{ title: 'sam pushed', description: what, url: 'https://example.com/1' }] })]);
    expect(await readdir(folder)).not.toContain('ran');
  });
});
