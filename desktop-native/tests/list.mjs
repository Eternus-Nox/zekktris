// For now: how often does it hang when the list of what can be shared is closed? ZK_WAY: what the app does about it.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { hand, screen, wait } from './app.mjs';
import { server } from './made-up.mjs';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
const PROGRAM = here('../target/release/zekktris-desktop.exe');
const FOLDER = `${process.env.LOCALAPPDATA}/com.zekktris.desktop`;
const powershell = (...what) => execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...what]).toString().trim();
powershell('-Command', 'Set-DisplayResolution -Width 1920 -Height 1080 -Force; Start-Sleep 2');
const other = spawn('charmap.exe');
const home = await server();
home.pages['/'] = (_, answer) => answer.writeHead(200, { 'content-type': 'text/html' }).end(`<title>At home</title>
  <body style="margin:0"><button style="position:fixed;inset:0;width:100%;height:100%;font:32px system-ui">Show my screen</button>
  <script>
    let asked = 0, answers = 0;
    document.querySelector('button').onclick = () => {
      asked++;
      navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }).catch(() => {}).finally(() => answers++);
    };
    setInterval(() => fetch('/alive/' + asked + '/' + answers), 500);
  </script>`);
const alive = () => home.asked.filter(({ path }) => path.startsWith('/alive')).at(-1);

const end = Date.now() + Number(process.env.ZK_MINUTES) * 60_000;
let rounds = 0, hangs = 0, program;
const begin = async () => {
  mkdirSync(FOLDER, { recursive: true });
  writeFileSync(`${FOLDER}/zekktris-desktop.json`, JSON.stringify({ serverUrl: home.origin, windowBounds: { x: 4, y: 4, width: 1900, height: 1000 } }));
  home.asked.length = 0;
  program = spawn(PROGRAM, [], { stdio: 'ignore' });
  for (let time = 0; time < 300 && !alive(); time++) await wait(200);
  await hand('press', 700, 20);
  await wait(500);
};
await begin();
while (Date.now() < end) {
  await hand('again', 1000, 800, 5);
  rounds += 5;
  const since = Date.now();
  while (Date.now() - since < 12_000 && !(alive().at > since)) await wait(200);
  if (alive().at > since) {
    // One that is still open takes the next click.
    const [, , asked, answers] = alive().path.split('/');
    if (asked !== answers) powershell('-Command', `Add-Type -AssemblyName System.Windows.Forms; [Windows.Forms.SendKeys]::SendWait('{ESC}')`);
    continue;
  }
  hangs++;
  console.log(`\nIT HANGS in the rounds ${rounds - 4} to ${rounds}. The last word: ${alive().path} at ${new Date(alive().at).toISOString()}, now ${new Date().toISOString()}`);
  console.log(powershell('-File', here('waits.ps1'), program.pid));
  screen(`it hangs ${hangs}`);
  powershell('-Command', `Get-CimInstance Win32_Process -Filter "ParentProcessId=${program.pid}" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }; Stop-Process -Name msedgewebview2, zekktris-desktop -Force -ErrorAction SilentlyContinue; exit 0`);
  await wait(2_000);
  for (let time = 0; time < 50; time++) try { rmSync(FOLDER, { recursive: true, force: true }); break; } catch { await wait(200); }
  await begin();
}
console.log(`\n${process.env.ZK_WAY}: ${hangs} times in ${rounds} rounds`);
screen('the last one');
process.exit(0);
