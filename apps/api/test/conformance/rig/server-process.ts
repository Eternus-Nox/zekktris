/** One server as a process of its own: the target, or the API beside it. */
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { eventually } from './wait';

export interface Program {
  command: string;
  args: string[];
  env: Record<string, string>;
}

const API_DIR = fileURLToPath(new URL('../../..', import.meta.url));
const START_MS = 30_000;
/** Node gives itself 10 s to stop (index.ts), and so must every target. */
const STOP_MS = 10_000;
const LOG_LINES = 5_000;

/** No server may outlive this process, however it ends. `disconnect` comes when
 *  the vitest process that started us is gone. */
const running = new Set<ChildProcess>();
const killAll = () => running.forEach((child) => child.kill('SIGKILL'));
process.once('exit', killAll);
for (const end of ['SIGINT', 'SIGTERM', 'disconnect']) {
  process.once(end, () => {
    killAll();
    process.kill(process.pid, 'SIGKILL'); // vitest turns process.exit() into an error
  });
}

export class ServerProcess {
  /** What it wrote, line by line, over all its starts. */
  readonly log: string[] = [];
  private child: ChildProcess | null = null;

  constructor(
    readonly name: string,
    readonly port: number,
    private readonly program: Program,
  ) {}

  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  /** Starts it and waits until `isReady` says so. */
  async start(isReady: () => Promise<boolean>): Promise<void> {
    const { command, args, env } = this.program;
    const child = spawn(command, args, { cwd: API_DIR, env, stdio: ['pipe', 'pipe', 'pipe'] });
    running.add(child);
    this.child = child;
    child.stdin.on('error', () => {});
    for (const output of [child.stdout, child.stderr]) {
      output.setEncoding('utf8').on('data', (text: string) => {
        this.log.push(...text.split('\n').filter((line) => line !== ''));
        this.log.splice(0, this.log.length - LOG_LINES);
      });
    }
    let failure = '';
    child.once('error', (error) => (failure = `could not be started: ${error.message}`));
    child.once('close', (code, signal) => {
      failure ||= `ended with ${signal ?? `code ${code}`}`;
      running.delete(child);
      if (this.child === child) this.child = null;
    });
    try {
      await eventually(`${this.name} to be ready`, () => failure !== '' || isReady(), START_MS);
    } catch {
      failure = `wasn't ready after ${START_MS} ms`;
      await this.kill();
    }
    if (failure) throw new Error(`${this.name} ${failure}\n${this.lastLines(60)}`);
  }

  /** Asks it to stop with SIGTERM and returns its exit code. */
  async stop(): Promise<number | null> {
    const child = this.child;
    if (!child) return null;
    const late = setTimeout(() => child.kill('SIGKILL'), STOP_MS);
    child.kill('SIGTERM');
    const [code] = await once(child, 'close');
    clearTimeout(late);
    if (code === null) {
      throw new Error(`${this.name} hadn't stopped after ${STOP_MS} ms\n${this.lastLines()}`);
    }
    return code as number;
  }

  /** Ends it at once, as a crash would. */
  async kill(): Promise<void> {
    const child = this.child;
    if (!child) return;
    child.kill('SIGKILL');
    await once(child, 'close');
  }

  lastLines(count = 20): string {
    return this.log.slice(-count).join('\n');
  }
}
