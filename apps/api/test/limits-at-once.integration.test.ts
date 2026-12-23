import { describe, it, expect, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import { db, schema } from '../src/db';
import { createBot, registerBotCommand } from '../src/services/bots';
import { createReport } from '../src/services/reports';
import { createUser, createGuild, addMember, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping limits-at-once tests — no database reachable');
}

const made = <T>(results: PromiseSettledResult<T>[]) => results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));

// These counted first and wrote afterwards: requests at the same moment all
// found room for one more.
describe.runIf(dbReady)('several requests at the same moment', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  it('30 bots at once make 25, and 55 commands at once 50', async () => {
    const ownerId = await createUser();
    const bots = made(
      await Promise.allSettled(
        Array.from({ length: 30 }, (_, i) => createBot({ ownerId, username: `b${i}_${ownerId}`, displayName: 'Bot' })),
      ),
    );
    expect(bots).toHaveLength(25);
    const botId = bots[0]!.bot.id;
    const commands = await Promise.allSettled(
      Array.from({ length: 55 }, (_, i) =>
        registerBotCommand({ botId, ownerId, guildId: null, name: `c${i}`, description: 'does it' }),
      ),
    );
    expect(made(commands)).toHaveLength(50);
    expect(await db.select().from(schema.botCommands).where(eq(schema.botCommands.botId, botId))).toHaveLength(50);
  });

  it('reporting somebody several times at once is one report', async () => {
    const [reporterId, targetUserId] = [await createUser(), await createUser()];
    const guildId = await createGuild(targetUserId);
    await addMember(guildId, reporterId);
    const reports = await Promise.all(
      Array.from({ length: 6 }, () => createReport({ guildId, reporterId, targetType: 'user', targetUserId, reason: 'spam' })),
    );
    expect(new Set(reports.map((r) => r.id)).size).toBe(1);
    expect(await db.select().from(schema.reports).where(eq(schema.reports.reporterId, reporterId))).toHaveLength(1);
  });
});
