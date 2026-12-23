/**
 * Someone has joined a server, or is no member any more
 * ------------------------------------------------------
 * Each way in and out saves the change first and then calls one of these. The
 * person's own devices show the server and get its events from the one until
 * the other; everyone who is in it sees them arrive and leave.
 */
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

/** By an invite, on the discovery page, or with a parent's yes. */
export async function announceJoin(guildId: bigint, userId: bigint): Promise<void> {
  const [guild, member] = await Promise.all([
    guilds.getGuild(guildId),
    members.getMemberDetailed(guildId, userId),
  ]);
  if (!guild || !member) return;
  dispatch.userJoinedGuild({
    userId,
    guildId,
    guildDTO: toGuild(guild),
    // The whole member: strict clients (iOS) can't use one without its
    // userId and guildId.
    memberDTO: toGuildMember(member.member, member.user, member.roleIds),
    // So that their connections get the channels' events now, not only after
    // the next reconnect.
    viewableChannelIds: await permissions.listViewableGuildChannelIds(guildId, userId),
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

/** Left, kicked or banned. */
export async function announceLeave(guildId: bigint, userId: bigint): Promise<void> {
  try {
    // Out of voice too: their LiveKit token is good for another hour.
    const seat = await voice.evictFromVoiceInGuild(userId, guildId);
    if (seat) {
      const { channelId } = seat;
      dispatch.voiceStateUpdate({
        guildId,
        channelId,
        voiceState: leftVoiceStateDTO({ userId, guildId, channelId }),
      });
    }
  } finally {
    dispatch.userLeftGuild({ userId, guildId });
  }
}
