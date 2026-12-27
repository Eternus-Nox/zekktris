/**
 * What stays of a deleted account is its row, with the name (purge.ts). A row
 * that names the account can therefore still be written: it waits for the
 * deletion, and then stays with someone who is gone.
 */

import { and, inArray, isNull } from 'drizzle-orm';
import { db, schema } from '../db';
import { errors } from '../errors';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** For whoever has just written such a row. Not before that: the deletion takes
 *  the account after the rows that others change. */
export async function mustStillBeThere(tx: Tx, ...userIds: bigint[]): Promise<void> {
  const there = await tx
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(and(inArray(schema.users.id, userIds), isNull(schema.users.deletedAt)));
  if (there.length < new Set(userIds).size) throw errors.notFound('User');
}
