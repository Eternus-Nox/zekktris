/**
 * A channel's or category's settings, permissions and webhooks: each as a tab,
 * for those who may change them.
 *
 * Slowmode (rateLimitPerUser) is the per-user cooldown between messages.
 * The picker offers Discord's canonical step set rather than a free-form
 * number input — most users don't have an intuition for "what does 47
 * seconds of slowmode feel like?" but they do recognize "slow / medium /
 * very slow" buckets.
 */
import { useEffect, useRef, useState } from 'react';
import { ApiError, type Channel } from '@zekktris/client';
import { useAuth } from '../auth/AuthContext';
import { useAppStateSelector } from '../state/AppState';
import type { ChannelRights } from '../lib/channelRights';
import { useToasts } from '../state/Toasts';
import { Hash, Trash, MicOff } from '../lib/icons';
import { ModalHeader } from '../lib/ModalHeader';
import { Portal } from '../lib/Portal';
import { ChannelPermissionsTab } from './ChannelPermissionsTab';
import { ChannelWebhooksTab } from './ChannelWebhooksTab';
import type { Removal } from './ChannelRemoval';

const SLOWMODE_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 0, label: 'Off' },
  { value: 5, label: '5 sec' },
  { value: 10, label: '10 sec' },
  { value: 30, label: '30 sec' },
  { value: 60, label: '1 min' },
  { value: 300, label: '5 min' },
  { value: 900, label: '15 min' },
  { value: 3600, label: '1 hour' },
];

export function ChannelEditModal({
  channel,
  rights,
  onRemove,
  onClose,
}: {
  channel: Channel;
  rights: ChannelRights;
  /** Asked to delete it, or its messages. */
  onRemove: (what: Removal['what']) => void;
  onClose: () => void;
}) {
  const { rest } = useAuth();
  const loadChannels = useAppStateSelector((v) => v.loadChannels);
  const toasts = useToasts();
  const nameRef = useRef<HTMLInputElement>(null);

  const [name, setName] = useState(channel.name ?? '');
  const [topic, setTopic] = useState(channel.topic ?? '');
  const [slowmode, setSlowmode] = useState(channel.rateLimitPerUser);
  // Only used when channel.type === 'guild_link'. Initialized from the
  // current row; the input renders below the topic field for link
  // channels and is the only field that's actually meaningful for them
  // (topic + slowmode don't apply, but we keep the fields visible for
  // the legacy migration case where a link channel inherited a topic).
  const [linkUrl, setLinkUrl] = useState(channel.linkUrl ?? '');
  // Voice channels only — whether voice (talking) is disabled in the channel.
  const [voiceDisabled, setVoiceDisabled] = useState(channel.voiceDisabled === true);
  const [submitting, setSubmitting] = useState(false);

  // Latest-onClose ref. ChannelList recreates its inline onClose on
  // every render (voice presence, drag state, mentions, etc.), so
  // depending on onClose in an effect makes that effect re-run
  // constantly — the original code re-stole focus to the name input
  // and even re-selected the text on every parent re-render, making
  // it impossible to type in any other field.
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });

  // Focus + select the name once on mount. Empty deps so it does NOT
  // re-fire when the parent re-renders.
  useEffect(() => {
    nameRef.current?.focus();
    nameRef.current?.select();
  }, []);

  // Escape closes the modal. Listener registered once; reads the
  // latest onClose through the ref.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  function normalize(raw: string): string {
    // Categories, voice, and stage channels are spoken/social names —
    // allow caps and spaces ("Movie Night", "Main Stage"). Text,
    // forum, and link channels are referenced as URL-like mentions
    // and stay in the lowercase-hyphenated form.
    if (
      channel.type === 'guild_category' ||
      channel.type === 'guild_voice' ||
      channel.type === 'guild_stage'
    ) {
      return raw.slice(0, 100);
    }
    return raw
      .toLowerCase()
      .replace(/\s+/g, '-')
      .replace(/[^a-z0-9\-_]/g, '')
      .slice(0, 100);
  }

  // For link channels, the URL must remain a valid http(s) string for
  // Save to be enabled. Mirrors the create-modal client validation;
  // server validates regardless.
  const linkUrlOk = (() => {
    if (channel.type !== 'guild_link') return true;
    if (!linkUrl.trim()) return false;
    try {
      const u = new URL(linkUrl.trim());
      return u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
      return false;
    }
  })();
  const dirty =
    name !== (channel.name ?? '') ||
    topic !== (channel.topic ?? '') ||
    slowmode !== channel.rateLimitPerUser ||
    (channel.type === 'guild_voice' && voiceDisabled !== (channel.voiceDisabled === true)) ||
    (channel.type === 'guild_link' && linkUrl.trim() !== (channel.linkUrl ?? ''));

  async function save() {
    if (!dirty || submitting || !linkUrlOk) return;
    setSubmitting(true);
    try {
      // Only send fields that actually changed — avoids noop database writes
      // and reduces the chance the server's validation rejects an unmodified
      // value (e.g. a topic that's currently null shouldn't be re-set to '').
      await rest.patchChannel(channel.id, {
        name: name !== (channel.name ?? '') ? name : undefined,
        topic: topic !== (channel.topic ?? '') ? topic || null : undefined,
        rateLimitPerUser: slowmode !== channel.rateLimitPerUser ? slowmode : undefined,
        // voiceDisabled only carried on voice channels — server rejects on
        // other types.
        ...(channel.type === 'guild_voice' && voiceDisabled !== (channel.voiceDisabled === true)
          ? { voiceDisabled }
          : {}),
        // linkUrl only carried on link channels — server rejects on
        // other types.
        ...(channel.type === 'guild_link' && linkUrl.trim() !== (channel.linkUrl ?? '')
          ? { linkUrl: linkUrl.trim() }
          : {}),
      });
      if (channel.guildId) await loadChannels(channel.guildId);
      toasts.push('Channel updated', 'success');
      onClose();
    } catch (e) {
      toasts.push(e instanceof ApiError ? e.message : 'Update failed', 'error');
    } finally {
      setSubmitting(false);
    }
  }

  const tabs = [
    rights.settings && ('settings' as const),
    rights.permissions && ('permissions' as const),
    rights.webhooks && ('webhooks' as const),
  ].filter((t) => t !== false);
  const [chosen, setTab] = useState(tabs[0]);
  // The one that was open may be gone with the right to it.
  const tab = chosen && tabs.includes(chosen) ? chosen : tabs[0];

  return (
    <Portal>
      <div
        className="fixed inset-0 bg-black/60 z-50 flex items-stretch sm:items-center justify-center sm:p-4"
        onClick={onClose}
      >
      <div
        className={`bg-bg-1 border border-line shadow-xl w-full overflow-hidden flex flex-col h-full sm:h-auto sm:rounded-lg pt-[var(--top-edge)] pb-[var(--safe-bottom)] sm:pt-0 sm:pb-0 ${
          tab === 'permissions' || tab === 'webhooks' ? 'sm:max-w-3xl' : 'sm:max-w-md'
        } sm:max-h-[85vh]`}
        onClick={(e) => e.stopPropagation()}
      >
        <ModalHeader
          title={channel.name ?? '(unnamed)'}
          icon={<Hash size={16} className="text-ink-3" />}
          onClose={onClose}
        />

        <div className="px-5 pt-3 border-b border-line shrink-0">
          <div className="flex gap-1">
            {tabs.map((t) => (
              <button
                key={t}
                onClick={() => setTab(t)}
                className={`px-3 py-1.5 text-sm capitalize border-b-2 -mb-px transition-colors ${
                  tab === t ? 'border-accent text-ink-1' : 'border-transparent text-ink-3 hover:text-ink-2'
                }`}
              >
                {t}
              </button>
            ))}
          </div>
        </div>

        {tab === 'permissions' ? (
          <div className="px-5 py-4 overflow-y-auto scrollbar-thin">
            <ChannelPermissionsTab channel={channel} />
          </div>
        ) : tab === 'webhooks' ? (
          <div className="px-5 py-4 overflow-y-auto scrollbar-thin">
            <ChannelWebhooksTab channel={channel} />
          </div>
        ) : tab === 'settings' ? (
          <>
        <div className="px-5 py-4 space-y-4 overflow-y-auto scrollbar-thin">
          {/* Name */}
          <label className="block">
            <span className="text-xs uppercase tracking-wider text-ink-3 font-semibold">
              {channel.type === 'guild_category' ? 'Category name' : 'Channel name'}
            </span>
            <input
              ref={nameRef}
              type="text"
              value={name}
              maxLength={100}
              onChange={(e) => setName(normalize(e.target.value))}
              onKeyDown={(e) => e.key === 'Enter' && save()}
              className="mt-1 w-full px-3 py-2 bg-bg-2 border border-line rounded-md text-sm text-ink-1"
            />
          </label>

          {/* URL — link channels only. The bookmark target. Member
              clicks on this channel in the sidebar will be asked to
              confirm before being opened in a new tab. */}
          {channel.type === 'guild_link' && (
            <label className="block">
              <span className="text-xs uppercase tracking-wider text-ink-3 font-semibold">URL</span>
              <input
                type="url"
                value={linkUrl}
                onChange={(e) => setLinkUrl(e.target.value)}
                placeholder="https://example.com/docs"
                maxLength={2048}
                className="mt-1 w-full px-3 py-2 bg-bg-2 border border-line rounded-md text-sm text-ink-1"
              />
              <span className="block text-xs text-ink-3 mt-1">
                Must be a full http or https URL. Members will be asked to
                confirm before being sent here.
              </span>
            </label>
          )}

          {/* Topic — text channels only */}
          {channel.type === 'guild_text' && (
            <label className="block">
              <span className="text-xs uppercase tracking-wider text-ink-3 font-semibold">Topic</span>
              <textarea
                value={topic}
                placeholder="What's this channel about?"
                maxLength={1024}
                rows={2}
                onChange={(e) => setTopic(e.target.value)}
                className="mt-1 w-full px-3 py-2 bg-bg-2 border border-line rounded-md text-sm text-ink-1 resize-none"
              />
              <span className="block text-xs text-ink-3 mt-1">
                Shown at the top of the channel — quick context for newcomers.
              </span>
            </label>
          )}

          {/* Slowmode — text channels only */}
          {channel.type === 'guild_text' && (
            <label className="block">
              <span className="text-xs uppercase tracking-wider text-ink-3 font-semibold">Slow mode</span>
              <select
                value={slowmode}
                onChange={(e) => setSlowmode(Number(e.target.value))}
                className="mt-1 w-full px-3 py-2 bg-bg-2 border border-line rounded-md text-sm text-ink-1"
              >
                {SLOWMODE_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
              <span className="block text-xs text-ink-3 mt-1">
                Members can send one message per interval. Useful in busy channels.
              </span>
            </label>
          )}

          {/* Disable voice — voice channels only. When on, participants can
              join (and see who's there) but no one can talk; mics are
              disabled at the server. Same effect as the AFK channel. */}
          {channel.type === 'guild_voice' && (
            <div className="block">
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs uppercase tracking-wider text-ink-3 font-semibold inline-flex items-center gap-1.5">
                  <MicOff size={13} className="shrink-0" />
                  Disable voice
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={voiceDisabled}
                  onClick={() => setVoiceDisabled((v) => !v)}
                  className={`relative w-10 h-6 rounded-full transition-colors shrink-0 ${
                    voiceDisabled ? 'bg-accent' : 'bg-bg-3'
                  }`}
                  title={voiceDisabled ? 'Allow talking in this channel' : 'Disable talking in this channel'}
                >
                  <span
                    className={`absolute top-0.5 w-5 h-5 rounded-full bg-white transition-all ${
                      voiceDisabled ? 'left-[18px]' : 'left-0.5'
                    }`}
                    aria-hidden
                  />
                </button>
              </div>
              <span className="block text-xs text-ink-3 mt-1">
                When on, people can join the channel but no one can talk — mics
                are disabled at the server.
              </span>
            </div>
          )}

          <div className="pt-3 border-t border-line space-y-2">
            {rights.purge && (
              <button
                onClick={() => onRemove('messages')}
                className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-md border border-amber-500/30 text-amber-300 hover:bg-amber-500/10 text-sm"
              >
                <Trash size={14} />
                <span>Purge all messages</span>
              </button>
            )}
            <button
              onClick={() => onRemove('channel')}
              className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-md border border-red-500/30 text-red-400 hover:bg-red-500/10 text-sm"
            >
              <Trash size={14} />
              <span>{channel.type === 'guild_category' ? 'Delete category' : 'Delete channel'}</span>
            </button>
          </div>
        </div>

        <div className="px-5 py-3 border-t border-line bg-bg-2 flex justify-end gap-2 shrink-0">
          <button
            onClick={onClose}
            className="px-3 py-1.5 rounded-md text-ink-2 hover:bg-bg-3 text-sm"
          >
            Cancel
          </button>
          <button
            onClick={save}
            disabled={!dirty || submitting || !linkUrlOk}
            className="px-4 py-1.5 rounded-md bg-accent text-white text-sm font-medium disabled:opacity-50"
          >
            {submitting ? 'Saving…' : 'Save'}
          </button>
        </div>
        </>
        ) : null}
      </div>
      </div>
    </Portal>
  );
}
