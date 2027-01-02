/**
 * The question before a direct chat is closed. Closing deletes the person's
 * own copy for good: what the two write afterwards is a new, empty chat.
 *
 * Hosted beside the chat's settings, not inside them: they close at a click
 * outside, and this box would count as outside.
 */
import { ApiError, type Channel } from '@zekktris/client';
import { useAuth } from '../auth/AuthContext';
import { useToasts } from '../state/Toasts';
import { ConfirmDialog } from './ConfirmDialog';

export function CloseChat({
  channel,
  name,
  onClosed,
  onClose,
}: {
  channel: Channel;
  /** The other person, as this one calls them. */
  name: string;
  onClosed: () => void;
  onClose: () => void;
}) {
  const { rest } = useAuth();
  const toasts = useToasts();
  async function close() {
    try {
      // The chat goes from the list by itself (CHANNEL_DELETE).
      await rest.closeDM(channel.id);
      onClosed();
    } catch (e) {
      toasts.push(e instanceof ApiError ? e.message : 'Could not close this chat', 'error');
    }
  }
  return (
    <ConfirmDialog
      title={`Close your chat with ${name}?`}
      action="Close DM"
      destructive
      onConfirm={close}
      onClose={onClose}
    >
      This deletes your copy, and nobody can bring it back. {name} keeps theirs. If you write to
      each other again, a new, empty chat begins.
    </ConfirmDialog>
  );
}
