// For now: how long is the page without a connection away while the app tries again by itself?
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { forget, hand, screen, until, wait } from './app.mjs';
import { powershell } from './made-up.mjs';

const PROGRAM = fileURLToPath(new URL('../target/release/zekktris-desktop.exe', import.meta.url));
const FOLDER = `${process.env.LOCALAPPDATA}/com.zekktris.desktop`;
const WATCH = `Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System; using System.Drawing; using System.Drawing.Imaging; using System.Diagnostics; using System.Runtime.InteropServices;
public static class Watch {
  public static string Run(int x, int y, int w, int h, int ms) {
    var all = new System.Text.StringBuilder(); var clock = Stopwatch.StartNew(); string last = ""; int looks = 0;
    using (var bitmap = new Bitmap(w, h, PixelFormat.Format32bppArgb)) using (var g = Graphics.FromImage(bitmap)) {
      while (clock.ElapsedMilliseconds < ms) {
        g.CopyFromScreen(x, y, 0, 0, bitmap.Size);
        var data = bitmap.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, bitmap.PixelFormat);
        var bytes = new byte[data.Stride * h]; Marshal.Copy(data.Scan0, bytes, 0, bytes.Length); bitmap.UnlockBits(data);
        int bright = 0, white = 0;
        for (int i = 0; i < bytes.Length; i += 4) { if (bytes[i + 1] > 128) bright++; if (bytes[i] > 250 && bytes[i + 1] > 250) white++; }
        looks++;
        string now = bright + " bright, " + white + " white, corner " + bytes[2].ToString("x2") + bytes[1].ToString("x2") + bytes[0].ToString("x2");
        if (now != last) { all.AppendLine(clock.ElapsedMilliseconds + " ms: " + now); last = now; }
      }
    }
    return all + "" + looks + " looks";
  }
}
'@
`;
const closed = await new Promise((done) => {
  const it = createServer().listen(0, '127.0.0.1', () => { const { port } = it.address(); it.close(() => done(port)); });
});

for (const [name, server] of [['http, a closed port', `http://127.0.0.1:${closed}`], ['https, a closed port', `https://127.0.0.1:${closed}`], ['a name that nobody has', 'https://nowhere.zekktris.test']]) {
  test(name, { timeout: 120_000 }, async () => {
    mkdirSync(FOLDER, { recursive: true });
    writeFileSync(`${FOLDER}/zekktris-desktop.json`, JSON.stringify({ serverUrl: server, windowBounds: { x: 40, y: 40, width: 900, height: 640 } }));
    powershell('(New-Object -ComObject Shell.Application).MinimizeAll()');
    const program = spawn(PROGRAM, { stdio: 'ignore' });
    const ended = new Promise((done) => program.on('exit', done));
    try {
      await until('it says why', () => /can't|cannot|reach|unreachable|Offline|Unreachable/i.test(readFileSync(`${FOLDER}/log.txt`, 'utf8')), 30_000).catch(() => {});
      await wait(1_500);
      await hand('press', 340, 56);
      const script = join(tmpdir(), 'watch.ps1');
      writeFileSync(script, `${WATCH}\n[Watch]::Run(190, 250, 600, 260, 28000)`);
      console.log(`BLINK ${name}\n${execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script])}\n${existsSync(`${FOLDER}/log.txt`) ? readFileSync(`${FOLDER}/log.txt`, 'utf8') : ''}`);
      screen(`blink ${name}`);
    } finally {
      await hand('leave');
      await Promise.race([ended, wait(5_000)]);
      program.kill();
      await forget(FOLDER);
    }
  });
}
