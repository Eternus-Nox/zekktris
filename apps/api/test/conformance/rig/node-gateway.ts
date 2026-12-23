/**
 * The Node gateway as a process of its own: what src/index.ts does for the
 * sockets, without REST, and with the test seams index.ts has no switch for.
 * Those come from the environment like every other setting.
 */
import { createServer } from 'node:http';
import { closeDb } from '../../../src/db';
import { env } from '../../../src/env';
import { closeEventBus, setEventBus } from '../../../src/gateway/bus';
import { presence, shutdownPresence } from '../../../src/gateway/presence';
import { createRedisEventBus } from '../../../src/gateway/redis-bus';
import { attachGateway, detachGateway } from '../../../src/gateway/server';
import { log } from '../../../src/log';

const seam = (name: string): number | undefined => {
  const value = process.env[`ZK_GW_TEST_${name}`];
  return value === undefined ? undefined : Number(value);
};

const bus = createRedisEventBus(env.REDIS_URL!, (err) => {
  log.error('gateway redis bus error', { err: (err as Error)?.message ?? String(err) });
});
setEventBus(bus); // before attachGateway, which subscribes to whatever bus is set

const recheckMs = seam('RECHECK_MS');
if (recheckMs !== undefined) presence().recheckAfterServerLossMs = recheckMs;

const server = createServer((_request, response) => {
  response.statusCode = 404;
  response.end();
});
attachGateway(server, {
  presenceCloseGraceMs: seam('CLOSE_GRACE_MS'),
  voiceEvictGraceMs: seam('VOICE_GRACE_MS'),
  resumeWindowMs: seam('RESUME_WINDOW_MS'),
  presenceBootGraceMs: seam('BOOT_GRACE_MS'),
  resetPresenceOnBoot: process.env.ZK_GW_TEST_BOOT_RESET !== '0',
});

// The gateway drops what it can't send to Redis at once. Take the first client
// only when both connections are up, or the first scenario loses something.
await presence().whenReady();
for (let tries = 0; tries < 50 && !(await bus.health(100)); tries++) {
  await new Promise((resolve) => setTimeout(resolve, 20));
}
server.listen(env.PORT, env.HOST);

// In the order of index.ts.
process.once('SIGTERM', async () => {
  detachGateway();
  await shutdownPresence();
  await closeEventBus();
  await closeDb();
  process.exit(0);
});
// index.ts logs these and goes on, too.
process.on('unhandledRejection', (reason) => log.error('unhandledRejection', { reason }));
// The test process holds the other end: it is gone, so nobody will stop us.
process.stdin.once('end', () => process.exit(1)).resume();
