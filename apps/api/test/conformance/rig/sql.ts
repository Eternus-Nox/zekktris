import type { ReservedSql, Sql } from 'postgres';
import { client } from '../../../src/db';

type Ids = { id: bigint };

/** This file's database, directly and not through the relay. Ids may go in as
 *  bigints and come back as text. Dates are text both ways (toISOString). */
export const sql = client as unknown as Sql<Ids>;

/** One connection of its own, for a transaction. */
export type Connection = ReservedSql<Ids>;
