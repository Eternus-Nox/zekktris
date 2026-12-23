/**
 * Someone is a member of a server now
 * ------------------------------------
 * Each way into a server that exists (an invite, the discovery page, a
 * parent's yes) saves the membership first and then calls this. The person's
 * own devices show the server from here on, and get its events; everyone who
 * is in it sees them arrive.
 */
import * as dispatch from '../gateway/dispatch';
import { toGuild, toGuildMember } from '../lib/dto';
import * as guilds from './guilds';
import * as members from './members';
import * as permissions from './permissions';
import * as welcome from './welcome';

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
  // After the line above, or they would miss their own greeting. Its failure
  // is its own business (it logs it).
  void welcome.postWelcomeMessage(guildId, userId);
}
