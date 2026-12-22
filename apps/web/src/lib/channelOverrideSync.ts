import { ApiError, type RestClient } from '@zekktris/client';

/**
 * "Sync to category": clear every override on a channel so it inherits its
 * category's permissions. One request, which the server applies all at once
 * or not at all. Deleting the overrides one by one could cut the caller off
 * halfway (their role's view allow gone, the @everyone deny still there) and
 * leave the channel hidden from them and from that role.
 *
 * Returns the toast to show: success, or the server's reason it refused.
 */
export async function syncChannelToCategory(
  rest: Pick<RestClient, 'syncChannelPermissionsToCategory'>,
  channelId: string,
): Promise<{ ok: boolean; message: string }> {
  try {
    await rest.syncChannelPermissionsToCategory(channelId);
    return { ok: true, message: 'Synced to category' };
  } catch (e) {
    return { ok: false, message: e instanceof ApiError ? e.message : 'Sync failed' };
  }
}
