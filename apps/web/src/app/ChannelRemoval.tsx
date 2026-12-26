/** Asks, then deletes a channel, a category with all that is in it, or the messages of a channel. */
import { useRef } from 'react';
import { ApiError, type Channel, type RestClient } from '@zekktris/client';
import { useAuth } from '../auth/AuthContext';
import { useAppStateSelector } from '../state/AppState';
import { useToasts } from '../state/Toasts';
import { ConfirmDialog } from './ConfirmDialog';

export interface Removal {
  what: 'channel' | 'messages';
  channel: Channel;
}

export function ChannelRemoval({
  what,
  channel,
  inside,
  onDeleted,
  onClose,
}: Removal & {
  /** How many channels are in it, if it is a category. */
  inside: number;
  /** The channel is gone. */
  onDeleted: () => void;
  onClose: () => void;
}) {
  const { rest } = useAuth();
  const loadChannels = useAppStateSelector((v) => v.loadChannels);
  const toasts = useToasts();
  const listed = useRef(true);
  listed.current = useAppStateSelector(
    (v) => !!v.state.channelsByGuild[channel.guildId ?? '']?.some((c) => c.id === channel.id),
  );
  const category = channel.type === 'guild_category';
  const name = category ? (channel.name ?? 'this category') : `#${channel.name ?? 'channel'}`;

  async function purge() {
    const count = await purgeAll(rest, channel.id);
    toasts.push(
      count === 0 ? 'Channel was already empty' : `Purged ${count.toLocaleString()} ${count === 1 ? 'message' : 'messages'}`,
      'success',
    );
  }

  async function remove() {
    await rest.deleteChannel(channel.id);
    toasts.push(category ? 'Category deleted' : 'Channel deleted', 'success');
    // The live event removes it, and nearly always comes first. Until it is
    // gone one would only be led back to it.
    if (listed.current && channel.guildId) await loadChannels(channel.guildId).catch(() => undefined);
    onDeleted();
  }

  const run = (action: () => Promise<void>) => () =>
    action().catch((e: unknown) => toasts.push(e instanceof ApiError ? e.message : "That didn't work", 'error'));

  return what === 'messages' ? (
    <ConfirmDialog title={`Purge ${name}?`} action="Purge" destructive onConfirm={run(purge)} onClose={onClose}>
      This deletes every message in the channel. The channel itself stays. It can't be undone.
    </ConfirmDialog>
  ) : (
    <ConfirmDialog title={`Delete ${name}?`} action="Delete" destructive onConfirm={run(remove)} onClose={onClose}>
      {!category
        ? 'This permanently deletes the channel and its messages.'
        : inside === 0
          ? 'This deletes the category. There are no channels in it.'
          : `This also permanently deletes ${inside === 1 ? 'the channel' : `the ${inside} channels`} in it and all their messages.`}
    </ConfirmDialog>
  );
}

/** How many messages went. The server takes at most 1000 at a time; the 50 rounds only keep a fault from going on for ever. */
async function purgeAll(rest: RestClient, channelId: string): Promise<number> {
  let total = 0;
  for (let round = 0; round < 50; round++) {
    const { deleted, done } = await rest.purgeChannel(channelId);
    total += deleted;
    if (done) break;
  }
  return total;
}
