/**
 * zk-server, in front of this process
 * -----------------------------------
 * The API moves to Rust one area at a time (rust/docs/server.md). Where
 * RUST_AREAS says so, rust/crates/zk-server has PORT: it answers those areas and
 * passes everything else on to this process, one port further.
 *
 * This process starts it, starts it again when it ends or no longer answers, and
 * stops it before it stops itself. If it keeps ending, this process takes PORT
 * and answers everything again.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { isIPv6 } from 'node:net';
import { env } from './env';
import { rustProgram } from './lib/rustProgram';
import { log } from './log';

export const OWN_PORT = env.PORT + 1;

/** So many times in a row without an answer, and it is started afresh. */
const MOST_MISSED = 3;
/** So often in ten minutes. After that this process does without it. */
const MOST_ENDS = 5;

let child: ChildProcess | null = null;
let checking: ReturnType<typeof setInterval> | null = null;
let again: ReturnType<typeof setTimeout> | null = null;
let ended: Promise<void> = Promise.resolve();

export function startZkServer(takeOver: () => void, checkEveryMs = 5_000): void {
  const program = rustProgram('zk-server');
  if (!program) {
    log.error('zk-server was not found, going on without it (cargo build --profile server -p zk-server)');
    takeOver();
    return;
  }
  let missed = 0;
  let ends: number[] = [];

  const start = () => {
    missed = 0;
    const now = spawn(program, [], {
      // Its standard input ends with this process, however that ends, and it
      // stops then.
      stdio: ['pipe', 'inherit', 'inherit'],
      env: { ...process.env, NODE_ADDRESS: `127.0.0.1:${OWN_PORT}`, ZK_MEDIA: rustProgram('zk-media') ?? '' },
    });
    child = now;
    now.stdin.on('error', () => undefined);
    ended = new Promise((done) => {
      const over = (why: Record<string, unknown>) => {
        if (child !== now) return; // told already
        child = null;
        done();
        if (!checking) return; // that was stopZkServer
        ends = [...ends.filter((time) => Date.now() - time < 600_000), Date.now()];
        if (ends.length < MOST_ENDS) {
          log.error('zk-server ended, starting it again', why);
          again = setTimeout(start, (ends.length - 1) * 250);
        } else {
          log.error('zk-server keeps ending, going on without it', why);
          clearInterval(checking);
          takeOver();
        }
      };
      now.on('error', (err) => now.pid === undefined && over({ err: err.message }));
      now.on('close', (code, signal) => over({ code, signal }));
    });
  };

  checking = setInterval(async () => {
    const asked = child;
    if (!asked) return;
    const fine = await answers(checkEveryMs);
    if (asked !== child) return;
    missed = fine ? 0 : missed + 1;
    if (missed < MOST_MISSED) return;
    missed = 0;
    log.error('zk-server does not answer, stopping it');
    asked.kill('SIGKILL');
  }, checkEveryMs);
  start();
}

/** Gives it the time to finish what is under way: it takes 8 s at most, unless it
 *  hangs. This process has to go on answering meanwhile. */
export async function stopZkServer(withinMs = 9_000): Promise<void> {
  if (checking) clearInterval(checking);
  if (again) clearTimeout(again);
  checking = again = null;
  child?.stdin?.end();
  const hangs = setTimeout(() => child?.kill('SIGKILL'), withinMs);
  await ended;
  clearTimeout(hangs);
}

/** Whether it answers something that it doesn't have to ask this process. */
async function answers(withinMs: number): Promise<boolean> {
  const host = { '': '127.0.0.1', '0.0.0.0': '127.0.0.1', '::': '::1' }[env.HOST] ?? env.HOST;
  try {
    const address = `http://${isIPv6(host) ? `[${host}]` : host}:${env.PORT}/health/rust`;
    const answer = await fetch(address, { signal: AbortSignal.timeout(withinMs) });
    await answer.arrayBuffer();
    return answer.ok;
  } catch (err) {
    // Where no port is free to ask from, nothing is known about it.
    return (err as { cause?: { code?: string } }).cause?.code === 'EADDRNOTAVAIL';
  }
}
