/**
 * Loaded into a server before its own code: whoever it wants to reach
 * elsewhere, or on port 443, is the post office (post-office.ts), and a name in
 * `.test` says itself which addresses it has: `push.203-0-113-7.test`,
 * `push.fd00--1.test`. zk-server does the same by itself when it was built for
 * it (the feature `stand-in`).
 */
import { Resolver } from 'node:dns/promises';
import { isIP, Socket } from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [host, port] = process.env.ZK_STAND_IN!.split(':');

const connect = Socket.prototype.connect as (this: Socket, ...args: unknown[]) => Socket;
Socket.prototype.connect = function (this: Socket, ...args: unknown[]) {
  // net.connect() hands over a list: the options, and whom to tell.
  const [options, done] = (Array.isArray(args[0]) ? args[0] : args) as [{ host?: string; port?: number | string }, unknown];
  const here = typeof options !== 'object' || [undefined, 'localhost', '127.0.0.1'].includes(options.host);
  if (here && Number(options?.port) !== 443) return connect.apply(this, args);
  return connect.call(this, { ...options, host, port: Number(port), lookup: undefined }, done);
} as typeof Socket.prototype.connect;

const written = (name: string, family: 4 | 6): Promise<never> | Promise<string[]> => {
  const found = name.split('.').map((label) => label.replaceAll('-', family === 4 ? '.' : ':')).filter((label) => isIP(label) === family);
  return found.length ? Promise.resolve(found) : Promise.reject(Object.assign(new Error(name), { code: 'ENOTFOUND' }));
};
Resolver.prototype.resolve4 = ((name: string) => written(name, 4)) as typeof Resolver.prototype.resolve4;
Resolver.prototype.resolve6 = ((name: string) => written(name, 6)) as typeof Resolver.prototype.resolve6;

// What the server does by itself it does in a story only when it is told to
// (`job` in side.ts).
interface Job {
  name: string;
  run(): Promise<unknown>;
}
process.on('message', async ({ job: name }: { job: string }) => {
  const load = (file: string) => import(pathToFileURL(resolve(file)).href);
  const { jobs, runJob } = (await load('src/jobs.ts')) as { jobs: Job[]; runJob(job: Job): Promise<boolean> };
  const { gatewayJobs } = (await load('src/services/gatewayJobs.ts')) as { gatewayJobs(redis: object): Job[] };
  const { Redis } = (await load('src/lib/redis.ts')) as { Redis: new (url: string, options: object) => { quit(): Promise<unknown> } };
  const redis = new Redis(process.env.REDIS_URL!, {});
  // The only one that has a time of its own in Node (src/index.ts).
  const { runCdnRekey } = (await load('src/services/cdnRekey.ts')) as { runCdnRekey(): Promise<unknown> };
  const job = [...jobs, ...gatewayJobs(redis), { name: 'old-links', run: runCdnRekey }].find((one) => one.name === name);
  const ok = job !== undefined && (await runJob(job));
  await redis.quit();
  process.send!({ ok });
});
