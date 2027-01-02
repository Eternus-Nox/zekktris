// For now: the app of today and the new one, one after the other at the same place, in the same moments. With a whole Zekktris
// around them:  node tests/whole.mjs node tests/beside.mjs
import { spawn } from 'node:child_process';
import { createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { forget, hand, settings, start, until, wait } from './app.mjs';

const { ZK_SERVER: SERVER, ZK_APP: MAIL, ZK_CHROME: OTHER, ZK_SEEN } = process.env;
const password = readFileSync(process.env.ZK_PASSWORD, 'utf8').trim();
const SEEN = `${ZK_SEEN}\\beside`;
mkdirSync(SEEN, { recursive: true });
const powershell = (command) => execFileSync('powershell', ['-NoProfile', '-Command', `${command}\nexit 0`]).toString().trim();
const PLACE = { x: 60, y: 40, width: 1280, height: 800 };
const here = (path) => fileURLToPath(new URL(path, import.meta.url));

const picture = (name, [x, y, width, height] = [40, 20, 1320, 840]) =>
  powershell(`Add-Type -AssemblyName System.Drawing
    $one = New-Object Drawing.Bitmap ${width}, ${height}
    [Drawing.Graphics]::FromImage($one).CopyFromScreen(${x}, ${y}, 0, 0, $one.Size)
    $one.Save('${SEEN}\\${name}.png')`);

// ── The two apps ──

const OLD = process.env.ZK_OLD;
const OLD_DATA = `${process.env.APPDATA}\\zekktris-desktop`;
async function old(of, ...given) {
  mkdirSync(OLD_DATA, { recursive: true });
  writeFileSync(`${OLD_DATA}\\zekktris-desktop.json`, JSON.stringify(of));
  const program = spawn(OLD, ['--remote-debugging-port=9333', ...given], { stdio: 'ignore' });
  let line, last = 0;
  const waiting = new Map();
  const js = async (script, of = (it) => it.type === 'page' && !it.url.startsWith('file:')) => {
    const all = await (await fetch('http://127.0.0.1:9333/json')).json();
    const page = all.find(of);
    if (line?.url !== page.webSocketDebuggerUrl) {
      line?.close();
      line = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise((yes, no) => Object.assign(line, { onopen: yes, onerror: no }));
      line.onmessage = ({ data }) => {
        const { id, result } = JSON.parse(data);
        waiting.get(id)?.(result?.result?.value);
        waiting.delete(id);
      };
    }
    return new Promise((done) => {
      waiting.set(++last, done);
      line.send(JSON.stringify({ id: last, method: 'Runtime.evaluate', params: { expression: script, awaitPromise: true, returnByValue: true, userGesture: true } }));
    });
  };
  return {
    name: 'old',
    program,
    js,
    end: async () => {
      line?.close();
      powershell('Stop-Process -Name Zekktris -Force -ErrorAction SilentlyContinue');
      await wait(1_500);
    },
  };
}
async function fresh(of, ...given) {
  settings(of);
  const app = start(...given);
  return { name: 'new', program: app.program, js: app.js, end: () => app.end() };
}

// ── What both do ──

const write = (field, text) => `(() => {
  const field = ${field};
  if (!field) return false;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(text)});
  return field.dispatchEvent(new Event('input', { bubbles: true }));
})()`;
const press = (app, words) => app.js(`(() => {
  const says = (e) => [e.getAttribute('aria-label'), e.title, e.textContent].some((text) => text && ${words}.test(text.trim()));
  const button = [...document.querySelectorAll('button, [role=button], a')].find((e) => e.offsetParent !== null && says(e));
  button?.click();
  return !!button;
})()`);
const keys = (what) => powershell(`Add-Type -AssemblyName System.Windows.Forms; [Windows.Forms.SendKeys]::SendWait('${what}')`);
const [X, Y] = [PLACE.x, PLACE.y];
const on = (right, down, how) => hand('press', X + right, Y + down, ...(how ? [how] : []));

const api = async (method, path, body, token) => {
  const headers = { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) };
  const answer = await fetch(`${SERVER}/api/v1${path}`, { method, headers, body: body && JSON.stringify(body) });
  return answer.json().catch(() => null);
};
async function theirChat() {
  const { accessToken: token } = await api('POST', '/auth/login', { email: MAIL, password });
  const chats = await api('GET', '/users/@me/channels', undefined, token);
  const chat = (chats.channels ?? chats).find((c) => c.recipients?.some((r) => r.username?.startsWith(OTHER.split('@')[0])));
  const salt = chat.e2eeSalt ?? randomBytes(16).toString('base64');
  const key = pbkdf2Sync(password, Buffer.from(salt, 'base64'), 250_000, 32, 'sha256');
  const proof = (of) => createHash('sha256').update(Buffer.concat([key, Buffer.from(of)])).digest('base64');
  if (!chat.e2eeSalt) await api('PUT', `/users/@me/channels/${chat.id}/e2ee-enable`, { salt, verifier: proof('zkE2EE/verify-v2'), purgeProof: proof('zkE2EE/purge-v1') }, token);
  return { id: chat.id, key: key.toString('base64') };
}

const TASKBAR = 'Shell_TrayWnd';
const ARROW = 'Hidden Icons|Chevron';
const there = (window, name) => hand('find', window, name, '-Seconds', '1').catch(() => null);

/** Where the window is, as Windows sees it. */
const place = async (app) =>
  (await hand('windows')).split(/\r?\n/).filter((line) => line.startsWith(`${app.program.pid} `)).map((line) => line.replace(/^\d+ /, '')).join(' | ');

/** A moment that fails leaves the others alone. */
async function moment(app, name, run, where) {
  try {
    await run();
    picture(`${name}-${app.name}`, where);
    console.log(`${app.name}: ${name} ${await place(app)}`);
  } catch (error) {
    console.log(`${app.name}: ${name} FAILED: ${error.message.slice(0, 300)}`);
    picture(`${name}-${app.name}-failed`, [0, 0, 1920, 1080]);
  }
}

/** The website lets no style in that stands in the markup. */
const TEXT = `void (() => {
  document.querySelector('#root').style.display = 'none';
  const all = document.createElement('div');
  all.id = 'try';
  const add = (kind, style, more) => all.append(Object.assign(document.createElement(kind), more, { style: 'position:fixed;left:40px;margin:0;font-size:30px;' + style }));
  add('textarea', 'top:60px;width:600px;height:200px;color:#000;background:#fff', { value: 'some good words ' });
  add('p', 'top:300px;color:#fff;user-select:text', { textContent: 'words to read' });
  add('a', 'top:400px', { textContent: 'a link', href: 'https://example.com' });
  add('img', 'top:470px;width:100px', { src: '/icon-192.png' });
  document.body.append(all);
})()`;

async function everything(make, chat) {
  let app = await make({ serverUrl: SERVER, windowBounds: PLACE });
  const shot = (name, run, where) => moment(app, name, run, where);
  const js = (script) => app.js(script);
  const loaded = () => until('the website', () => js(`document.readyState === 'complete' && !!document.querySelector('#root > *')`), 40_000);
  await shot('01-sign-in', async () => {
    await until('the page to sign in', () => js(`!!document.querySelector('input[type=password]')`), 40_000);
    await wait(2_000);
  });
  await shot('02-signed-in', async () => {
    await js(write(`[...document.querySelectorAll('input')].find((i) => !['password', 'checkbox'].includes(i.type))`, MAIL));
    await js(write(`document.querySelector('input[type=password]')`, password));
    await js(`document.querySelector('form').requestSubmit()`);
    await until('inside', () => js(`!/login/.test(location.pathname) && document.readyState === 'complete'`));
    await wait(3_000);
  });
  await shot('03-chat', async () => {
    await js(`localStorage.setItem('zekktris.e2ee.shared.${chat.id}.v2', ${JSON.stringify(chat.key)})`);
    await js(`void (location.href = '/channels/@me/${chat.id}')`);
    await wait(1_500);
    await loaded();
    await wait(2_500);
  });
  await shot('04-another-in-front', async () => {
    const other = spawn('powershell', ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Windows.Forms
      $form = New-Object Windows.Forms.Form -Property @{ Text = 'Another window'; StartPosition = 'Manual'; Left = 700; Top = 420; Width = 600; Height = 300 }
      $form.Add_Shown({ $form.Activate() }); $form.ShowDialog()`], { stdio: 'ignore' });
    await hand('find', 'Another window', 'Another window');
    await hand('press', 1000, 600);
    await wait(500);
    picture(`04-another-in-front-${app.name}`);
    other.kill();
    await wait(500);
    await on(640, 16);
  });
  for (const [name, x] of [['close', 23], ['maximize', 69]]) {
    await shot(`05-mouse-over-${name}`, async () => {
      powershell(`Add-Type -AssemblyName System.Windows.Forms; [Windows.Forms.Cursor]::Position = New-Object Drawing.Point ${X + 1280 - x}, ${Y + 16}`);
      await wait(1_500);
    }, [X + 980, Y - 10, 320, 90]);
  }
  await shot('06-maximized', async () => {
    await on(1280 - 69, 16);
    await wait(1_000);
  }, [0, 0, 1920, 1080]);
  await hand('press', 1920 - 69, 16);
  await wait(800);
  await app.end();
  app = await make({ serverUrl: SERVER, windowBounds: PLACE });
  await loaded();
  await js(`void (location.href = '/channels/@me/${chat.id}')`);
  await wait(1_500);
  await loaded();
  await wait(2_500);
  await shot('07-double-click', async () => {
    await on(640, 16, 'twice');
    await wait(1_000);
  }, [0, 0, 1920, 1080]);
  await hand('press', 960, 16, 'twice');
  await wait(800);
  await shot('08-menu-of-the-window', async () => {
    await on(640, 16, 'right');
    await wait(800);
  });
  keys('{ESC}');
  for (const theme of ['sunset', 'amethyst-oled']) {
    await shot(`09-theme-${theme}`, async () => {
      await js(`localStorage.setItem('zk-theme', '${theme}')`);
      await js('void location.reload()');
      await wait(1_500);
      await loaded();
      await wait(2_500);
    });
  }
  await shot('10-zoom', async () => {
    await on(640, 400);
    keys('^{+}');
    await wait(300);
    keys('^{+}');
    await wait(1_200);
  });
  keys('^0');
  await wait(500);
  await shot('11-full-screen', async () => {
    keys('{F11}');
    await wait(1_500);
  }, [0, 0, 1920, 1080]);
  keys('{F11}');
  await wait(1_000);
  await shot('12-server-window', async () => {
    await js('void zekktris.openServerPicker()');
    await wait(2_500);
  });
  await shot('13-server-window-wrong', async () => {
    keys('127.0.0.1:9{ENTER}');
    await wait(4_000);
  });
  await shot('14-server-window-closed', async () => {
    keys('%{F4}');
    await wait(1_000);
  });
  await shot('15-question', async () => {
    await js(`void setTimeout(() => confirm('Delete this message?'), 50)`);
    await wait(1_500);
  });
  keys('{ESC}');
  await wait(500);
  await shot('16-message', async () => {
    await js(`void setTimeout(() => alert('This computer is too old for that.'), 50)`);
    await wait(1_500);
  });
  keys('{ESC}');
  await wait(500);
  await js(TEXT);
  await shot('17-menu-in-a-field', async () => {
    await on(300, 200);
    await on(300, 200, 'right');
    await wait(1_000);
  });
  keys('{ESC}');
  await shot('18-menu-of-selected-text', async () => {
    await on(100, 80, 'twice');
    await on(100, 80, 'right');
    await wait(1_000);
  });
  keys('{ESC}');
  await on(500, 200);
  keys('^{END}');
  keys('a wrongg word ');
  await shot('20-menu-of-text-to-read', async () => {
    await on(80, 350, 'twice');
    await on(80, 350, 'right');
    await wait(1_000);
  });
  keys('{ESC}');
  await shot('21-menu-of-a-link', async () => {
    await on(80, 420, 'right');
    await wait(1_000);
  });
  keys('{ESC}');
  await shot('22-menu-of-a-picture', async () => {
    await on(90, 520, 'right');
    await wait(1_000);
  });
  keys('{ESC}');
  await shot('19-menu-of-a-wrong-word', async () => {
    await on(310, 80, 'right');
    await wait(1_500);
  });
  keys('{ESC}');
  await shot('23-video', async () => {
    await js(`document.getElementById('try').requestFullscreen().then(() => true)`);
    await wait(1_500);
  }, [0, 0, 1920, 1080]);
  keys('{ESC}');
  await wait(1_000);
  await js(`void (document.getElementById('try').remove(), document.querySelector('#root').style.display = '')`);
  await shot('24-calling', async () => {
    await press(app, '/^start (a )?call/i');
    await wait(4_000);
  });
  await press(app, '/^(leave call|hang up|cancel)/i');
  await wait(1_000);
  await shot('25-unread-in-the-taskbar', async () => {
    await js(`void (document.title = '(3) Somebody · Zekktris')`);
    await wait(1_500);
  }, [0, 1020, 1920, 60]);
  await shot('26-menu-of-the-taskbar', async () => {
    await hand('click', TASKBAR, '(Somebody · Zekktris|^Zekktris).* - ', 'right');
    await wait(1_500);
  }, [400, 560, 1120, 520]);
  keys('{ESC}');
  await shot('27-tray', async () => {
    if (!(await there('Overflow', '.'))) await hand('click', TASKBAR, ARROW);
    await wait(1_000);
    console.log(await hand('list', 'Overflow'));
  }, [1400, 700, 520, 380]);
  await shot('28-menu-of-the-tray', async () => {
    // The newest icon is the first one.
    const [, x, y, wide, high] = (await hand('list', 'Overflow')).match(/^Button .* at (\d+),(\d+),(\d+),(\d+)/m).map(Number);
    await hand('press', x + wide / 2, y + high / 2, 'right');
    await wait(1_200);
  }, [1200, 560, 720, 520]);
  keys('{ESC}');
  keys('{ESC}');
  if (app.name === 'old') await shot('29-notification', async () => {
    powershell(`New-Item -Force 'HKCU:\\Software\\Classes\\AppUserModelId\\com.zekktris.desktop' | New-ItemProperty -Name DisplayName -Value Zekktris -Force`);
    if (await there(TASKBAR, 'Do not disturb on')) {
      await hand('click', TASKBAR, '^Notifications');
      await hand('click', 'Experience Host', '^Do Not Disturb$');
      await wait(700);
      keys('{ESC}');
      await wait(700);
    }
    await js(`void new Notification('Kim', { body: 'hello there', icon: document.querySelector('link[rel="apple-touch-icon"]')?.href, silent: true })`);
    await wait(2_000);
  }, [1400, 700, 520, 380]);
  await app.end();

  app = await make({ serverUrl: 'http://127.0.0.1:1111', windowBounds: PLACE });
  await shot('30-no-connection', () => wait(5_000), [0, 0, 1920, 1080]);
  await app.end();
}

/** The same where somebody has set Windows itself to dark. */
async function inTheDark(make, chat) {
  const app = await make({ serverUrl: SERVER, windowBounds: PLACE });
  const shot = (name, run, where) => moment(app, name, run, where);
  await wait(3_000);
  await app.js(`void (location.href = '/channels/@me/${chat.id}')`);
  await wait(5_000);
  await shot('40-dark-menu-of-the-window', async () => {
    await on(640, 16, 'right');
    await wait(800);
  });
  keys('{ESC}');
  await shot('41-dark-question', async () => {
    await app.js(`void setTimeout(() => confirm('Delete this message?'), 50)`);
    await wait(1_500);
  });
  keys('{ESC}');
  await wait(500);
  await app.js(TEXT);
  await shot('42-dark-menu-in-a-field', async () => {
    await on(100, 80, 'twice');
    await on(100, 80, 'right');
    await wait(1_000);
  });
  keys('{ESC}');
  await shot('43-dark-server-window', async () => {
    await app.js('void zekktris.openServerPicker()');
    await wait(2_500);
  });
  keys('%{F4}');
  await wait(700);
  await shot('44-dark-menu-of-the-tray', async () => {
    if (!(await there('Overflow', '.'))) await hand('click', TASKBAR, ARROW);
    await wait(1_000);
    const [, x, y, wide, high] = (await hand('list', 'Overflow')).match(/^Button .* at (\d+),(\d+),(\d+),(\d+)/m).map(Number);
    await hand('press', x + wide / 2, y + high / 2, 'right');
    await wait(1_200);
  }, [1200, 560, 720, 520]);
  keys('{ESC}');
  keys('{ESC}');
  await app.end();
}

// ── Here it begins ──

powershell('Set-DisplayResolution -Width 1920 -Height 1080 -Force');
powershell(`$a = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize'; Set-ItemProperty $a AppsUseLightTheme 1; Set-ItemProperty $a SystemUsesLightTheme 1`);
await wait(1_500);
const chat = await theirChat();
try { await everything(old, chat); } catch (error) { console.log('the old one', error); }
powershell('Stop-Process -Name Zekktris -Force -ErrorAction SilentlyContinue');
await forget();
try { await everything(fresh, chat); } catch (error) { console.log('the new one', error); }
powershell(`$a = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize'; Set-ItemProperty $a AppsUseLightTheme 0; Set-ItemProperty $a SystemUsesLightTheme 0`);
await forget();
for (const make of [old, fresh]) {
  try { await inTheDark(make, chat); } catch (error) { console.log('in the dark', error); }
  powershell('Stop-Process -Name Zekktris -Force -ErrorAction SilentlyContinue');
}

// Beside each other.
powershell(`Add-Type -AssemblyName System.Drawing
  foreach ($one in Get-ChildItem '${SEEN}' -Filter '*-old.png') {
    $two = $one.FullName -replace '-old.png$', '-new.png'
    if (-not (Test-Path $two)) { continue }
    $a = [Drawing.Image]::FromFile($one.FullName); $b = [Drawing.Image]::FromFile($two)
    $both = New-Object Drawing.Bitmap ([int]($a.Width + $b.Width + 12)), ([int]$a.Height)
    $pen = [Drawing.Graphics]::FromImage($both)
    $pen.Clear([Drawing.Color]::Magenta)
    $pen.DrawImage($a, 0, 0, $a.Width, $a.Height); $pen.DrawImage($b, $a.Width + 12, 0, $b.Width, $b.Height)
    $pen.Dispose(); $a.Dispose(); $b.Dispose()
    $both.Save(($one.FullName -replace '-old.png$', '.png'))
    $both.Dispose()
    Remove-Item $one.FullName, $two
  }`);
process.exit(0);
