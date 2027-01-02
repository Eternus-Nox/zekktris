// For now: now and then the first page comes late. How often, and what does the browser wait for? ZK_WAY: "new" or "used",
// what it has stored before; or "direct", without looking for a way around.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { PROGRAM, forget, settings, startAt, until, wait } from './app.mjs';
import { server } from './made-up.mjs';

const WAY = process.env.ZK_WAY, SEEN = process.env.ZK_SEEN;
mkdirSync(SEEN, { recursive: true });
const powershell = (command) => execFileSync('powershell', ['-NoProfile', '-Command', `${command}\nexit 0`]).toString().trim();
const busy = () => powershell(`$before = @{}; Get-Process | ForEach-Object { $before[$_.Id] = $_.CPU }; Start-Sleep 1
  Get-Process | Where-Object { $_.CPU - $before[$_.Id] -gt 0.02 } | Sort-Object { $before[$_.Id] - $_.CPU } | Select-Object -First 12 | ForEach-Object { '{0} {1:N2}' -f $_.Name, ($_.CPU - $before[$_.Id]) }`).split(/\r?\n/).join(', ');
const home = await server();
await forget();
const end = Date.now() + Number(process.env.ZK_MINUTES) * 60_000, times = [];
let slow = 0;
while (Date.now() < end) {
  const n = times.length + 1;
  if (WAY !== 'used') await forget();
  settings({ serverUrl: home.origin });
  home.asked.length = 0;
  const net = `${SEEN}\\net-${n}.json`, debug = `${SEEN}\\browser-${n}.txt`;
  const began = Date.now(), said = [];
  const app = startAt(PROGRAM, [], { env: { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--log-net-log=${net} --enable-logging --v=1 --log-file=${debug}${WAY === 'direct' ? ' --no-proxy-server' : ''}` } });
  app.program.stdout.on('data', (data) => said.push(`${Date.now() - began} ${String(data).trim().slice(0, 90)}`));
  let does = '';
  const asked = until('the first page', () => home.asked.length, 90_000).catch(() => null);
  await Promise.race([asked, wait(4_000)]);
  if (!home.asked.length) does = busy();
  await asked;
  const took = (home.asked[0]?.at ?? Date.now()) - began;
  times.push(took);
  await wait(300);
  const { signal } = await app.end();
  await wait(700);
  if (took > 4_000) {
    slow++;
    console.log(`\nSLOW ${n}: the server was asked after ${took} ms, at ${new Date(began).toISOString()} + ${took}${signal ? ', killed' : ''}\n  busy: ${does}\n  ${said.join('\n  ')}`);
  } else if (n > 1) {
    for (const file of [net, debug]) await until('it is gone', () => (rmSync(file, { force: true }), true));
  }
  if (n === 1) console.log(`the first one: ${took} ms, net log ${existsSync(net) && statSync(net).size}, log ${existsSync(debug) && statSync(debug).size}`);
}
times.sort((a, b) => a - b);
console.log(`\n${WAY}: ${slow} of ${times.length} were slow. Half of all took less than ${times[times.length >> 1]} ms, the longest ${times.slice(-6).join(', ')}`);
process.exit(0);
