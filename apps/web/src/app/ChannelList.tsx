/**
 * The channels of the server that is open, grouped by category. The header
 * leads to the server's menu.
 *
 * What one may do with a channel sits in its menu: a right click opens it, or a
 * finger held on the row. With a mouse there is a pencil as well, on hover.
 * Holding and moving drags (lib/useChannelDragReorder).
 */

import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { useNavigate } from '../lib/router';
import { ApiError, type Channel, type Guild } from '@zekktris/client';
import { useAppStateSelector, isChannelUnread, channelMentionCount, effectiveNotificationLevel, type NotificationLevel } from '../state/AppState';
import { useAuth } from '../auth/AuthContext';
import { useToasts } from '../state/Toasts';
// Lazy-loaded: this modal (and its role/member/automod editors) is ~120 KB and
// only mounts when the user opens server settings. Keeping it out of the eager
// bundle shrinks first paint; the chunk is fetched on first open and cached.
const GuildSettingsModal = lazy(() =>
  import('./GuildSettingsModal').then((m) => ({ default: m.GuildSettingsModal })),
);
import { Banner } from './Banner';
import { GuildInfoCard } from './GuildInfoCard';
import { ChannelCreateModal } from './ChannelCreateModal';
import { ChannelEditModal } from './ChannelEditModal';
import { ChannelRemoval, type Removal } from './ChannelRemoval';
import { ConfirmDialog } from './ConfirmDialog';
import { BrowseRolesModal } from './BrowseRolesModal';
import { EventsModal } from './EventsModal';
import { AtSign, Bell, BellOff, Check, Copy, Hash, ChevronRight, ChevronDown, Edit, Volume2, MicOff, HeadphonesOff, Radio, Lock, Plus, Forum, Settings, ExternalLink, Trash, Users as UsersIcon } from '../lib/icons';
import { Portal } from '../lib/Portal';
import { SpeakingRing } from '../lib/SpeakingRing';
import { AvatarImage } from '../lib/AvatarImage';
import { UserVolumePopover } from '../lib/UserVolumePopover';
import { avatarColor } from '../lib/avatar';
import { ChannelMenu, type MenuItem, type MenuPlace } from './ChannelMenu';
import {
  connectToVoice,
  VoiceError,
  subscribeSpeakers,
  getCurrentSpeakers,
  prepareVoiceAudio,
  claimVoiceChannel,
  releaseVoiceChannel,
  isVoiceCancelled,
  isVoiceJoinCancelled,
} from '../lib/voice';
import { memberIsAdmin, parsePerms } from '../lib/permissions';
import { channelRights, mayCopyIds, mayManageChannels, type ChannelRights } from '../lib/channelRights';
import { copyText } from '../lib/clipboard';
import { byPlace, isWithin, sameOrder, withOrder } from '../lib/channelLists';
import { useChannelDragReorder, type DropPosition } from '../lib/useChannelDragReorder';
import { useProfileCard } from '../lib/useProfileCard';

interface Props {
  guild: Guild | undefined;
  channels: Channel[] | undefined;
  activeChannelId: string | undefined;
  /** Opens the member list. On mobile this slides in the members drawer;
      on desktop the member column is always visible so the rail's members
      button goes where the list is docked (wide:hidden). Mirrors the iOS channel-rail
      header where members sits next to the + button. */
  onOpenMembers?: () => void;
}

export function ChannelList({ guild, channels, activeChannelId, onOpenMembers }: Props) {
  const { rest, user } = useAuth();
  const serverRights = useAppStateSelector((v) => parsePerms(guild && v.state.guildPermissions[guild.id]));
  const rolesLoaded = useAppStateSelector((v) => !!guild && !!v.state.rolesByGuild[guild.id]);
  const loadRoles = useAppStateSelector((v) => v.loadRoles);
  const loadChannels = useAppStateSelector((v) => v.loadChannels);
  const applyChannelReorder = useAppStateSelector((v) => v.applyChannelReorder);
  const toasts = useToasts();
  const navigate = useNavigate();
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [showSettings, setShowSettings] = useState(false);
  const [settingsTab, setSettingsTab] = useState<
    'overview' | 'roles' | 'invites' | 'members' | 'danger'
  >('overview');
  /** The category the new channel goes into, or null for none. */
  const [creatingIn, setCreatingIn] = useState<Channel | null | undefined>(undefined);
  // Anchor point for the GuildInfoCard popover. `null` = closed.
  const [showInfo, setShowInfo] = useState<{ x: number; y: number } | null>(null);
  const [editing, setEditing] = useState<Channel | null>(null);
  const [removing, setRemoving] = useState<Removal | null>(null);
  const [menu, setMenu] = useState<{ id: string; place: MenuPlace } | null>(null);
  // Browse-roles modal toggle. Owned by ChannelList (rather than
  // GuildInfoCard) so the modal stays open after the info-card
  // popover closes — the card unmounts on close, so a modal owned
  // by the card would tear down with it.
  const [showBrowseRoles, setShowBrowseRoles] = useState(false);
  // Events modal toggle. Same parent-owned pattern as browse-roles.
  const [showEvents, setShowEvents] = useState(false);
  // Stable close callbacks so the modals' Escape-key effects (which depend on
  // onClose) don't tear down + re-add their listeners on every parent render.
  const closeBrowseRoles = useCallback(() => setShowBrowseRoles(false), []);
  const closeEvents = useCallback(() => setShowEvents(false), []);
  const closeMenu = useCallback(() => setMenu(null), []);
  const closeRemoval = useCallback(() => setRemoving(null), []);

  const guildId = guild?.id;
  useEffect(() => {
    if (guildId && !rolesLoaded) void loadRoles(guildId).catch(() => undefined);
  }, [guildId, rolesLoaded, loadRoles]);

  // They are about a channel of the server that was open.
  useEffect(() => {
    setMenu(null);
    setRemoving(null);
  }, [guildId]);

  const mayManage = mayManageChannels(serverRights);
  const mayCopyId = mayCopyIds(guild, user, serverRights);
  /** Moving it about, or if it is a category making channels in it. */
  const mayManageIn = (channel: Channel) => mayManage && channelRights(channel, serverRights).settings;
  const byId = useMemo(() => new Map((channels ?? []).map((c) => [c.id, c])), [channels]);

  const { drag, listRef } = useChannelDragReorder({
    channels: channels ?? [],
    mayDrag: mayManageIn,
    onReorder: async (changes) => {
      if (!guild) return;
      applyChannelReorder(guild.id, changes);
      const wanted = withOrder(channels ?? [], changes);
      let leftOut = false;
      try {
        const { channels: moved } = await rest.reorderChannels(guild.id, changes);
        leftOut = changes.some((c) => !moved.some((m) => m.id === c.id));
        // Only another category can mean other rights, and a lock.
        if (!leftOut && changes.every((c) => c.parentId === undefined)) return;
      } catch (e) {
        toasts.push(e instanceof ApiError ? e.message : 'Reorder failed', 'error');
      }
      const now = await loadChannels(guild.id).catch(() => wanted);
      // The server also leaves out one that they moved out of their own sight.
      if (leftOut && !sameOrder(wanted, now)) toasts.push("Some channels stay where they were: you can't manage them", 'error');
    },
    onMenu: (id, place) => {
      const channel = byId.get(id);
      if (!channel) return false;
      // A category's menu would be empty for everybody else.
      if (channel.type === 'guild_category' && !channelRights(channel, serverRights).edit && !mayCopyId) return false;
      setMenu({ id, place });
      return true;
    },
    onDrag: closeMenu,
  });

  // MUST be computed BEFORE the `if (!guild)` early return below so the hook
  // count is identical whether or not a guild is active. ChannelList stays
  // mounted (just hidden) in content modes (Discover/Mentions), where
  // `guild` is undefined; toggling between a server and one of those on the
  // server rail would otherwise flip this hook in/out of the render and
  // throw React #310 / #300 ("rendered more/fewer hooks than last render").
  const grouped = useMemo(() => groupByCategory(channels ?? []), [channels]);

  if (!guild) {
    return (
      <div className="flex items-center justify-center h-full text-ink-3 px-4 text-center text-sm">
        Pick a server from the rail
      </div>
    );
  }

  function toggle(catId: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(catId)) next.delete(catId);
      else next.add(catId);
      return next;
    });
  }

  const mark = (id: string): Mark | undefined =>
    drag?.source.id === id ? 'dragged' : drag?.target?.id === id ? drag.target.position : undefined;
  const movingCategory = drag?.source.type === 'guild_category';

  const row = (ch: Channel) => (
    <ChannelRow
      key={ch.id}
      channel={ch}
      active={ch.id === activeChannelId}
      held={menu?.id === ch.id}
      mark={mark(ch.id)}
      onEdit={channelRights(ch, serverRights).edit ? setEditing : undefined}
    />
  );

  /** The end of a group, for a channel that is let go below all others. */
  const end = (id: string) => (
    <li data-zk-drop-tail={id} aria-hidden className="relative h-2">
      {!movingCategory && mark(id) === 'after' && <span className="absolute inset-x-2 top-0.5 h-1 rounded-full bg-accent" />}
    </li>
  );

  const open = menu && byId.get(menu.id);

  return (
    <>
      {/* Optional banner. Sits above the header text strip; the header
          itself stays a fixed-height row so the channel list scroll-region
          position doesn't depend on whether a banner is set. */}
      {guild.bannerUrl && (
        <div className="border-b border-line shrink-0">
          {/* The key: or the last server's would stay until this one is loaded. */}
          <Banner key={guild.id} src={guild.bannerUrl} />
        </div>
      )}
      {/* Header. Single button — clicking the name OR the chevron
          opens the GuildInfoCard menu (which carries Invite, Mark
          all read, Mute, Create channel, Settings, Leave). The
          chevron flips 180° when the menu is open so it doubles as
          a state indicator. The name stays on ONE line (truncated with
          an ellipsis if it's very long) so the header reads as a tidy
          single row alongside the action buttons. */}
      <div
        className="px-3 py-1.5 border-b shadow-sm shrink-0 flex items-center gap-1"
        style={{ borderBottomColor: 'var(--zk-line-soft)' }}
      >
        <button
          type="button"
          onClick={(e) => {
            const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
            // Anchor the popover under the header rather than at the
            // exact click point — keeps the dropdown predictable
            // regardless of where in the header the user clicked.
            setShowInfo({ x: rect.left + 8, y: rect.bottom });
          }}
          className="flex-1 min-w-0 flex items-center gap-1 px-1 -mx-1 py-1 rounded hover:bg-bg-3/40 transition-colors text-left"
          title="Server menu"
          aria-expanded={!!showInfo}
        >
          <span className="font-semibold text-sm text-ink-1 leading-tight flex-1 min-w-0 flex items-center gap-1.5">
            {/* Wrap to up to 2 lines so longer server names show in full
                (a hard single-line truncate cut them off); the wider rail
                gives most names one line. */}
            <span className="line-clamp-2 break-words">{guild.name}</span>
            {/* No guild-muted glyph here — iOS parity. iOS surfaces a
                server mute only inside the rail context menu / info
                sheet (MainView.swift guildButton + guild info), never
                as a passive indicator next to the guild name. */}
          </span>
          <ChevronDown
            size={16}
            className={`shrink-0 mt-0.5 text-ink-2 transition-transform duration-150 ${
              showInfo ? 'rotate-180' : ''
            }`}
            aria-hidden
          />
        </button>
        {/* As in the iPhone app: a "+" for those who may make channels, then
            the members. */}
        {mayManage && (
          <button
            type="button"
            onClick={() => setCreatingIn(null)}
            className="shrink-0 w-8 h-8 flex items-center justify-center rounded text-ink-2 hover:text-ink-1 hover:bg-bg-3 transition-colors"
            title="Create channel"
            aria-label="Create channel"
          >
            <Plus size={18} />
          </button>
        )}
        {/* Members. Mobile-only: on desktop (xl+) the member list is an
            always-visible right column, so a button there would be a
            no-op. On mobile it opens the members drawer. */}
        <button
          type="button"
          onClick={() => onOpenMembers?.()}
          className="wide:hidden shrink-0 w-8 h-8 flex items-center justify-center rounded text-ink-2 hover:text-ink-1 hover:bg-bg-3 transition-colors"
          title="Members"
          aria-label="Members"
        >
          <UsersIcon size={18} />
        </button>
      </div>

      <nav ref={listRef} className="flex-1 min-h-0 overflow-y-auto scrollbar-thin py-1">
        <ul className="px-2 mb-2">
          {grouped.uncategorized.map(row)}
          {end('root')}
        </ul>
        {grouped.categories.map(({ category, items }) => {
          const name = category.name ?? '(unnamed)';
          return (
            <div
              key={category.id}
              className={`relative mt-3 ${movingCategory ? markClass(mark(category.id)) : ''}`}
            >
              <div
                data-zk-drag-id={category.id}
                className={`relative group/cat flex items-center pr-1 rounded ${menu?.id === category.id ? 'bg-bg-3' : ''} ${
                  mark(category.id) === 'into' ? MARKS.into : ''
                }`}
              >
                <button
                  type="button"
                  data-zk-press={category.id}
                  aria-expanded={!collapsed.has(category.id)}
                  onClick={() => toggle(category.id)}
                  className="touch-pan-y flex-1 min-w-0 px-3 py-1 flex items-center gap-1 zk-cap mouse:hover:text-ink-2 select-none"
                >
                  {collapsed.has(category.id) ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                  <span className="truncate">{name}</span>
                </button>
                {channelRights(category, serverRights).edit && (
                  <HeadingButton label={`Edit ${name}`} onClick={() => setEditing(category)}>
                    <Settings size={13} />
                  </HeadingButton>
                )}
                {mayManageIn(category) && (
                  <HeadingButton label={`Add a channel to ${name}`} onClick={() => setCreatingIn(category)}>
                    <Plus size={14} />
                  </HeadingButton>
                )}
              </div>
              {!collapsed.has(category.id) && (
                <ul className="px-2">
                  {items.map(row)}
                  {end(category.id)}
                </ul>
              )}
            </div>
          );
        })}
      </nav>

      {/* What is being dragged, next to the pointer or above the finger. */}
      {drag && (
        <Portal>
          <div
            className="fixed z-50 pointer-events-none flex items-center gap-1.5 max-w-[200px] px-2 py-1 rounded bg-bg-2 border border-accent/60 text-xs text-ink-1 shadow-lg"
            style={{ left: drag.pointer.x + (drag.finger ? -24 : 12), top: drag.pointer.y - (drag.finger ? 56 : 8) }}
          >
            {!movingCategory && <ChannelIcon channel={drag.source} size={12} />}
            <span className="truncate">{drag.source.name ?? '(unnamed)'}</span>
          </div>
        </Portal>
      )}

      {open && (
        <RowMenu
          channel={open}
          place={menu.place}
          rights={channelRights(open, serverRights)}
          mayCreate={mayManageIn(open)}
          mayCopyId={mayCopyId}
          onEdit={setEditing}
          onCreate={setCreatingIn}
          onRemove={setRemoving}
          onClose={closeMenu}
        />
      )}
      {showSettings && (
        <Suspense fallback={null}>
          <GuildSettingsModal
            guild={guild}
            onClose={() => setShowSettings(false)}
            initialTab={settingsTab}
          />
        </Suspense>
      )}
      {creatingIn !== undefined && (
        <ChannelCreateModal
          guild={guild}
          parentCategoryId={creatingIn?.id}
          parentCategoryName={creatingIn ? (creatingIn.name ?? '(unnamed)') : undefined}
          onClose={() => setCreatingIn(undefined)}
        />
      )}
      {editing && (
        <ChannelEditModal
          channel={editing}
          rights={channelRights(byId.get(editing.id) ?? editing, serverRights)}
          onRemove={(what) => setRemoving({ what, channel: editing })}
          onClose={() => setEditing(null)}
        />
      )}
      {removing && (
        <ChannelRemoval
          {...removing}
          inside={grouped.categories.find((c) => c.category.id === removing.channel.id)?.items.length ?? 0}
          onDeleted={() => {
            setEditing(null);
            if (isWithin(channels ?? [], activeChannelId, removing.channel.id)) navigate(`/channels/${guild.id}`);
          }}
          onClose={closeRemoval}
        />
      )}
      {showInfo && (
        <GuildInfoCard
          guild={guild}
          anchor={showInfo}
          onClose={() => setShowInfo(null)}
          onOpenSettings={() => {
            setSettingsTab('overview');
            setShowSettings(true);
          }}
          onOpenSettingsTab={(t) => {
            setSettingsTab(t);
            setShowSettings(true);
          }}
          onCreateChannel={() => {
            setCreatingIn(null);
            setShowInfo(null);
          }}
          canCreateChannel={mayManage}
          onBrowseRoles={() => setShowBrowseRoles(true)}
          onOpenEvents={() => setShowEvents(true)}
        />
      )}
      {showBrowseRoles && (
        <BrowseRolesModal guild={guild} onClose={closeBrowseRoles} />
      )}
      {showEvents && (
        <EventsModal guild={guild} onClose={closeEvents} />
      )}
    </>
  );
}

/** How a row, a heading or a whole category takes part in a drag. */
type Mark = DropPosition | 'dragged';

const MARKS: Record<Mark, string> = {
  dragged: 'opacity-40',
  before:
    'before:absolute before:-top-0.5 before:inset-x-2 before:h-1 before:bg-accent before:rounded-full before:shadow-[0_0_0_2px_rgba(88,101,242,0.35)] before:z-10',
  after:
    'after:absolute after:-bottom-0.5 after:inset-x-2 after:h-1 after:bg-accent after:rounded-full after:shadow-[0_0_0_2px_rgba(88,101,242,0.35)] after:z-10',
  into: 'bg-accent/30 shadow-[inset_0_0_0_1px_rgba(88,101,242,0.6)]',
};

const markClass = (mark: Mark | undefined): string => (mark ? MARKS[mark] : '');

/**
 * To be seen, and hit, only on hover: a finger holds the row instead. The
 * keyboard and screen readers find it all the same.
 */
const ON_HOVER = 'flex [clip-path:inset(50%)] focus-visible:[clip-path:none] focus-visible:bg-bg-3';

/** Next to a category's name. */
function HeadingButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      className={`${ON_HOVER} mouse:group-hover/cat:[clip-path:none] absolute right-1 mouse:static w-5 h-5 items-center justify-center rounded text-ink-3 hover:text-ink-1 hover:bg-bg-3`}
    >
      {children}
    </button>
  );
}

/** The menu of a channel or a category. */
function RowMenu({
  channel,
  place,
  rights,
  mayCreate,
  mayCopyId,
  onEdit,
  onCreate,
  onRemove,
  onClose,
}: {
  channel: Channel;
  place: MenuPlace;
  rights: ChannelRights;
  /** Channels, in a category. */
  mayCreate: boolean;
  mayCopyId: boolean;
  onEdit: (channel: Channel) => void;
  onCreate: (category: Channel) => void;
  onRemove: (removal: Removal) => void;
  onClose: () => void;
}) {
  const level = useAppStateSelector((v) =>
    effectiveNotificationLevel(v.state.notificationOverrides, channel.id, channel.guildId),
  );
  const unread = useAppStateSelector((v) => isChannelUnread(channel, v.state.readStateByChannel));
  const ackChannel = useAppStateSelector((v) => v.ackChannel);
  const setNotificationOverride = useAppStateSelector((v) => v.setNotificationOverride);
  const toasts = useToasts();
  const category = channel.type === 'guild_category';
  const kind = category ? 'Category' : 'Channel';

  const notify = (label: string, icon: ReactNode, choice: NotificationLevel): MenuItem => ({
    label,
    icon,
    checked: level === choice,
    onClick: () =>
      void setNotificationOverride('channel', channel.id, choice).catch(() =>
        toasts.push('Could not update notifications', 'error'),
      ),
  });

  const reading: MenuItem[] = [];
  const { lastMessageId } = channel;
  if (channel.type === 'guild_text') {
    reading.push({
      label: 'Mark as read',
      icon: <Check size={14} />,
      disabled: !lastMessageId || !unread,
      onClick: () =>
        void ackChannel(channel.id, lastMessageId!).catch(() => toasts.push('Could not mark as read', 'error')),
    });
  }
  const notifications = category
    ? []
    : [
        notify('All messages', <Bell size={14} />, 'all'),
        notify('Only @mentions', <AtSign size={14} />, 'mentions'),
        notify('Nothing (mute)', <BellOff size={14} />, 'nothing'),
      ];
  const managing: MenuItem[] = [];
  if (rights.edit) managing.push({ label: `Edit ${kind}`, icon: <Edit size={14} />, onClick: () => onEdit(channel) });
  if (category && mayCreate) {
    managing.push({ label: 'Create Channel', icon: <Plus size={14} />, onClick: () => onCreate(channel) });
  }
  // Those who may change its settings find this there.
  if (rights.purge && !rights.settings) {
    managing.push({
      label: 'Purge all messages',
      icon: <Trash size={14} />,
      destructive: true,
      onClick: () => onRemove({ what: 'messages', channel }),
    });
  }
  if (rights.settings) {
    managing.push({
      label: `Delete ${kind}`,
      icon: <Trash size={14} />,
      destructive: true,
      onClick: () => onRemove({ what: 'channel', channel }),
    });
  }
  // For bots and other programs.
  const copying: MenuItem[] = mayCopyId
    ? [
        {
          label: `Copy ${kind} ID`,
          icon: <Copy size={14} />,
          onClick: () =>
            void copyText(channel.id).then(
              () => toasts.push(`${kind} ID copied`, 'success'),
              () => toasts.push('Could not copy the ID', 'error'),
            ),
        },
      ]
    : [];

  return (
    <ChannelMenu
      anchor={place}
      onClose={onClose}
      items={[reading, notifications, managing, copying]
        .filter((group) => group.length > 0)
        .flatMap((group, i) => group.map((item, j) => ({ ...item, apart: i > 0 && j === 0 })))}
    />
  );
}

// ── Rows ──────────────────────────────────────────────────────────────────

interface RowProps {
  channel: Channel;
  active: boolean;
  /** Its menu is open. */
  held: boolean;
  mark: Mark | undefined;
  /** Only for those who may edit it. */
  onEdit: ((channel: Channel) => void) | undefined;
}

// Memoized: while something is dragged the list renders with every move.
const ChannelRow = memo(function ChannelRow(props: RowProps) {
  switch (props.channel.type) {
    case 'guild_voice':
      return <VoiceChannelRow {...props} />;
    case 'guild_stage':
      return <StageChannelRow {...props} />;
    case 'guild_forum':
      return <ForumChannelRow {...props} />;
    case 'guild_link':
      return <LinkChannelRow {...props} />;
    default:
      return <TextChannelRow {...props} />;
  }
});

function ChannelIcon({ channel, size = 14 }: { channel: Channel; size?: number }) {
  const Icon =
    { guild_voice: Volume2, guild_stage: Radio, guild_forum: Forum, guild_link: ExternalLink }[channel.type as string] ??
    Hash;
  return <Icon size={size} className="text-accent shrink-0" />;
}

/** What the rows of all kinds of channels share. */
function Row({
  channel,
  active,
  held,
  mark,
  onEdit,
  look = 'text-ink-2 mouse:hover:text-ink-1 mouse:hover:bg-bg-3/50',
  aside,
  onClick,
  children,
  ...area
}: RowProps & {
  look?: string;
  /** At its end, where the pencil comes on hover. */
  aside?: ReactNode;
  onClick: () => void;
  children?: ReactNode;
} & Pick<ComponentProps<'div'>, 'onDragOver' | 'onDragLeave' | 'onDrop'>) {
  return (
    <li data-zk-drag-id={channel.id} className={`relative ${markClass(mark)}`}>
      <div className="relative group/row" {...area}>
        {/* Not a link: browsers have their own ideas about pressing and dragging those. */}
        <button
          type="button"
          data-zk-press={channel.id}
          aria-haspopup="menu"
          onClick={onClick}
          className={`touch-pan-y w-full flex items-center gap-2 px-2 py-1 rounded text-sm text-left transition-colors ${
            active ? 'row-active' : look
          } ${held ? 'bg-bg-3' : ''}`}
        >
          <span className="relative shrink-0">
            <ChannelIcon channel={channel} />
            {channel.restricted && (
              <Lock size={8} strokeWidth={3} className="absolute -top-1 -right-1.5 text-ink-3" aria-label="Restricted" />
            )}
          </span>
          <span className="truncate flex-1">{channel.name ?? '(unnamed)'}</span>
          {aside && <span className={`shrink-0 ${onEdit ? 'mouse:group-hover/row:hidden' : ''}`}>{aside}</span>}
        </button>
        {onEdit && (
          <button
            type="button"
            onClick={() => onEdit(channel)}
            className={`${ON_HOVER} mouse:group-hover/row:[clip-path:none] absolute right-1 top-1/2 -translate-y-1/2 w-6 h-6 items-center justify-center rounded text-ink-3 hover:text-ink-1 hover:bg-bg-3`}
            aria-label={`Edit ${channel.name ?? 'this channel'}`}
            title="Edit channel"
          >
            <Edit size={12} />
          </button>
        )}
      </div>
      {children}
    </li>
  );
}

function TextChannelRow(props: RowProps) {
  const { channel, active } = props;
  const navigate = useNavigate();
  // Per-channel primitives — this row re-renders only when ITS unread flag or
  // mention count changes (the selected boolean/number is reference-stable),
  // not on every message in any channel.
  //
  // iOS parity: mute is a NOTIFICATION setting only, with no row
  // presentation — iOS ChannelRowLabel takes no muted flag and
  // channelRow passes `unread: store.isChannelUnread(channel)`
  // unconditionally (MainView.swift channelRow/ChannelRowLabel), so
  // muted channels keep their unread dot / bold treatment and show no
  // bell-slash glyph. Mute state surfaces only in the context menu.
  const unread = useAppStateSelector(
    (v) => !active && isChannelUnread(channel, v.state.readStateByChannel),
  );
  const mentions = useAppStateSelector((v) => channelMentionCount(channel.id, v.state.readStateByChannel));

  return (
    <Row
      {...props}
      onClick={() => navigate(`/channels/${channel.guildId}/${channel.id}`)}
      look={unread ? 'text-ink-1 font-medium mouse:hover:bg-bg-3/50' : undefined}
      aside={
        // Themed like iOS ChannelRowLabel: the mention pill is the
        // accent→accent-2 gradient with its count in bg-0 (white fails
        // contrast on the light accents), the unread dot solid accent.
        mentions > 0 ? (
          <span className="text-[0.65rem] font-bold bg-gradient-to-br from-accent to-accent-2 text-bg-0 rounded-full min-w-[1.1rem] h-[1.1rem] px-1 flex items-center justify-center">
            {mentions > 99 ? '99+' : mentions}
          </span>
        ) : unread ? (
          <span aria-label="unread" className="block w-1.5 h-1.5 rounded-full bg-accent" />
        ) : null
      }
    />
  );
}

// ── Grouping ──────────────────────────────────────────────────────────────

interface Grouped {
  uncategorized: Channel[];
  categories: Array<{ category: Channel; items: Channel[] }>;
}

function groupByCategory(channels: Channel[]): Grouped {
  const uncategorized: Channel[] = [];
  const inside = new Map<string, Channel[]>();
  const categories: Channel[] = [];
  for (const ch of [...channels].sort(byPlace)) {
    if (ch.type === 'guild_category') categories.push(ch);
    // Threads belong to their channel or forum, which shows them itself.
    else if (ch.type === 'public_thread') continue;
    else if (!ch.parentId) uncategorized.push(ch);
    else inside.set(ch.parentId, [...(inside.get(ch.parentId) ?? []), ch]);
  }
  return {
    uncategorized,
    categories: categories.map((category) => ({ category, items: inside.get(category.id) ?? [] })),
  };
}

function StageChannelRow(props: RowProps) {
  const { channel } = props;
  // Absence = "not loaded yet": no count rather than a 0, or the stage would
  // seem empty when it isn't.
  const participants = useAppStateSelector((v) => v.state.stageParticipantsByChannel[channel.id]) ?? [];
  const speakerCount = participants.filter((p) => p.isSpeaker).length;
  const navigate = useNavigate();
  return (
    <Row
      {...props}
      // Joining happens in there (StageChannelView): one wants to see the topic
      // and the speakers first.
      onClick={() => navigate(`/channels/${channel.guildId}/${channel.id}`)}
      aside={
        participants.length > 0 && (
          <span className="text-[0.65rem] text-ink-3 tabular-nums">
            {speakerCount > 0 ? `${speakerCount}/${participants.length}` : participants.length}
          </span>
        )
      }
    />
  );
}

/** No unread mark: a forum has no messages of its own, its posts have. */
function ForumChannelRow(props: RowProps) {
  const { channel } = props;
  const navigate = useNavigate();
  return <Row {...props} onClick={() => navigate(`/channels/${channel.guildId}/${channel.id}`)} />;
}

/** A bookmark that leads out of the app, so it asks first. */
function LinkChannelRow(props: RowProps) {
  const [leaving, setLeaving] = useState(false);
  const close = useCallback(() => setLeaving(false), []);
  const url = props.channel.linkUrl ?? '';
  return (
    <Row {...props} active={false} onClick={() => url && setLeaving(true)}>
      {leaving && (
        <ConfirmDialog
          title="Leave Zekktris?"
          action="Open in new tab"
          // Without the opener or a referrer the site can neither reach back
          // here nor learn where the click came from.
          onConfirm={() => void window.open(url, '_blank', 'noopener,noreferrer')}
          onClose={close}
        >
          <p className="mb-1">You're about to visit an external site:</p>
          <p className="text-xs text-ink-3 font-mono break-all bg-bg-3 px-2 py-1 rounded">{siteAndPath(url)}</p>
        </ConfirmDialog>
      )}
    </Row>
  );
}

function siteAndPath(url: string): string {
  try {
    const { host, pathname } = new URL(url);
    return host + (pathname === '/' ? '' : pathname);
  } catch {
    return url.slice(0, 60);
  }
}

function VoiceChannelRow(props: RowProps) {
  const { channel, active } = props;
  // Granular subscriptions (was `useAppState()`).
  const voiceStatesByUser = useAppStateSelector((v) => v.state.voiceStatesByUser);
  const supervision = useAppStateSelector((v) => v.state.supervision);
  const mergeChannelVoiceStates = useAppStateSelector((v) => v.mergeChannelVoiceStates);
  const rest = useAppStateSelector((v) => v.rest);
  const state = { voiceStatesByUser, supervision };
  const { user } = useAuth();
  const toasts = useToasts();
  const navigate = useNavigate();
  // Memoized participant list. This walks the entire voiceStatesByUser map
  // and allocates a fresh array; without memo every channel's row repeats
  // that walk on every render of the sidebar (e.g. when the user types in a
  // different channel). Gating on the underlying map ref means we recompute
  // only when a voice state actually changes. (Inlined the former
  // voiceStatesForChannel helper, which required the full State object.)
  const participants = useMemo(
    () => Object.values(state.voiceStatesByUser).filter((v) => v.channelId === channel.id),
    [state.voiceStatesByUser, channel.id],
  );
  const selfInThis = !!user && participants.some((v) => v.userId === user.id);

  // Click behavior: always navigate to the channel page (so the main
  // panel switches to VoiceView). If we're not already in voice on
  // this channel, ALSO join — Discord's pattern, less clicky than a
  // separate Join button. Re-clicking the channel you're already in
  // is a pure navigation.
  async function click() {
    navigate(`/channels/${channel.guildId}/${channel.id}`);
    if (selfInThis) return;
    // Parental controls: a supervised child barred from voice can't join.
    if (state.supervision?.restrictions && !state.supervision.restrictions.allowVoice) {
      toasts.push('Voice calls are restricted by your parent', 'error');
      return;
    }
    // Prime shared audio context inside the click event — see
    // lib/voice.prepareVoiceAudio for why.
    prepareVoiceAudio();
    // Stake the claim BEFORE the REST call: the server fans out our
    // VOICE_STATE_UPDATE over the gateway before it writes the join
    // response, so the echo can reach the self-move detector while
    // connectToVoice hasn't even been called yet. Without the claim the
    // detector reads "connected to nothing / the old room", concludes a
    // moderator dragged us, and races a second join against this one.
    claimVoiceChannel(channel.id);
    try {
      const r = await rest.joinVoice(channel.id);
      // Hung up while this join was still out (our echo can show Leave
      // first). Its snapshot would undo that hang-up's optimistic leave, and
      // the join may have reached the server after the hang-up's leave:
      // take it back instead.
      if (isVoiceJoinCancelled(channel.id)) {
        void rest.leaveVoice(channel.id).catch(() => {});
        return;
      }
      // Merge the channel's authoritative voice state snapshot into
      // our local view before connecting — defends against any
      // earlier missed VOICE_STATE_UPDATE events so the joining
      // user sees everyone already in the room.
      mergeChannelVoiceStates(channel.id, r.channelVoiceStates);
      if (r.token && r.wsUrl) {
        try {
          await connectToVoice({
            token: r.token,
            wsUrl: r.wsUrl,
            sessionId: r.voiceState.sessionId,
            // Thread the channel through so the self-move detector can
            // reconnect this device if a moderator drags us elsewhere.
            channelId: channel.id,
          });
        } catch (e) {
          // Roll back the server-side join: REST joinVoice already created a
          // voice_state everyone can see, so a failed media connect (mic
          // denied, no UDP, SFU down) would otherwise leave us as a silent
          // ghost in the channel forever (our gateway is healthy, so the 45s
          // grace never fires). Best-effort — the gateway echoes the leave.
          void rest.leaveVoice(channel.id).catch(() => {});
          if (isVoiceCancelled(e)) {
            // Cancelled by the user's own hang-up: nothing went wrong.
          } else if (e instanceof VoiceError) {
            toasts.push(e.message, 'error');
          } else {
            toasts.push(
              e instanceof Error ? `Voice connect failed: ${e.message}` : 'Voice connect failed',
              'error',
            );
          }
        }
      } else {
        toasts.push('Voice isn’t set up on this server yet — you’ve joined the channel, but no audio will connect. Ask the server admin to enable voice.', 'info');
      }
    } catch (e) {
      toasts.push(e instanceof ApiError ? e.message : 'Failed to join voice', 'error');
    } finally {
      // The claim must never outlive the attempt. connectToVoice clears it
      // itself, but the REST-failed / no-token paths never reach it, and a
      // stranded claim would make getConnectedChannelId() lie forever.
      releaseVoiceChannel(channel.id);
    }
  }

  // Drag-over state for the move-user drop zone. true while a
  // VoiceParticipant drag is hovering over this channel's button.
  // Adds an accent ring + bg highlight so the user sees a clear
  // drop affordance. Reset on dragleave/drop/dragend.
  const [userDropHover, setUserDropHover] = useState(false);

  async function handleUserDrop(droppedUserId: string) {
    setUserDropHover(false);
    // Defensive: ignore drops back onto the same channel the user
    // is already in. The server is idempotent but we'd rather skip
    // the round-trip entirely.
    const targetState = state.voiceStatesByUser[droppedUserId];
    if (targetState && targetState.channelId === channel.id) return;
    // Dragging yourself is just switching channels — use the normal
    // join flow (which also connects to the SFU). No MOVE_MEMBERS
    // permission required for moving your own session.
    if (droppedUserId === user?.id) {
      await click();
      return;
    }
    try {
      await rest.moveVoiceMember({
        userId: droppedUserId,
        channelId: channel.id,
      });
      // Don't merge locally — the gateway VOICE_STATE_UPDATE
      // dispatch handles the state propagation including the
      // moved user's own session.
    } catch (e) {
      toasts.push(
        e instanceof ApiError ? e.message : 'Could not move user',
        'error',
      );
    }
  }

  return (
    <Row
      {...props}
      active={(active || selfInThis) && !userDropHover}
      look={userDropHover ? 'bg-accent/15 ring-1 ring-accent/60 text-ink-1' : undefined}
      onClick={() => void click()}
      aside={
        participants.length > 0 && <span className="text-[0.65rem] text-ink-3">{participants.length}</span>
      }
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('application/x-zk-voice-user')) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          if (!userDropHover) setUserDropHover(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.relatedTarget || !e.currentTarget.contains(e.relatedTarget as Node)) setUserDropHover(false);
      }}
      onDrop={(e) => {
        const droppedUserId = e.dataTransfer.getData('application/x-zk-voice-user');
        if (droppedUserId) {
          e.preventDefault();
          void handleUserDrop(droppedUserId);
        }
      }}
    >
      {participants.length > 0 && (
        <ul className="ml-6 mt-0.5 mb-1 space-y-0.5">
          {participants.map((v) => (
            <VoiceParticipant key={v.userId} userId={v.userId} muted={v.selfMute} deaf={v.selfDeaf} />
          ))}
        </ul>
      )}
    </Row>
  );
}

function VoiceParticipant({ userId, muted, deaf }: { userId: string; muted: boolean; deaf: boolean }) {
  // Granular subscriptions (was `useAppState()`).
  const usersById = useAppStateSelector((v) => v.state.usersById);
  const voiceStatesByUser = useAppStateSelector((v) => v.state.voiceStatesByUser);
  const guildsById = useAppStateSelector((v) => v.state.guildsById);
  const membersByGuild = useAppStateSelector((v) => v.state.membersByGuild);
  const rolesByGuild = useAppStateSelector((v) => v.state.rolesByGuild);
  const channelsByGuild = useAppStateSelector((v) => v.state.channelsByGuild);
  const rest = useAppStateSelector((v) => v.rest);
  const state = { usersById, voiceStatesByUser, guildsById, membersByGuild, rolesByGuild, channelsByGuild };
  const { user } = useAuth();
  const toasts = useToasts();
  const u = state.usersById[userId];
  const label = u?.displayName ?? u?.username ?? userId.slice(-5);
  const speaking = useIsSpeaking(userId);
  const tone = avatarColor(userId);
  const initials = label.slice(0, 1).toUpperCase();
  const isSelf = user?.id === userId;
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);

  // ── Move-to-channel targets ──────────────────────────────────────────
  // The participant's current voice state tells us which guild + channel
  // they're in; move targets are the OTHER voice channels in that guild.
  // Admin/owner status is used as a client-side gate (a proxy for
  // MOVE_MEMBERS — the server enforces the exact permission, so a
  // non-admin mod with explicit MOVE_MEMBERS still works via drag on
  // desktop; this just decides whether to surface the touch menu).
  const vState = state.voiceStatesByUser[userId];
  const moveGuildId = vState?.guildId ?? null;
  const moveCurrentChannelId = vState?.channelId ?? null;
  const guild = moveGuildId ? state.guildsById[moveGuildId] : undefined;
  const isOwner = !!user && !!guild && guild.ownerId === user.id;
  const myMember =
    moveGuildId && user
      ? state.membersByGuild[moveGuildId]?.find((m) => m.userId === user.id)
      : undefined;
  const guildRoles = moveGuildId ? (state.rolesByGuild[moveGuildId] ?? null) : null;
  const canMove =
    !isSelf &&
    !!moveGuildId &&
    memberIsAdmin(guildRoles, moveGuildId, myMember?.roleIds ?? null, isOwner);
  const moveTargets = canMove
    ? (state.channelsByGuild[moveGuildId!] ?? [])
        .filter(
          (c) => c.type === 'guild_voice' && c.id !== moveCurrentChannelId,
        )
        .map((c) => ({ id: c.id, name: c.name ?? '(unnamed)' }))
    : [];

  async function moveTo(channelId: string) {
    try {
      await rest.moveVoiceMember({ userId, channelId });
    } catch (e) {
      toasts.push(
        e instanceof ApiError ? e.message : 'Could not move user',
        'error',
      );
    }
  }

  const { onAvatarClick, cardElement } = useProfileCard({
    guildId: moveGuildId ?? undefined,
  });

  function openPopover(e: React.MouseEvent<HTMLElement> | React.KeyboardEvent<HTMLElement>) {
    if (isSelf) return;
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    // Anchor at the row's right edge so the popover hangs cleanly
    // off the sidebar instead of overlapping the row label.
    setAnchor({ x: rect.right, y: rect.top });
  }

  return (
    <>
      <li
        className="flex items-center gap-2 px-2 py-1 text-sm text-ink-2 rounded cursor-pointer hover:bg-bg-3/50 active:cursor-grabbing"
        // Left-click opens the user's profile (unless this was the end
        // of a drag — native DnD suppresses the click in that case).
        onClick={(e) => {
          if (u) onAvatarClick(u, e);
        }}
        // Right-click (or long-press → contextmenu) opens the volume /
        // move-to-channel popover for other users.
        onContextMenu={openPopover}
        onKeyDown={(e) => {
          if ((e.key === 'Enter' || e.key === ' ') && u) {
            e.preventDefault();
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
            onAvatarClick(u, {
              preventDefault() {},
              stopPropagation() {},
              clientX: r.right,
              clientY: r.top,
            } as unknown as React.MouseEvent);
          }
        }}
        role="button"
        tabIndex={0}
        aria-label={`${label} — click for profile${isSelf ? '' : ', right-click for options'}, drag to move channels`}
        title={isSelf ? 'You — click for profile, drag to switch channels' : 'Click for profile · right-click for volume · drag to move channels'}
        // HTML5 drag-and-drop. Everyone (including yourself) is
        // draggable: dragging yourself switches your channel, dragging
        // others moves them (needs MOVE_MEMBERS, enforced server-side).
        draggable
        onDragStart={(e) => {
          e.dataTransfer.setData('application/x-zk-voice-user', userId);
          e.dataTransfer.effectAllowed = 'move';
        }}
      >
        {/* Avatar wrapper. When speaking, a conic-gradient ring in
            the Zekktris brand colors rotates slowly behind the avatar,
            peeking out from each edge. Wrapper is a fixed 24px so the
            row layout doesn't shift when speaking flips on. */}
        {/* Fixed 24px square (w-6): the SAME circle for every participant —
            the initial is absolutely-overlaid at a smaller size so text can
            never influence the box (a wider glyph must not make a pill). */}
        <div className="relative w-6 h-6 shrink-0">
          {speaking && <SpeakingRing inset={2} />}
          <div
            className={`relative w-6 h-6 rounded-full text-[0.6rem] flex items-center justify-center font-medium overflow-hidden ${tone}`}
          >
            <span className="absolute inset-0 flex items-center justify-center leading-none pointer-events-none">
              <span className="zk-avatar-initials">{initials}</span>
            </span>
            <AvatarImage src={u?.avatarUrl} />
          </div>
        </div>
        <span className="flex-1 min-w-0 truncate leading-6">{label}</span>
        {(muted || deaf) &&
          (deaf ? (
            <HeadphonesOff size={13} className="text-ink-3 shrink-0" />
          ) : (
            <MicOff size={13} className="text-ink-3 shrink-0" />
          ))}
      </li>
      {cardElement}
      {anchor && (
        <UserVolumePopover
          userId={userId}
          label={label}
          anchor={anchor}
          onClose={() => setAnchor(null)}
          moveTargets={moveTargets}
          onMove={(channelId) => void moveTo(channelId)}
        />
      )}
    </>
  );
}

/**
 * Subscribe to the voice manager's "who's currently speaking" stream
 * and return a boolean for the given user. Used by VoiceParticipant
 * to drive the green ring. Re-renders only when membership flips for
 * THIS user (not on every speaker-set change) thanks to
 * useSyncExternalStore's snapshot semantics.
 */
function useIsSpeaking(userId: string): boolean {
  return useSyncExternalStore(
    subscribeSpeakers,
    () => getCurrentSpeakers().has(userId),
    () => false, // SSR / pre-mount fallback
  );
}
