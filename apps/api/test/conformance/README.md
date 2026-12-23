# Gateway conformance suite

One set of scenarios judges both gateways, the one in `src/gateway` and the one in Rust. It meets
them only from outside: real sockets, a stand-in for Redis, a relay in front of Postgres.

```sh
cd apps/api
pnpm exec vitest run --config vitest.conformance.config.ts                  # Node
pnpm exec vitest run --config vitest.conformance.config.ts delivery -t E6   # one file, one scenario

ZK_CONFORM_TARGET=rust ZK_CONFORM_RUST_BIN=/absolute/path/to/zk-gateway \
  pnpm exec vitest run --config vitest.conformance.config.ts                # Rust
```

All it needs is the test Postgres on 127.0.0.1:5432. Each run makes `zk_conform_<target>` from the
migrations, and each file works on a copy of that and drops it. Four files run at a time, over all
runs on the machine; the others wait. Files named `*.slow.conf.ts` wait for real timers and run only
with `ZK_CONFORM_SLOW=1`.

## Adding a scenario

```ts
import { expect, it } from 'vitest';
import { createCast, useWorld } from './rig';

const world = useWorld(); // its own target, Redis and LiveKit; also takes { env, seams }

it('E4 a message reaches only those who see the channel', async () => {
  const { A, B, G1, secret } = await createCast(); // who is who: rig/cast.ts
  const [a, b] = [await world.connect(A), await world.connect(B)];
  const id = world.bus.message(secret, G1);
  await a.event('MESSAGE_CREATE', { id });
  await world.fence(b); // what isn't here by now was never sent
  expect(b.events('MESSAGE_CREATE', { id })).toEqual([]);
});
```

- State the expected result itself, never "the same as Node".
- Never sleep to show that nothing comes: fence. Wait for everything else with a condition.
- `itFailsOnNode` is for what Node gets wrong and Rust must not copy. It reports when Node passes.
- Where both behaviours are fine, accept both and say why in one line.
- Slow scenarios run at the same time: `describe.concurrent` and `useWorld({ sideBySide: true })`.
- The Redis stand-in answers unknown commands with an error, and the run fails. Teach it new ones in
  `rig/redis.ts`.
