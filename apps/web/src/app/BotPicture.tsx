/**
 * A bot's picture in the settings of whoever made it. It is its own button, as
 * one's own picture is further up: one click chooses another one.
 */
import { useRef, useState } from 'react';
import { ApiError, type Bot } from '@zekktris/client';
import { useAuth } from '../auth/AuthContext';
import { AvatarImage } from '../lib/AvatarImage';
import { avatarColor, avatarInitials } from '../lib/avatar';
import { Camera } from '../lib/icons';
import { pictureToSend } from '../lib/pictureUpload';
import { useToasts } from '../state/Toasts';
import { TransferRing } from './UploadProgressViews';

export function BotPicture({ bot, onChange }: { bot: Bot; onChange: (bot: Bot) => void }) {
  const { rest } = useAuth();
  const toasts = useToasts();
  const input = useRef<HTMLInputElement>(null);
  /** The chosen one, shown while it is on its way. */
  const [sending, setSending] = useState<string | null>(null);

  async function send(file: File) {
    const picked = URL.createObjectURL(file);
    setSending(picked);
    try {
      onChange((await rest.uploadBotAvatar(bot.id, await pictureToSend(file))).bot);
      toasts.push('Picture changed', 'success');
    } catch (e) {
      toasts.push(e instanceof ApiError ? e.message : 'Could not change the picture', 'error');
    } finally {
      setSending(null);
      // The stored one takes its place first.
      setTimeout(() => URL.revokeObjectURL(picked), 1500);
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={() => input.current?.click()}
        disabled={sending !== null}
        aria-label={`Change the picture of ${bot.displayName}`}
        title="Change picture"
        className="relative shrink-0"
      >
        <span
          aria-hidden="true"
          className={`relative w-10 h-10 rounded-full flex items-center justify-center text-sm font-semibold overflow-hidden ${avatarColor(bot.id)}`}
        >
          <span className="zk-avatar-initials">{avatarInitials(bot.displayName)}</span>
          <AvatarImage src={sending ?? bot.avatarUrl} />
        </span>
        {sending && (
          <span className="absolute inset-0 grid place-items-center rounded-full bg-black/50">
            <TransferRing fraction={null} size={22} />
          </span>
        )}
        <span className="absolute -bottom-0.5 -right-0.5 w-[18px] h-[18px] grid place-items-center rounded-full bg-accent text-white border-2 border-bg-2">
          <Camera size={9} />
        </span>
      </button>
      <input
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) void send(file);
        }}
      />
    </>
  );
}
