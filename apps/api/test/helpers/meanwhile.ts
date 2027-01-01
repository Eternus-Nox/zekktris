import { sql } from 'drizzle-orm';
import { db } from '../../src/db';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** `ask`, while somebody else has already done `first`, and saves it only when
 *  that waits for them, and after `then`. */
export async function meanwhile<T>(first: (tx: Tx) => Promise<unknown>, ask: () => Promise<T>, then?: (tx: Tx) => Promise<unknown>): Promise<T> {
  let asked: Promise<T>;
  await db.transaction(async (tx) => {
    await first(tx);
    asked = ask();
    await untilWaiting(tx, 1);
    await then?.(tx);
  });
  return asked!;
}

/** Until so many wait for it, or for one who does. */
export async function untilWaiting(tx: Tx, many: number): Promise<void> {
  const waiting = sql`
    WITH RECURSIVE waiting AS (
      SELECT pid FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY (pg_blocking_pids(pid))
      UNION SELECT l.pid FROM pg_locks l JOIN waiting w ON w.pid = ANY (pg_blocking_pids(l.pid)) WHERE NOT l.granted
    ) SELECT pid FROM waiting`;
  while ((await tx.execute(waiting)).length < many) await new Promise((resolve) => setTimeout(resolve, 10));
}
