/**
 * Two devices of one person come to a stage at the same moment, or somebody taps
 * twice: both looked, found nobody, and the second one got "internal error"
 * because the first had taken the seat meanwhile.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { Permissions as P } from '@zekktris/shared/permissions';
import { db, schema } from '../src/db';
import { joinStage, listParticipants } from '../src/services/stage';
import { nextSnowflake } from '../src/snowflake';
import { addMember, cleanupAll, createGuild, createUser } from './seed';
import { closeDb, probeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping stage tests — no database reachable');
}

describe.runIf(dbReady)('coming to a stage', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('works on two devices at once', async () => {
    const [userId, channelId] = [await createUser(), nextSnowflake()];
    const guildId = await createGuild(userId, P.VIEW_CHANNEL | P.CONNECT | P.SPEAK | P.MANAGE_CHANNELS);
    await addMember(guildId, userId);
    await db.insert(schema.channels).values({ id: channelId, type: 'guild_stage', guildId, name: 'stage' });

    const both = await Promise.all(Array.from({ length: 8 }, () => joinStage({ channelId, userId, guildId })));
    const [seat, ...more] = await listParticipants(channelId);
    expect(more).toEqual([]);
    // Whoever comes first speaks, and is let speak on each of them.
    expect(seat!.isSpeaker).toBe(true);
    for (const { participant, sources } of both) {
      expect(participant).toEqual(seat);
      expect(sources).toHaveLength(4);
    }
  });
});
