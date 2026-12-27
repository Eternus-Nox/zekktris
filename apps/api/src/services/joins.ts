/**
 * Someone has joined a server, or is no member any more
 * ------------------------------------------------------
 * Each way in and out saves the change first and then calls one of these. The
 * person's own devices show the server and get its events from the one until
 * the other; everyone who is in it sees them arrive and leave.
 */
import { and, asc, eq, inArray } from 'drizzle-orm';
import { db, schema } from '../db';
import { errors } from '../errors';
import * as dispatch from '../gateway/dispatch';
import { leftVoiceStateDTO, toGuild, toGuildMember } from '../lib/dto';
import { RateLimiter } from '../lib/rateLimit';
import * as guilds from './guilds';
import * as members from './members';
import * as permissions from './permissions';
import * as voice from './voice';
import * as welcome from './welcome';

// Every member hears of each join, and a greeting may be posted for it.
const joinsByUser = new RateLimiter(30, 10 * 60_000, 'guild-join');

/** Before someone gets into a server by themselves. */
export async function limitJoins(userId: bigint): Promise<void> {
  const r = await joinsByUser.consume(userId.toString());
  if (!r.ok) throw errors.rateLimited(Math.ceil(r.retryAfterMs / 1000));
}

/** They are in, and would be there unseen if the database failed just now: to
 *  come in once more tells nobody anything. */
async function atLast<T>(read: () => Promise<T>): Promise<T> {
  for (let tried = 1; ; tried++) {
    try {
      return await read();
    } catch (err) {
      if (tried === 3) throw err;
      await new Promise((resolve) => setTimeout(resolve, tried * 250));
    }
  }
}

/** By an invite, on the discovery page, or with a parent's yes. */
export async function announceJoin(guildId: bigint, userId: bigint): Promise<void> {
  const [guild, member, viewableChannelIds] = await atLast(() =>
    Promise.all([
      guilds.getGuild(guildId),
      members.getMemberDetailed(guildId, userId),
      // So that their connections get the channels' events now, not only after
      // the next reconnect.
      permissions.listViewableGuildChannelIds(guildId, userId),
    ]),
  );
  if (!guild || !member) return;
  dispatch.userJoinedGuild({
    userId,
    guildId,
    guildDTO: toGuild(guild),
    // The whole member: strict clients (iOS) can't use one without its
    // userId and guildId.
    memberDTO: toGuildMember(member.member, member.user, member.roleIds),
    viewableChannelIds,
  });
  // Whoever left again, or was removed, while we were reading above: that was
  // announced before this, and they would keep getting the server's events.
  if (!(await members.getMember(guildId, userId))) {
    dispatch.userLeftGuild({ userId, guildId });
    return;
  }
  // They have to be in, or they would miss their own greeting. Its failure is
  // its own business (it logs it).
  void welcome.postWelcomeMessage(guildId, userId);
}

/** Where somebody lands who has come in: in the channel of their invite, or else
 *  in the first text channel. Never where they see nothing. */
export async function landingChannel(guildId: bigint, userId: bigint, ofInvite?: bigint): Promise<bigint | null> {
  const seen = await permissions.listViewableGuildChannelIds(guildId, userId);
  if (ofInvite !== undefined && seen.includes(ofInvite)) return ofInvite;
  const { id, type, position } = schema.channels;
  const [first] = await db
    .select({ id })
    .from(schema.channels)
    .where(and(inArray(id, seen), eq(type, 'guild_text')))
    .orderBy(asc(position), asc(id))
    .limit(1);
  return first?.id ?? null;
}

/** Left, kicked or banned. */
export async function announceLeave(guildId: bigint, userId: bigint): Promise<void> {
  try {
    await endCalls(guildId, userId);
  } finally {
    dispatch.userLeftGuild({ userId, guildId });
  }
}

/** Out of the calls and off the stages of a server, for whoever may not talk in
 *  it any more: LiveKit would let them stay for as long as they like. */
export async function endCalls(guildId: bigint, userId: bigint): Promise<void> {
  const seat = await voice.evictFromVoiceInGuild(userId, guildId);
  if (!seat) return;
  const { channelId } = seat;
  dispatch.voiceStateUpdate({
    guildId,
    channelId,
    voiceState: leftVoiceStateDTO({ userId, guildId, channelId }),
  });
}

/**
 * For whoever has just taken a seat in a call or on a stage: looked at once
 * more. They may have been banned, thrown out, timed out or blocked, or have lost
 * the channel, since the first look, and whatever takes seats away then found
 * none yet. They leave again, and their pass is not given out.
 */
export async function stayOnlyIf(mayStay: () => Promise<unknown>, leave: () => Promise<void>): Promise<void> {
  try {
    await mayStay();
  } catch (err) {
    await leave();
    throw err;
  }
}
