/**
 * Stops any gateway in the middle of its work: nobody can read a locked table.
 * Close the gate, send IDENTIFY, wait until it is reached, change something,
 * open. Sign in before you close it: that needs the `users` table too.
 */
import { type Connection, sql } from './sql';
import { eventually } from './wait';

export class Gate {
  private isOpen = false;

  private constructor(
    private readonly table: string,
    /** The connection that holds the lock. Change the locked table through this
     *  one; through any other you wait for the gate yourself. */
    readonly sql: Connection,
  ) {}

  static async close(table: string): Promise<Gate> {
    const connection = await sql.reserve();
    await connection`BEGIN`;
    await connection`LOCK TABLE ${connection(table)} IN ACCESS EXCLUSIVE MODE`;
    return new Gate(table, connection);
  }

  /** Resolves when a query of the gateway's waits for the table. If none does the
   *  scenario is wrong and not the gateway, so itFailsOnNode doesn't count it. */
  async reached(ms?: number): Promise<void> {
    const waiting = async () => {
      const locks = await sql`
        SELECT 1 FROM pg_locks WHERE relation = ${this.table}::regclass AND NOT granted`;
      return locks.length;
    };
    await eventually(`a query that waits for ${this.table}`, waiting, ms).catch((error) => {
      throw new Error(error.message);
    });
  }

  /** Commits, and whoever waited goes on. A second time does nothing. */
  async open(): Promise<void> {
    if (this.isOpen) return;
    this.isOpen = true;
    await this.sql`COMMIT`;
    this.sql.release();
  }
}
