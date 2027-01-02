// A whole Zekktris on this computer for as long as a command runs: the website, its server and the call server, and two
// made-up people who know each other. For a computer that has none, like those of GitHub:
//   node tests/whole.mjs node --test tests/call.mjs
// It needs the packages (pnpm install), the built website (apps/web/dist), an empty database (`DATABASE_URL`) and
// LiveKit's program (`ZK_LIVEKIT`).
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { linux, until } from './app.mjs';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const WEBSITE = 'http://localhost:5173';
const secret = () => randomBytes(32).toString('hex');
const folder = mkdtempSync(join(tmpdir(), 'zk-whole-'));
const inside = (name) => {
  mkdirSync(join(folder, name));
  return join(folder, name);
};

const call = { LIVEKIT_HTTP_URL: 'http://127.0.0.1:7880', LIVEKIT_API_KEY: 'whole', LIVEKIT_API_SECRET: secret() };
// A browser doesn't send its pictures to 127.0.0.1, but to the address the computer has in its network.
const own = Object.values(networkInterfaces()).flat().find((it) => it.family === 'IPv4' && !it.internal)?.address ?? '127.0.0.1';
const config = join(folder, 'livekit.yaml');
writeFileSync(config, JSON.stringify({
  port: 7880,
  rtc: { udp_port: 7882, tcp_port: 7881, node_ip: own, use_external_ip: false },
  keys: { [call.LIVEKIT_API_KEY]: call.LIVEKIT_API_SECRET },
  logging: { level: 'warn' },
}));
const server = {
  NODE_ENV: 'development',
  HOST: '127.0.0.1',
  PUBLIC_URL: WEBSITE,
  LOG_LEVEL: 'warn',
  JWT_SECRET: secret(),
  JWT_REFRESH_SECRET: secret(),
  UPLOAD_DIR: inside('uploads'),
  BACKUP_DIR: inside('backups'),
  CONTROL_DIR: inside('control'),
  LIVEKIT_WS_URL: 'ws://127.0.0.1:7880',
  ...call,
};

/** The server has never run on Windows: it looks for its tables at "/D:/…". This takes the first "/" away. */
const PATHS = `data:text/javascript,${encodeURIComponent(`
  import fs from 'node:fs';
  for (const name of ['existsSync', 'readFileSync']) {
    const real = fs[name];
    fs[name] = (path, ...more) => real(typeof path === 'string' ? path.replace(/^\\/(?=[A-Z]:\\/)/, '') : path, ...more);
  }`)}`;

/** A small window that changes its colour ten times a second. Of a screen on which nothing moves no pictures are sent. */
const MOVES = `
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $window = New-Object Windows.Forms.Form -Property @{ Text = 'Something that moves'; Width = 300; Height = 200; StartPosition = 'Manual'; Left = 700; Top = 480; TopMost = $true }
  $clock = New-Object Windows.Forms.Timer -Property @{ Interval = 100 }
  $clock.add_Tick({ $window.BackColor = [Drawing.Color]::FromArgb((Get-Random 256), (Get-Random 256), (Get-Random 256)) })
  $clock.Start()
  [Windows.Forms.Application]::Run($window)`;

const programs = [];
function run(command, given, { at = folder, env = {} } = {}) {
  const program = spawn(command, given, { cwd: at, env: { ...process.env, ...env }, stdio: 'inherit' });
  programs.push(program);
  return program;
}

/** Makes somebody, and gives a function with which they ask the server. */
async function person(name, password) {
  let token;
  const ask = async (method, path, body) => {
    const headers = { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) };
    const answer = await fetch(`${WEBSITE}/api/v1${path}`, { method, headers, body: body && JSON.stringify(body) });
    if (!answer.ok) throw new Error(`${method} ${path}: ${answer.status} ${await answer.text()}`);
    return answer.json();
  };
  const made = await ask('POST', '/auth/register', { email: `${name}@example.com`, username: name, displayName: name, password, dateOfBirth: '1990-01-01' });
  token = made.accessToken;
  return { id: made.user.id, ask };
}

let code = 1;
try {
  run(process.env.ZK_LIVEKIT, ['--config', config]);
  await until('the call server', async () => (await fetch(call.LIVEKIT_HTTP_URL)).ok);
  run(process.execPath, ['--import', PATHS, '--import', '@zekktris/tsconfig/run', 'src/index.ts'], { at: here('../../apps/api'), env: server });
  const answers = async (at) => (await fetch(`${at}/api/v1/instance/info`)).ok;
  await until('the server', () => answers('http://127.0.0.1:3000'), 60_000);
  run(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--port', '5173', '--strictPort'], { at: here('../../apps/web') });
  await until('the website', () => answers(WEBSITE));

  const password = secret();
  writeFileSync(join(folder, 'password'), password);
  const [sam, kim] = [await person('sam', password), await person('kim', password)];
  await sam.ask('POST', '/users/@me/relationships/friends', { username: 'kim' });
  await kim.ask('POST', '/users/@me/relationships/friends', { username: 'sam' });
  await sam.ask('POST', '/users/@me/channels', { recipientId: kim.id });

  if (process.platform === 'win32') run('powershell', ['-NoProfile', '-Command', MOVES]);
  if (linux) programs.push(await linux.another('Something that moves'));
  const [command, ...given] = process.argv.slice(2);
  const test = run(command, given, {
    at: process.cwd(),
    env: {
      ...call,
      ZK_SERVER: WEBSITE,
      ZK_APP: 'sam@example.com',
      ZK_CHROME: 'kim@example.com',
      ZK_PASSWORD: join(folder, 'password'),
      ZK_CHROME_MODULE: pathToFileURL(here('chrome.mjs')).href,
      ZK_TRACKS: `"${process.execPath}" "${here('tracks.mjs')}"`,
    },
  });
  code = await new Promise((done) => test.on('exit', done));
} finally {
  // Until they are gone they don't let go of the folder.
  const ends = programs.filter((program) => program.exitCode === null).map((program) => once(program, 'exit'));
  for (const program of programs) program.kill();
  await Promise.all(ends);
  rmSync(folder, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
}
process.exit(code ?? 1);
