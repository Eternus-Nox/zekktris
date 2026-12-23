/**
 * A profile has changed: name, pictures, bio, custom status
 * ----------------------------------------------------------
 * Tells everyone who may have it on their screen: the person's other devices,
 * the members of their servers, whoever they have a DM with, and their friends.
 * (A status alone travels as PRESENCE_UPDATE.)
 */
import { eq } from 'drizzle-orm';
import { db, schema } from '../db';
import { userUpdate } from '../gateway/dispatch';
import { toPublicUser } from '../lib/dto';
import { listDmPeers } from './dms';
import { listAcceptedFriendIds } from './relationships';

export async function announceProfile(user: schema.User): Promise<void> {
  const [memberRows, dmPeerIds, friendIds] = await Promise.all([
    db
      .select({ guildId: schema.guildMembers.guildId })
      .from(schema.guildMembers)
      .where(eq(schema.guildMembers.userId, user.id)),
    listDmPeers(user.id),
    listAcceptedFriendIds(user.id),
  ]);
  userUpdate({
    userId: user.id,
    user: toPublicUser(user),
    guildIds: memberRows.map((r) => r.guildId),
    userIds: [...dmPeerIds, ...friendIds],
  });
}
