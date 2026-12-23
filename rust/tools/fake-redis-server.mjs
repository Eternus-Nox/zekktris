import { FakeRedis } from './fake-redis.mjs';
const r = new FakeRedis(); console.log(await r.listen(Number(process.argv[2] ?? 6399)));
process.on('SIGTERM', () => { console.log('unknown commands:', JSON.stringify(r.unknown)); process.exit(0); });
