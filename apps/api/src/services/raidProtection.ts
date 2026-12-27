/**
 * Raid protection
 * ---------------
 * What a server asks of whoever wants to join it: an account of some age, a
 * verified email address, and not to be in raid mode, in which nobody gets in.
 * Someone turns that on by hand, or the server does it by itself when too many
 * join in a short time.
 */
import type { Database } from '@zekktris/db';
import { and, countDistinct, eq, gte, ne } from 'drizzle-orm';
import { schema } from '../db';
import { AppError } from '../errors';
import { writeAudit } from './audit';

type DbHandle = Omit<Database, '$client'>;

function blocked(reason: string, message: string): never {
  throw new AppError('FORBIDDEN', message, { raidBlocked: reason });
}
const closed = (reason: string): never => blocked(reason, 'This server isn’t accepting new members right now');

/**
 * Throws if this person may not join. False: they are one too many, and the
 * server has just closed itself. That is part of `tx`, so `tx` has to end well,
 * with nobody let in, and `refuseOneTooMany` comes after it.
 */
export async function assertJoinAllowed(tx: DbHandle, guild: schema.Guild, userId: bigint): Promise<boolean> {
  if (guild.raidModeEnabled) closed('raid_mode');

  const [user] = await tx
    .select({ createdAt: schema.users.createdAt, emailVerified: schema.users.emailVerified })
    .from(schema.users)
    .where(eq(schema.users.id, userId));
  if (!user) return true;
  if (guild.requireVerifiedEmail && !user.emailVerified) {
    blocked('verified_email', 'This server requires a verified email address to join');
  }
  const minutes = guild.minAccountAgeMinutes;
  if (minutes > 0 && Date.now() - user.createdAt.getTime() < minutes * 60_000) {
    blocked('account_age', 'Your account is too new to join this server');
  }

  const { joinRateLimitCount: most, joinRateLimitSeconds: seconds } = guild;
  if (!most || !seconds) return true;
  // One join at a time: all who come at once would find room. The one before
  // may have closed the server.
  const here = eq(schema.guilds.id, guild.id);
  const [now] = await tx.select({ raidModeEnabled: schema.guilds.raidModeEnabled }).from(schema.guilds).where(here).for('no key update');
  if (now?.raidModeEnabled) closed('raid_mode');
  const since = new Date(Date.now() - seconds * 1000);
  // How many others have joined, by the log: whoever has left again counts too.
  const { guildId, action, targetId, createdAt } = schema.auditLogEntries;
  const [others] = await tx
    .select({ joined: countDistinct(targetId) })
    .from(schema.auditLogEntries)
    .where(and(eq(guildId, guild.id), gte(createdAt, since), eq(action, 'member.join'), ne(targetId, userId)));
  if (others!.joined < most) return true;
  await tx.update(schema.guilds).set({ raidModeEnabled: true, updatedAt: new Date() }).where(here);
  await writeAudit({ tx, guildId: guild.id, actorId: null, action: 'guild.update', targetType: 'guild', targetId: guild.id, changes: { raidModeEnabled: true } });
  return false;
}

export async function refuseOneTooMany(guildId: bigint): Promise<never> {
  const [{ guildUpdate }, { toGuild }, { getGuild }] = await Promise.all([import('../gateway/dispatch'), import('../lib/dto'), import('./guilds')]);
  const guild = await getGuild(guildId);
  if (guild) guildUpdate(toGuild(guild), guildId);
  return closed('raid_rate');
}
