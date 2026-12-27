import { describe, it, expect, afterAll, vi } from 'vitest';
import { Hono } from 'hono';
import { DEFAULT_EVERYONE_PERMISSIONS } from '@zekktris/shared/permissions';
import { messagesRouter } from '../src/routes/messages';
import { errorHandler } from '../src/middleware';
import { createSession } from '../src/auth/sessions';
import { signAccessToken } from '../src/auth/tokens';
import * as dispatch from '../src/gateway/dispatch';
import {
  lookupReactionRole,
  createMapping,
  deleteMapping,
  listForGuild,
} from '../src/services/reactionRoles';
import {
  createUser,
  createGuild,
  addMember,
  createRole,
  createChannel,
  createMessage,
  cleanupAll,
} from './seed';
import { probeDb, closeDb } from './db-available';

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping reaction-roles tests — no database reachable');
}

describe.runIf(dbReady)('reaction roles (integration)', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  async function fixture() {
    const owner = await createUser();
    const guildId = await createGuild(owner, 0n);
    const channelId = await createChannel(guildId);
    const messageId = await createMessage(channelId);
    return { owner, guildId, channelId, messageId };
  }

  it('createMapping then lookupReactionRole resolves the mapped role', async () => {
    const { owner, guildId, channelId, messageId } = await fixture();
    const role = await createRole(guildId, 0n, 1);
    await createMapping({ messageId, emoji: '👍', guildId, channelId, roleId: role, createdBy: owner });
    expect(await lookupReactionRole(messageId, '👍')).toBe(role);
    expect(await lookupReactionRole(messageId, '🎉')).toBeNull(); // unmapped emoji
  });

  it('createMapping upserts — re-mapping the same (message,emoji) redirects the role', async () => {
    const { owner, guildId, channelId, messageId } = await fixture();
    const roleA = await createRole(guildId, 0n, 1);
    const roleB = await createRole(guildId, 0n, 2);
    await createMapping({ messageId, emoji: '⭐', guildId, channelId, roleId: roleA, createdBy: owner });
    expect(await lookupReactionRole(messageId, '⭐')).toBe(roleA);
    await createMapping({ messageId, emoji: '⭐', guildId, channelId, roleId: roleB, createdBy: owner });
    expect(await lookupReactionRole(messageId, '⭐')).toBe(roleB); // redirected, not duplicated
  });

  it('deleteMapping removes the mapping and reports whether anything was deleted', async () => {
    const { owner, guildId, channelId, messageId } = await fixture();
    const role = await createRole(guildId, 0n, 1);
    await createMapping({ messageId, emoji: '🔥', guildId, channelId, roleId: role, createdBy: owner });
    expect(await deleteMapping({ guildId, messageId, emoji: '🔥', actorId: owner })).toBe(true);
    expect(await lookupReactionRole(messageId, '🔥')).toBeNull();
    expect(await deleteMapping({ guildId, messageId, emoji: '🔥', actorId: owner })).toBe(false); // already gone
  });

  it('leaves the mappings of other servers alone', async () => {
    const { owner, guildId, channelId, messageId } = await fixture();
    const role = await createRole(guildId, 0n, 1);
    await createMapping({ messageId, emoji: '🔥', guildId, channelId, roleId: role, createdBy: owner });
    // Anyone can make a server and have every right in it.
    const mine = await createGuild(await createUser(), 0n);
    expect(await deleteMapping({ guildId: mine, messageId, emoji: '🔥', actorId: owner })).toBe(false);
    expect(await lookupReactionRole(messageId, '🔥')).toBe(role);
  });

  it('listForGuild returns the guild mappings', async () => {
    const { owner, guildId, channelId, messageId } = await fixture();
    const role = await createRole(guildId, 0n, 1);
    await createMapping({ messageId, emoji: '✅', guildId, channelId, roleId: role, createdBy: owner });
    const list = await listForGuild(guildId);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      messageId: messageId.toString(),
      emoji: '✅',
      channelId: channelId.toString(),
      roleId: role.toString(),
    });
  });

  it('shows everyone the role that a reaction gives, and that it is gone with it', async () => {
    const owner = await createUser();
    const guildId = await createGuild(owner, DEFAULT_EVERYONE_PERMISSIONS);
    const channelId = await createChannel(guildId);
    const messageId = await createMessage(channelId);
    const role = await createRole(guildId, 0n, 1);
    await createMapping({ messageId, emoji: '👍', guildId, channelId, roleId: role, createdBy: owner });
    const member = await createUser();
    await addMember(guildId, member);
    const { session } = await createSession({ userId: member, userAgent: 'test', ipAddress: null });
    const authorization = `Bearer ${await signAccessToken({ userId: member, sessionId: session.id })}`;
    const app = new Hono();
    app.onError(errorHandler);
    app.route('/channels', messagesRouter);
    const told = vi.spyOn(dispatch, 'guildMemberUpdate');
    const react = async (method: string) => {
      const res = await app.request(`/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent('👍')}/@me`, { method, headers: { authorization } });
      expect(res.status).toBe(200);
      return told.mock.lastCall as [{ userId: string; roleIds: string[] }, bigint] | undefined;
    };

    expect(await react('PUT')).toMatchObject([{ userId: member.toString(), roleIds: [role.toString()] }, guildId]);
    expect(await react('DELETE')).toMatchObject([{ userId: member.toString(), roleIds: [] }, guildId]);
    expect(told).toHaveBeenCalledTimes(2);
    told.mockRestore();
  });
});
