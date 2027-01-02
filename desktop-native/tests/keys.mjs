// TEMPORARY: where do the keys go after something came in between?
import { execFileSync, spawn } from 'node:child_process';
import { test } from 'node:test';
import { forget, hand, screen, settings, start, until, wait } from './app.mjs';
import { at, home, servers } from './made-up.mjs';

const powershell = (command) => execFileSync('powershell', ['-NoProfile', '-Command', `${command}\nexit 0`]).toString().trim();
const keys = (what) => powershell(`Add-Type -AssemblyName System.Windows.Forms; [Windows.Forms.SendKeys]::SendWait('${what}')`);
const keyboard = () => powershell(`Add-Type -Namespace Who -Name Has -MemberDefinition @'
  [StructLayout(LayoutKind.Sequential)] public struct Info { public int size, flags; public IntPtr active, focus, capture, menu, move, caret; public int a, b, c, d; }
  [DllImport("user32.dll")] public static extern bool GetGUIThreadInfo(uint thread, ref Info info);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr window, System.Text.StringBuilder name, int most);
'@
  $info = New-Object Who.Has+Info; $info.size = [Runtime.InteropServices.Marshal]::SizeOf($info)
  [Who.Has]::GetGUIThreadInfo(0, [ref]$info) | Out-Null
  $name = { param($it) $text = New-Object Text.StringBuilder 200; [Who.Has]::GetClassNameW($it, $text, 200) | Out-Null; "$text" }
  "flags $($info.flags) active '$(& $name $info.active)' focus '$(& $name $info.focus)'"`);

const [x, y, width, height] = [300, 100, 900, 700];
const press = (right, down, how) => hand('press', x + right, y + down, ...(how ? [how] : []));

test('who has the keyboard', { timeout: 600_000 }, async () => {
  powershell('Set-DisplayResolution -Width 1920 -Height 1080 -Force');
  await forget();
  settings({ serverUrl: home.origin, windowBounds: { x, y, width, height } });
  const app = start();
  try {
    await at(app, '/');
    await everything(app);
  } finally {
    await app.end();
    powershell('Set-DisplayResolution -Width 1024 -Height 768 -Force');
  }
});

async function everything(app) {
  const state = () => app.js(`[document.hasFocus(), document.activeElement?.tagName, document.querySelector('textarea')?.value].join(' ')`);
  const letters = [...'abcdefghijklmnopqrstuvwxyz0123456789'];
  const fresh = () => app.js(`void (document.body.innerHTML = '<textarea autofocus style="position:fixed;inset:32px 0 0;width:100%;height:80%;font-size:30px"></textarea>', document.querySelector('textarea').focus())`);
  await fresh();
  await app.js(`void (() => {
    window.felt = [];
    const name = (it) => it?.id || it?.tagName || String(it);
    for (const kind of ['pointerdown', 'mousedown', 'mouseup', 'click', 'focusin', 'focusout', 'blur', 'focus'])
      window.addEventListener(kind, (e) => felt.push(kind + ':' + name(e.target)), true);
  })()`);
  const goesOn = async (after, between) => {
    try {
      await between();
    } catch (error) {
      console.log(`COULDN'T TRY ${after}: ${error.message.slice(0, 200)}`);
      screen(`failed ${after.replace(/[^a-z]/gi, ' ')}`);
      keys('{ESC}');
    }
    await wait(700);
    const came = async () => {
      const letter = letters.shift();
      keys(letter);
      await wait(300);
      const is = await state();
      return [is.split(' ').at(-1).includes(letter), is];
    };
    const before = keyboard();
    console.log('   the page felt:', await app.js(`(window.felt ?? []).splice(0).join(' ')`));
    let [ok, is] = await came();
    console.log(`${ok ? 'goes on ' : 'SILENT  '} ${after}: ${is} | ${before}`);
    if (ok) return;
    screen(`silent after ${after.replace(/[^a-z]/gi, ' ')}`);
    for (const [cure, run] of [['a click', () => press(300, 300)], ['focus', () => app.do('focus')], ['focus parent', () => app.do('focus parent')]]) {
      await run();
      await wait(400);
      [ok, is] = await came();
      console.log(`    ${ok ? 'HELPS' : 'no   '} ${cure}: ${is} | ${keyboard()}`);
      if (ok) return;
    }
  };
  const question = async (script) => {
    await app.js(`void setTimeout(() => ${script}, 50)`);
    await until('the question', async () => (await app.look()).question);
    await wait(700);
  };
  await goesOn('the start', async () => {});
  await goesOn('a click', () => press(300, 300));
  await goesOn('a question, Esc', async () => (await question(`confirm('Really?')`), keys('{ESC}')));
  await goesOn('a question, Enter', async () => (await question(`confirm('Really?')`), keys('{ENTER}')));
  await goesOn('a question, its button', async () => (await question(`confirm('Really?')`), await hand('click', '.', '^OK$')));
  await goesOn('a message, Esc', async () => (await question(`alert('So it is')`), keys('{ESC}')));
  await goesOn('two questions', async () => (await question(`(confirm('One?'), confirm('Two?'))`), keys('{ESC}'), await wait(1_000), keys('{ESC}')));
  const serverWindow = async () => (await servers(app), await wait(1_000));
  await goesOn('the server window, Esc', async () => (await serverWindow(), keys('{ESC}')));
  await goesOn('the server window, Alt+F4', async () => (await serverWindow(), keys('%{F4}')));
  await goesOn('the server window, its button', async () => (await serverWindow(), await hand('click', '.', '^Cancel$')));
  await app.do('close servers').catch(() => {});
  await goesOn('F11 and back', async () => (keys('{F11}'), await wait(1_000), keys('{F11}')));
  await goesOn('a video and back', async () => (await app.js(`document.documentElement.requestFullscreen().then(() => true)`), await wait(1_000), keys('{ESC}'), await wait(700)));
  await goesOn('a double click on the bar', async () => (await press(450, 16, 'twice'), await wait(800), await hand('press', 960, 16, 'twice')));
  await goesOn('the right mouse button, Esc', async () => (await press(300, 300, 'right'), await wait(800), keys('{ESC}')));
  await goesOn('the menu of the window, Esc', async () => (await press(450, 16, 'right'), await wait(800), keys('{ESC}')));
  await goesOn('Alt+Space, Esc', async () => (keys('% '), await wait(800), keys('{ESC}{ESC}')));
  await goesOn('the button that puts it away, and the taskbar', async () => (await press(width - 115, 16), await wait(1_000), await hand('click', 'Shell_TrayWnd', '^(Zekktris|At home).* - ')));
  await goesOn('the cross, and a second start', async () => (await press(width - 23, 16), await wait(1_000), await app.do('reopen')));
  await goesOn('another window', async () => {
    const other = spawn('powershell', ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Windows.Forms
      $form = New-Object Windows.Forms.Form -Property @{ Text = 'Another window'; StartPosition = 'Manual'; Left = 700; Top = 420; Width = 600; Height = 300 }
      $form.Add_Shown({ $form.Activate() }); $form.ShowDialog()`], { stdio: 'ignore' });
    await hand('find', 'Another window', 'Another window');
    await hand('press', 1000, 600);
    await wait(500);
    await press(450, 16);
    await wait(500);
    other.kill();
  });
  await goesOn('a place for a file, Esc', async () => {
    await app.js(`void (() => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['x'])); a.download = 'x.txt'; document.body.append(a); a.click(); a.remove(); })()`);
    await wait(2_500);
    keys('{ESC}');
  });
  await goesOn('the page loaded again', async () => (await app.js('void location.reload()'), await wait(1_500), await fresh()));
  await goesOn('a question right at the start of a page', async () => {
    home.pages['/asks'] = (_, answer) => (answer.writeHead(200, { 'content-type': 'text/html' }), answer.end(`<body><script>confirm('Really?')</script>`));
    await app.js(`void (location.href = '/asks')`);
    await wait(2_000);
    keys('{ESC}');
    await wait(500);
    await fresh();
  });

  // What the browser says about a word without any better one.
  for (const word of ['qzxqzxqzxqzxqzxqzxqzxqzxqzx', 'jjjjjjjjjjjjjjjjjjjjjjjj', 'xkcdqzwvjxpfgh']) {
    await app.js(`void (document.body.innerHTML = '<textarea spellcheck="true" style="position:fixed;inset:32px 0 0;width:100%;font-size:40px;color:#000;background:#fff"></textarea>', document.querySelector('textarea').focus())`);
    await wait(300);
    keys(`a ${word} word `);
    await wait(3_000);
    app.orders.length = 0;
    await press(90, 62, 'right');
    await wait(1_000);
    console.log(`the menu of "${word}":`, app.orders.filter((order) => /^(All|Offers)/.test(order)));
    screen(`the menu of ${word}`);
    keys('{ESC}');
  }
}
