// A Chrome without a window, driven by a script, for tests/call.mjs. `ZK_CHROME_PROGRAM` is where it is, if it isn't where it
// usually lies on Windows. And one page of another program with Chromium inside.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { until } from './app.mjs';

const PROGRAM = process.env.ZK_CHROME_PROGRAM ?? `${process.env.ProgramFiles}\\Google\\Chrome\\Application\\chrome.exe`;

export async function chrome(given = []) {
  const folder = mkdtempSync(join(tmpdir(), 'zk-chrome-'));
  const quiet = ['--headless=new', '--mute-audio', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-sync'];
  const program = spawn(PROGRAM, [...quiet, `--user-data-dir=${folder}`, '--remote-debugging-port=0', ...given, 'about:blank'], { stdio: 'ignore' });
  const [port, path] = await until('Chrome', () => {
    const lines = readFileSync(join(folder, 'DevToolsActivePort'), 'utf8').split('\n');
    return lines.length > 1 && lines;
  });
  const line = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  await new Promise((yes, no) => Object.assign(line, { onopen: yes, onerror: no }));

  const waiting = new Map();
  line.onmessage = ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    const asked = waiting.get(id);
    waiting.delete(id);
    if (error) asked?.no(new Error(error.message));
    else asked?.yes(result);
  };
  let last = 0;
  const tell = (method, params = {}, sessionId) =>
    new Promise((yes, no) => {
      waiting.set(++last, { yes, no });
      line.send(JSON.stringify({ id: last, method, params, sessionId }));
    });

  return {
    /** A person of their own: nothing is shared with other tabs. */
    context: async () => (await tell('Target.createBrowserContext')).browserContextId,
    async tab(url, { context, newWindow = false } = {}) {
      const { targetId } = await tell('Target.createTarget', { url, browserContextId: context, newWindow });
      const { sessionId } = await tell('Target.attachToTarget', { targetId, flatten: true });
      return {
        /** As from the developer tools. It waits for a promise, and counts as a click. */
        async eval(expression) {
          const said = await tell('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId);
          if (said.exceptionDetails) throw new Error(said.exceptionDetails.exception?.description ?? said.exceptionDetails.text);
          return said.result.value;
        },
        async picture(file) {
          const { data } = await tell('Page.captureScreenshot', {}, sessionId);
          writeFileSync(file, Buffer.from(data, 'base64'));
        },
      };
    },
    async close() {
      const gone = new Promise((done) => program.on('exit', done));
      await tell('Browser.close').catch(() => program.kill());
      await gone;
      rmSync(folder, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    },
  };
}

/** A page of a program that was started with `--remote-debugging-port`. `like`: whether it is the one. */
export async function page(port, like) {
  const all = async () => (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const { webSocketDebuggerUrl } = await until('the page', async () => (await all()).find((it) => it.type === 'page' && like(it)));
  const line = new WebSocket(webSocketDebuggerUrl);
  await new Promise((yes, no) => Object.assign(line, { onopen: yes, onerror: no }));
  const waiting = new Map();
  line.onmessage = ({ data }) => {
    const { id, result } = JSON.parse(data);
    waiting.get(id)?.(result);
    waiting.delete(id);
  };
  let last = 0;
  return {
    eval: async (expression) => {
      const said = await new Promise((done) => {
        waiting.set(++last, done);
        line.send(JSON.stringify({ id: last, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true, userGesture: true } }));
      });
      if (said.exceptionDetails) throw new Error(said.exceptionDetails.exception?.description ?? said.exceptionDetails.text);
      return said.result.value;
    },
  };
}
