import { sql } from 'drizzle-orm';
import { db } from '../../src/db';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** `ask`, while somebody else has already done `first`, and saves it only when
 *  that waits for them. */
export async function meanwhile<T>(first: (tx: Tx) => Promise<unknown>, ask: () => Promise<T>): Promise<T> {
  let asked: Promise<T>;
  await db.transaction(async (tx) => {
    await first(tx);
    asked = ask();
    const waits = sql`SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY (pg_blocking_pids(pid))`;
    while ((await tx.execute(waits)).length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
  });
  return asked!;
}
