/**
 * What the current user may do with the channels of a server. The server says
 * so in its channel list, of each channel and of the server as a whole, and
 * checks every change all the same: this only keeps the app from offering what
 * would be refused.
 */
import type { Channel } from '@zekktris/client';
import { hasPermissionBit, parsePerms } from './permissions';

const ADMINISTRATOR = 0;
const MANAGE_MESSAGES = 4;
const MANAGE_CHANNELS = 10;
const MANAGE_ROLES = 12;
const MANAGE_WEBHOOKS = 20;

export interface ChannelRights {
  /** Its name, topic and the like, and deleting it. */
  settings: boolean;
  /** Who may do what in it. */
  permissions: boolean;
  webhooks: boolean;
  /** Clearing all its messages. */
  purge: boolean;
  /** Any part of the edit dialog. */
  edit: boolean;
}

/** `server`: their rights in the server as a whole, for a channel that the list hasn't told of. */
export function channelRights(channel: Channel, server: bigint): ChannelRights {
  const rights = channel.permissions === undefined ? server : parsePerms(channel.permissions);
  const settings = hasPermissionBit(rights, MANAGE_CHANNELS);
  const permissions = hasPermissionBit(rights, MANAGE_ROLES);
  const text = channel.type === 'guild_text';
  const webhooks = text && hasPermissionBit(rights, MANAGE_WEBHOOKS);
  const purge = text && hasPermissionBit(rights, MANAGE_MESSAGES);
  return { settings, permissions, webhooks, purge, edit: settings || permissions || webhooks };
}

/** Making channels and moving them about. */
export const mayManageChannels = (server: bigint): boolean => hasPermissionBit(server, MANAGE_CHANNELS);

/** Whether they may manage anything, if only in one channel. */
export function managesAnything(channels: Channel[], server: bigint): boolean {
  return channels.some((channel) => {
    const { edit, purge } = channelRights(channel, server);
    return edit || purge;
  });
}

/**
 * Whether the members of a role may manage more or less than before, now that its
 * permissions changed or it was deleted. If they weren't known before, perhaps.
 */
export function changesManaging(before: string | undefined, after: string | undefined): boolean {
  if (before === undefined) return true;
  const changed = parsePerms(before) ^ parsePerms(after);
  return [ADMINISTRATOR, MANAGE_MESSAGES, MANAGE_CHANNELS, MANAGE_ROLES, MANAGE_WEBHOOKS].some((bit) =>
    hasPermissionBit(changed, bit),
  );
}

/**
 * Who finds "Copy Channel ID" and "Copy Server ID" in the menus: the server's
 * owner, its administrators, and the admins of the whole instance. An id is no
 * secret, it is only of no use to most.
 */
export function mayCopyIds(
  server: { ownerId: string } | undefined,
  user: { id: string; isAdmin?: boolean } | null | undefined,
  serverRights: bigint,
): boolean {
  if (!server || !user) return false;
  return user.isAdmin === true || server.ownerId === user.id || hasPermissionBit(serverRights, ADMINISTRATOR);
}
