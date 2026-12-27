/**
 * POST /channels/move is no way to find out who is in a call.
 *
 * It said "not in voice" about one person, "Cannot move users in DM calls"
 * about another, and handed out the voice state of whoever was in the channel
 * that was named: to anybody who was signed in, blocked or not.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { Permissions as P } from '@zekktris/shared/permissions';
import { db, schema } from '../src/db';
import { joinVoice, moveVoiceMember } from '../src/services/voice';
import { nextSnowflake } from '../src/snowflake';
import { addMember, addOverride, addRelationship, cleanupAll, createDmChannel, createGuild, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping voice-move tests — no database reachable');
}

async function voiceChannel(guildId: bigint): Promise<bigint> {
  const id = nextSnowflake();
  await db.insert(schema.channels).values({ id, type: 'guild_voice', guildId, name: 'voice' });
  return id;
}

describe.runIf(dbReady)('moving somebody', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('tells nothing about a call that one cannot see', async () => {
    const [owner, member, stranger, talks, calls, idle] = await Promise.all(Array.from({ length: 6 }, () => createUser()));
    const guildId = await createGuild(owner!, P.VIEW_CHANNEL | P.CONNECT | P.MOVE_MEMBERS);
    for (const who of [owner!, member!, talks!]) await addMember(guildId, who);
    const [open, hidden] = [await voiceChannel(guildId), await voiceChannel(guildId)];
    await addOverride(hidden, 'role', guildId, 0n, P.VIEW_CHANNEL);
    await addOverride(hidden, 'member', talks!, P.VIEW_CHANNEL, 0n);
    await joinVoice(talks!, hidden);
    await addRelationship(calls!, idle!, 'friend');
    await addRelationship(idle!, calls!, 'friend');
    const dm = await createDmChannel([calls!, idle!]);
    await joinVoice(calls!, dm);

    const said = async (callerId: bigint, targetUserId: bigint, targetChannelId: bigint) =>
      moveVoiceMember({ callerId, targetUserId, targetChannelId }).then(() => 'moved', (err: Error) => err.message);
    for (const who of [stranger!, member!]) {
      for (const whom of [talks!, calls!, idle!]) {
        for (const channel of [open, hidden, dm]) expect(await said(who, whom, channel)).toBe('User is not in voice');
      }
    }
    // Whoever sees it hears what is the matter.
    expect(await said(idle!, calls!, open)).toBe('Cannot move users in DM calls');
    expect(await said(owner!, talks!, hidden)).toBe('moved');
    expect(await said(owner!, talks!, open)).toBe('moved');
  });
});
