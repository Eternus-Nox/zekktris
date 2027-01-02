// Questions to Windows. Not for keeping.
import { wait } from './app.mjs';
import { app, at, home, powershell, question } from './made-up.mjs';

const HEARS = `void (() => { for (const name of ['beforeunload', 'pagehide', 'unload']) addEventListener(name, () => navigator.sendBeacon('/bye/' + name + '/' + Math.round(performance.now()))); })()`;
const session = (program) => powershell(`
  Add-Type -Namespace It -Name User -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr w, uint m, IntPtr a, IntPtr b);'
  $window = (Get-Process -Id ${program}).MainWindowHandle
  "$window $([It.User]::SendMessage($window, 0x11, 0, 0)) $([It.User]::SendMessage($window, 0x16, 1, 0))"`);

async function goodbye(app, quit) {
  const began = Date.now();
  const ended = app.gone.then(() => Date.now() - began);
  await quit();
  const end = await Promise.race([ended, wait(12_000).then(() => 'never')]);
  await wait(2_500);
  const words = home.asked.filter((a) => a.path.startsWith('/bye')).map((a) => `${a.path} ${a.at - began} ms`);
  console.log(`   the program ended after ${end} ms; ${words.join(', ') || 'no last word'}; ${app.orders.filter((o) => o.startsWith('Gone')).join(' ')}`);
}

for (const way of ['', 'close', 'empty', 'empty, longer']) {
  for (const asks of [false, true]) {
    for (const how of ['quit', 'session']) {
      if (how === 'session' && (way === 'close' || way === 'empty, longer')) continue;
      app(`"${way}", ${asks ? 'with a question, ' : ''}${how}`, async (app) => {
        home.pages['*'] = (request, answer) => answer.end('<title>At home</title>there');
        await at(app, '/');
        await app.js(HEARS);
        if (asks) {
          app.js(`confirm('Really?')`).catch(() => {});
          await question(app);
        }
        await goodbye(app, () => (how === 'quit' ? void app.choose('Quit').catch(() => {}) : console.log('   ' + session(app.program.pid))));
      }, { first: () => void (process.env.ZK_TRY = way) });
    }
  }
}

app('a page that hangs', async (app) => {
  await at(app, '/');
  app.js(`for (;;);`).catch(() => {});
  await wait(1_000);
  await goodbye(app, () => void app.choose('Quit').catch(() => {}));
}, { first: () => void (process.env.ZK_TRY = 'empty') });
