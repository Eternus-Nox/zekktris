/** The bot that people copy from the guide (/bots) really runs, and listens only to Zekktris. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SECRET = 'zkbsec_test';
const said: Array<{ to: string; as: string | undefined; body: unknown }> = [];
let folder: string, zekktris: Server, bot: ChildProcess, address: string;

const opened = async (server: Server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
};
const tell = (event: unknown, secret = SECRET) => {
  const body = JSON.stringify(event);
  const signature = createHmac('sha256', secret).update(body).digest('hex');
  return fetch(address, { method: 'POST', body, headers: { 'x-zekktris-signature': signature } });
};
const written = (content: string) => ({ type: 'message.create', message: { id: '7', channelId: '5', content } });
const heard = async (count: number) => {
  for (let i = 0; i < 100 && said.length < count; i++) await new Promise((next) => setTimeout(next, 20));
  return said;
};

beforeAll(async () => {
  zekktris = createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    said.push({ to: `${req.method} ${req.url}`, as: req.headers.authorization, body: JSON.parse(body) });
    res.writeHead(201).end('{}');
  });
  const port = await opened(zekktris);
  const free = createServer();
  const own = await opened(free);
  free.close();
  await once(free, 'close');
  address = `http://127.0.0.1:${own}/`;

  const source = await readFile(new URL('../src/app/bot-example.mjs', import.meta.url), 'utf8');
  expect(source).toContain("'https://zekktris.com'");
  folder = await mkdtemp(join(tmpdir(), 'zk-bot-guide-'));
  await writeFile(join(folder, 'bot.mjs'), source.replace('https://zekktris.com', `http://127.0.0.1:${port}`));
  bot = spawn(process.execPath, [join(folder, 'bot.mjs')], {
    env: { BOT_TOKEN: 'zkbot_test', BOT_SECRET: SECRET, PORT: String(own) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await once(bot.stdout!, 'data');
});
afterAll(async () => {
  bot?.kill();
  zekktris?.close();
  if (folder) await rm(folder, { recursive: true, force: true });
});

describe('the bot of the guide', () => {
  it('answers !ping with its token, and nothing else', async () => {
    expect((await tell(written('hello'))).status).toBe(204);
    expect((await tell(written('!ping'))).status).toBe(204);
    expect(await heard(1)).toEqual([
      { to: 'POST /api/v1/channels/5/messages', as: 'Bot zkbot_test', body: { content: 'Pong!', replyToId: '7' } },
    ]);
  });

  it('answers the command /ping, and no other', async () => {
    const before = said.length;
    const ran = (command: string) => ({ type: 'interaction.create', interaction: { command, argText: '', channelId: '6', guildId: '1', invokerId: '2' } });
    expect((await tell(ran('roll'))).status).toBe(204);
    expect((await tell(ran('ping'))).status).toBe(204);
    expect((await heard(before + 1)).slice(before)).toEqual([
      { to: 'POST /api/v1/channels/6/messages', as: 'Bot zkbot_test', body: { content: 'Pong!' } },
    ]);
  });

  it('turns away what Zekktris did not sign', async () => {
    const before = said.length;
    expect((await tell(written('!ping'), 'another secret')).status).toBe(401);
    expect((await fetch(address, { method: 'POST', body: JSON.stringify(written('!ping')) })).status).toBe(401);
    expect((await fetch(address)).status).toBe(401);
    expect(said.length).toBe(before);
  });

  it('is still there after a request that broke off', async () => {
    const broken = request(address, { method: 'POST', headers: { 'content-length': '50' } });
    broken.on('error', () => {});
    broken.write('{"type"');
    await new Promise((next) => setTimeout(next, 50));
    broken.destroy();
    const before = said.length;
    expect((await tell(written('!ping'))).status).toBe(204);
    expect((await heard(before + 1)).length).toBe(before + 1);
  });
});
