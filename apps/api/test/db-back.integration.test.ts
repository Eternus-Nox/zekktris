import { createServer, connect, type AddressInfo, type Socket } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { createDb } from '@zekktris/db';
import { env } from '../src/env';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe.runIf(dbReady)('a database that was away for a moment', () => {
  afterAll(closeDb);

  it('is asked again as soon as it is back', async () => {
    const through = new URL(env.DATABASE_URL);
    const database = { host: through.hostname, port: Number(through.port || 5432) };
    const open = new Set<Socket>();
    const door = createServer((here) => {
      const there = connect(database);
      here.pipe(there).pipe(here);
      for (const end of [here, there]) {
        open.add(end);
        end.on('error', () => undefined).on('close', () => { open.delete(end); here.destroy(); there.destroy(); });
      }
    });
    const listen = (port: number) => new Promise<void>((done) => { door.listen(port, '127.0.0.1', done); });
    await listen(0);
    const { port } = door.address() as AddressInfo;
    through.hostname = '127.0.0.1';
    through.port = String(port);
    const { client } = createDb(through.href, { max: 5 });
    const askFive = () => Promise.allSettled(Array.from({ length: 5 }, () => client`SELECT 1 AS one`));
    const answered = (all: PromiseSettledResult<unknown>[]) => all.filter((one) => one.status === 'fulfilled').length;
    try {
      expect(answered(await askFive())).toBe(5);

      door.close();
      for (const end of open) end.destroy();
      const from = Date.now();
      let refused = 0;
      while (Date.now() - from < 1500) {
        refused += 5 - answered(await askFive());
        await pause(20);
      }
      expect(refused).toBeGreaterThan(10);

      await listen(port);
      const back = Date.now();
      expect(answered(await askFive())).toBe(5);
      expect(Date.now() - back).toBeLessThan(1000);
    } finally {
      await client.end({ timeout: 1 });
      door.close();
      for (const end of open) end.destroy();
    }
  });
});
