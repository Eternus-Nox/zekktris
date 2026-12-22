import type { SelfUser } from '@zekktris/client';

export type ServerBar = Pick<SelfUser, 'guildOrder' | 'guildFolders'>;

/**
 * What is different from the server bar we have (SERVER_BAR_UPDATE, or
 * READY's user after a reconnect). Null when nothing is, as with the echo of
 * our own change: a new auth user object makes the app subscribe to the
 * gateway again.
 */
export function serverBarChange(have: ServerBar, got: ServerBar | undefined): ServerBar | null {
  const change: ServerBar = {};
  if (got?.guildOrder && JSON.stringify(got.guildOrder) !== JSON.stringify(have.guildOrder)) {
    change.guildOrder = got.guildOrder;
  }
  if (got?.guildFolders && JSON.stringify(got.guildFolders) !== JSON.stringify(have.guildFolders ?? [])) {
    change.guildFolders = got.guildFolders;
  }
  return Object.keys(change).length > 0 ? change : null;
}
