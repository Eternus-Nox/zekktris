/**
 * GuildList
 * ---------
 * The leftmost rail. One circular tile per guild the user is in, plus a +
 * tile at the bottom for creating a new server, and the settings avatar.
 * Signing out lives in Settings → Profile (bottom of the page), not here —
 * a logout tile directly under the settings avatar was too easy to hit by
 * mistake.
 *
 * Visual state: the active guild gets a tall accent bar at its left edge.
 * Hover state pops the tile slightly via background color change.
 */

import { Link, useLocation } from '../lib/router';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import { useSelfStatus } from '../lib/selfStatus';
import { isChannelMuted, useAppStateSelector } from '../state/AppState';
import { useToasts } from '../state/Toasts';
import { unseenPokeEmoji } from '../lib/pendingPokes';
import { ApiError, type Guild, type GuildFolder } from '@zekktris/client';
import { Plus, MessagesSquare, Compass, Folder, Trash, AtSign, Shield, Users } from '../lib/icons';
import { useParentalControlsEnabled } from '../lib/familyPrefs';
import { avatarColor, avatarInitials } from '../lib/avatar';
import { AvatarImage } from '../lib/AvatarImage';
import { AvatarDecoration } from '../lib/avatarDecorations';
import { Portal } from '../lib/Portal';
import { GuildInfoCard } from './GuildInfoCard';
// Lazy-loaded — see ChannelList; same on-demand server-settings modal.
const GuildSettingsModal = lazy(() =>
  import('./GuildSettingsModal').then((m) => ({ default: m.GuildSettingsModal })),
);
import { applyGuildOrder } from '../lib/guildOrder';
import {
  buildRailEntries,
  addGuildToFolder,
  removeGuildFromAllFolders,
  createFolder,
  editFolder,
  deleteFolder,
  isFolderCollapsed,
  setFolderCollapsed,
} from '../lib/guildFolders';
import { useLatestSave } from '../lib/latestSave';
import { nearestRow, usePresses } from '../lib/presses';
import { RAIL_END, landing, landingFolder, moveInRail, railFolders, railOrder, type Landing } from '../lib/railMoves';
import { MenuFrame, type MenuPlace } from './ChannelMenu';

/** Of an account that has never changed them. */
const NO_ORDER: string[] = [];
const NO_FOLDERS: GuildFolder[] = [];

export function GuildList({ activeGuildId }: { activeGuildId: string | undefined }) {
  // Granular subscriptions (was `useAppState()`): the guild rail re-renders
  // only when the guild set or guild metadata changes, not on every dispatch.
  const guildIds = useAppStateSelector((v) => v.state.guildIds);
  const guildsById = useAppStateSelector((v) => v.state.guildsById);
  const { user, rest, updateUser } = useAuth();
  const toasts = useToasts();
  // Our effective status (follows the device in use), for the avatar dot.
  const { status: selfStatus } = useSelfStatus();
  const location = useLocation();
  const isDiscoverActive = location.pathname.startsWith('/discover');
  // The new pseudo-areas (mentions, settings, create-server, join-server,
  // accept-invite, admin) all render inside Shell with the guild rail
  // visible alongside their content. The rail tiles below take an
  // `active` flag derived from these paths so the accent pill shows
  // when the user is on that surface.
  const isMentionsActive = location.pathname.startsWith('/mentions');
  const isSettingsActive = location.pathname.startsWith('/settings');
  const isCreateServerActive = location.pathname.startsWith('/create-server');
  const isJoinServerActive = location.pathname.startsWith('/join-server');
  const isAdminActive = location.pathname.startsWith('/admin');
  const isFamilyActive = location.pathname.startsWith('/family');
  const familyEnabled = useParentalControlsEnabled();
  // Minors always get the Family entry (regardless of the opt-in toggle) so
  // they can reach the "connect a guardian" flow; an unlinked/locked minor
  // gets a red attention dot nudging them to do it.
  const isMinor = useAppStateSelector((v) => v.state.supervision?.isMinor ?? false);
  const needsGuardian = useAppStateSelector(
    (v) => v.state.supervision?.restrictedHeavily ?? false,
  );
  const showFamilyEntry = familyEnabled || isMinor;
  // Right-click on a guild tile opens GuildInfoCard anchored to the click,
  // a finger held on it opens it at the tile.
  // We hoist the state here because the cards are owned by GuildList (one
  // can be open at a time across all tiles). The chosen guild is found
  // via guildsById.
  const [guildInfo, setGuildInfo] = useState<({ guildId: string } & MenuPlace) | null>(null);
  // The same for a folder: rename, colour, delete.
  const [folderMenu, setFolderMenu] = useState<{ folderId: string; place: MenuPlace } | null>(null);
  const closeMenus = useCallback(() => {
    setGuildInfo(null);
    setFolderMenu(null);
  }, []);
  const [guildSettings, setGuildSettings] = useState<{ guildId: string; tab: 'overview' | 'roles' | 'invites' | 'members' | 'danger' } | null>(null);

  // The order of the servers and the folders are the account's, the same on all
  // devices. Putting a server into a folder changes both, and if neither can be
  // saved, that is said once.
  const changes = useRef(0);
  const notSaved = (e: unknown) =>
    toasts.push(
      e instanceof ApiError ? e.message : "Couldn't save your server list. Check your connection and try again.",
      'error',
      undefined,
      { key: `server-bar:${changes.current}` },
    );
  const [savedOrder, saveOrder] = useLatestSave<string[]>(
    user?.guildOrder ?? NO_ORDER,
    async (next) => (await rest.setGuildOrder(next)).guildOrder,
    (guildOrder) => updateUser({ guildOrder }),
    notSaved,
  );
  const [savedFolders, saveFolders] = useLatestSave<GuildFolder[]>(
    user?.guildFolders ?? NO_FOLDERS,
    async (next) => (await rest.updateGuildFolders(next)).folders,
    (guildFolders) => updateUser({ guildFolders }),
    notSaved,
  );
  const orderedGuildIds = useMemo(
    () => applyGuildOrder(guildIds, savedOrder),
    [guildIds, savedOrder],
  );

  // Resolve guild ids → Guild objects in the same order, used to feed
  // both the raw tile list and the rail entry builder below.
  const orderedGuilds = useMemo(
    () =>
      orderedGuildIds
        .map((id) => guildsById[id])
        .filter((g): g is Guild => Boolean(g)),
    [orderedGuildIds, guildsById],
  );

  // Local force-render counter for collapse state — the collapsed set
  // lives in localStorage and is read on every render. Toggling it
  // bumps this counter so the rail re-renders with the new state.
  const [collapseTick, setCollapseTick] = useState(0);

  function commitFolders(next: GuildFolder[]): void {
    changes.current++;
    saveFolders(next);
  }

  const railEntries = useMemo(
    () => buildRailEntries(orderedGuilds, savedFolders),
    [orderedGuilds, savedFolders],
  );
  // collapseTick is consumed below to ensure FolderTile re-evaluates
  // isFolderCollapsed; not used directly here.
  void collapseTick;

  const { drag, listRef } = usePresses<Guild | GuildFolder, Landing>({
    find: (id) => guildsById[id] ?? savedFolders.find((f) => f.id === id),
    mayDrag: () => true,
    targetAt: (list, at, source) => {
      const near = nearestRow(list, at, '[data-zk-press], [data-zk-rail-end]');
      const over = near && { id: near.el.dataset.zkPress ?? RAIL_END, depth: near.depth };
      return over && landing(railEntries, source.id, over, (id) => !isFolderCollapsed(id));
    },
    onDrop: (source, target) => {
      const bar = moveInRail(railEntries, source.id, target);
      const order = railOrder(bar);
      if (order.some((id, i) => id !== orderedGuildIds[i])) {
        changes.current++;
        saveOrder(order);
      }
      const folders = railFolders(bar, savedFolders);
      if (folders !== savedFolders) commitFolders(folders);
    },
    onMenu: (id, place) => {
      if (guildsById[id]) setGuildInfo({ guildId: id, ...place });
      else setFolderMenu({ folderId: id, place });
      return true;
    },
    onDrag: closeMenus,
  });
  const target = drag?.target;
  const dropIndicator = (id: string) => (target?.id === id ? target.position : undefined);
  // The folder the dragged server would be in.
  const dropFolder = target && !('guildIds' in drag.source) ? landingFolder(railEntries, target) : undefined;

  const tile = (g: Guild) => (
    <GuildTile
      key={g.id}
      guild={g}
      active={g.id === activeGuildId}
      isDragging={drag?.source.id === g.id}
      dropIndicator={dropIndicator(g.id)}
    />
  );

  return (
    <div
      ref={listRef}
      className="flex flex-col items-center pt-3 pb-[calc(0.75rem+var(--safe-bottom))] gap-2 h-full overflow-y-auto scrollbar-thin"
    >
      {/* Home / DMs tile — always at the top, always present. Active when
          the user is in DMs view (Shell passes "@me" as the active id). */}
      <HomeTile active={activeGuildId === '@me'} />

      {/* Mentions inbox — second slot. Sits right under DMs because
          both are "your stuff": private surfaces where the content
          is specifically addressed to you. The brain pairs them
          naturally — checking DMs and checking @-pings are the same
          mental move. */}
      <MentionsTile active={isMentionsActive} />

      {/* Subtle separator between the home/mentions area and the user's guilds. */}
      <div className="w-8 h-px bg-line my-1" aria-hidden />

      {railEntries.map((entry) => {
        if (entry.kind === 'guild') return tile(entry.guild);
        // Folder entry: render the folder header tile, then if not
        // collapsed, render the contained guild tiles indented below
        // with a vertical line connecting them. Click on the folder
        // header toggles its collapse state (purely local).
        const folder = entry.folder;
        const collapsed = isFolderCollapsed(folder.id);
        return (
          <div
            key={folder.id}
            className={`relative flex flex-col items-center gap-2 transition-opacity ${
              drag?.source.id === folder.id ? 'opacity-40' : ''
            }`}
          >
            <DropLine at={dropIndicator(folder.id)} />
            <FolderTile
              folder={folder}
              guilds={entry.guilds}
              collapsed={collapsed}
              takesDrop={dropFolder === folder.id}
              onToggle={() => {
                setFolderCollapsed(folder.id, !collapsed);
                setCollapseTick((n) => n + 1);
              }}
            />
            {!collapsed && (
              <div className="flex flex-col items-center gap-2 relative">
                {/* Connecting accent rail along the left side of the
                    expanded folder children. Subtle visual cue that
                    these tiles belong to the folder above. */}
                <span
                  aria-hidden
                  className="absolute -left-3 top-0 bottom-0 w-px bg-line"
                />
                {entry.guilds.map(tile)}
              </div>
            )}
          </div>
        );
      })}

      {/* Separator + Discover tile — sits between the user's servers
          and the create-server button. Discover is the "find more
          servers" bridge, so it reads naturally right before "make a
          new one". Dragged as far as here, a server goes behind all
          others, also behind an open folder. */}
      <div className="relative w-8 h-px bg-line my-1" aria-hidden data-zk-rail-end>
        <DropLine at={dropIndicator(RAIL_END)} wide />
      </div>
      <DiscoverTile active={isDiscoverActive} />

      <Link
        to="/create-server"
        title="Create a server"
        aria-label="Create a server"
        className={`w-12 h-12 shrink-0 zk-squircle flex items-center justify-center transition-all ${
          isCreateServerActive
            ? 'bg-gradient-to-br from-accent to-accent-2 text-bg-0 shadow-[0_0_0_1px_var(--accent-glow),0_8px_28px_var(--accent-glow)]'
            : 'bg-bg-2 hover:bg-bg-3 text-ink-2 hover:text-ink-1 hover:shadow-[inset_0_0_0_1px_var(--zk-line-glow)]'
        }`}
      >
        <Plus size={20} />
      </Link>

      <Link
        to="/join-server"
        title="Join with invite"
        aria-label="Join with invite"
        className={`w-12 h-12 shrink-0 zk-squircle flex items-center justify-center transition-all ${
          isJoinServerActive
            ? 'bg-gradient-to-br from-accent to-accent-2 text-bg-0 shadow-[0_0_0_1px_var(--accent-glow),0_8px_28px_var(--accent-glow)]'
            : 'bg-bg-2 hover:bg-bg-3 text-ink-2 hover:text-ink-1 hover:shadow-[inset_0_0_0_1px_var(--zk-line-glow)]'
        }`}
      >
        {/* Link/chain glyph — 'join with invite'. Distinct from the +
            create-server tile so create=+ and join=link read differently
            (matches the iOS 'link' SF Symbol). Inline SVG in the same
            1.6px stroke style as lib/icons. */}
        <svg
          width={18}
          height={18}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden
        >
          <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
          <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
        </svg>
      </Link>

      <div className="flex-1" />

      {user && (
        <div className="flex flex-col items-center gap-2 border-t border-line pt-2">
          {/* Instance-admin entry point — first in the bottom group
              for users who have it. Sits above Settings because it's
              the highest-context tool (cross-instance reach); only
              rendered when the authenticated user has isAdmin=true.
              Lands on /admin which renders inside Shell so the side
              rails stay visible. Gated again at the page level so a
              direct nav can't sneak past the UI check. */}
          {(user.isAdmin || user.isModerator) && (
            <Link
              to="/admin"
              title="Instance admin"
              aria-label="Instance admin"
              className={`w-12 h-12 zk-squircle flex items-center justify-center transition-all ${
                isAdminActive
                  ? 'bg-gradient-to-br from-accent to-accent-2 text-bg-0 shadow-[0_0_0_1px_var(--accent-glow),0_8px_28px_var(--accent-glow)]'
                  : 'bg-bg-2 hover:bg-accent/20 text-ink-2 hover:text-accent hover:shadow-[inset_0_0_0_1px_var(--accent-glow)]'
              }`}
            >
              <Shield size={18} />
            </Link>
          )}
          {/* Family / parental controls — between Admin and Settings. Opt-in
              for adults (Settings toggle, default off), but ALWAYS shown to a
              minor so they can reach the "connect a guardian" flow. A locked
              (unlinked) minor gets a red attention dot. */}
          {showFamilyEntry && (
            <Link
              to="/family"
              title={needsGuardian ? 'Connect a guardian' : 'Family'}
              aria-label={needsGuardian ? 'Connect a guardian' : 'Family'}
              className={`relative w-12 h-12 zk-squircle flex items-center justify-center transition-all ${
                isFamilyActive
                  ? 'bg-gradient-to-br from-accent to-accent-2 text-bg-0 shadow-[0_0_0_1px_var(--accent-glow),0_8px_28px_var(--accent-glow)]'
                  : 'bg-bg-2 hover:bg-accent/20 text-ink-2 hover:text-accent hover:shadow-[inset_0_0_0_1px_var(--accent-glow)]'
              }`}
            >
              <Users size={18} />
              {needsGuardian && !isFamilyActive && (
                <span
                  aria-hidden
                  className="absolute -top-0.5 -right-0.5 w-3 h-3 rounded-full bg-red-500 ring-2 ring-bg-1"
                />
              )}
            </Link>
          )}
          {/* Profile / settings entry — the very bottom of the rail is
              the user's own avatar (not a generic gear), mirroring iOS.
              Renders the avatar image (initials fallback), the presence
              dot, the avatar-decoration ring, and the accent left
              rail-pin when the settings surface is active. */}
          <Link
            to="/settings"
            title={`Settings (${user.username})`}
            aria-label="Account settings"
            className="relative group"
          >
            <span
              className={`absolute -left-3 top-1/2 -translate-y-1/2 w-1.5 rounded-r transition-all ${
                isSettingsActive
                  ? 'h-8 bg-accent shadow-[0_0_12px_var(--accent-glow)]'
                  : 'h-2 bg-ink-2 opacity-0 group-hover:opacity-100'
              }`}
              aria-hidden
            />
            <span
              className={`relative block w-12 h-12 zk-squircle overflow-hidden transition-all ${
                isSettingsActive
                  ? 'shadow-[0_0_0_1px_var(--accent-glow),0_8px_28px_var(--accent-glow)]'
                  : 'group-hover:shadow-[inset_0_0_0_1px_var(--zk-line-glow)]'
              }`}
            >
              <span
                className={`absolute inset-0 flex items-center justify-center text-sm font-semibold text-bg-0 ${avatarColor(
                  user.id,
                )}`}
              >
                {avatarInitials(user.displayName || user.username)}
              </span>
              <AvatarImage
                src={user.avatarUrl}
                className="absolute inset-0 w-full h-full object-cover"
              />
            </span>
            {/* Avatar-decoration ring overlay. shape="squircle" is required
                here: the default ring is a radial-gradient (always a circle),
                which on this squircle tile cut across the corners and made the
                avatar read as a circle floating in the tile instead of filling
                it. */}
            <AvatarDecoration
              decoration={user.avatarDecoration}
              className="absolute inset-0 zk-squircle pointer-events-none"
              shape="squircle"
            />
            {/* Presence dot — green online / amber idle / red dnd, muted
                otherwise. Ringed in bg-1 so it reads against the tile. */}
            <span
              aria-hidden
              className={`absolute bottom-0 right-0 w-3 h-3 rounded-full border-2 border-bg-1 ${
                selfStatus === 'online'
                  ? 'bg-emerald-500'
                  : selfStatus === 'idle'
                    ? 'bg-amber-500'
                    : selfStatus === 'dnd'
                      ? 'bg-red-500'
                      : 'bg-ink-3'
              }`}
            />
          </Link>
          {/* Sign out lives in Settings → Profile (bottom of the page) now, not
              here. It sat one tile below the settings avatar, where a misclick
              logged you out instead of opening settings. */}
        </div>
      )}

      {/* What is being dragged, next to the pointer or the finger. */}
      {drag && (
        <Portal>
          <div
            className="fixed z-50 pointer-events-none w-10 h-10 zk-squircle overflow-hidden opacity-90 shadow-lg"
            style={{ left: drag.pointer.x + (drag.finger ? 36 : 14), top: drag.pointer.y - (drag.finger ? 48 : 6) }}
          >
            {'guildIds' in drag.source ? (
              <span
                className="w-full h-full flex items-center justify-center bg-bg-2"
                style={{ color: drag.source.color ?? DEFAULT_FOLDER_BG }}
              >
                <Folder size={20} />
              </span>
            ) : (
              <GuildPicture guild={drag.source} className={`text-sm font-semibold ${avatarColor(drag.source.id)}`} />
            )}
          </div>
        </Portal>
      )}

      {/* Right-click → GuildInfoCard popover. Mounts only while open. */}
      {guildInfo && guildsById[guildInfo.guildId] && (
        <GuildInfoCard
          guild={guildsById[guildInfo.guildId]!}
          anchor={guildInfo}
          onClose={closeMenus}
          onOpenSettings={() => {
            setGuildSettings({ guildId: guildInfo.guildId, tab: 'overview' });
            setGuildInfo(null);
          }}
          onOpenSettingsTab={(tab) => {
            setGuildSettings({ guildId: guildInfo.guildId, tab });
            setGuildInfo(null);
          }}
          folders={savedFolders}
          onMoveToFolder={(folderId) => {
            // null = remove from any folder, send to top-level
            if (folderId === null) {
              commitFolders(removeGuildFromAllFolders(savedFolders, guildInfo.guildId));
            } else {
              commitFolders(addGuildToFolder(savedFolders, folderId, guildInfo.guildId));
            }
          }}
          onCreateFolderWithGuild={(name) => {
            commitFolders(createFolder(savedFolders, name, guildInfo.guildId));
          }}
        />
      )}

      {/* Folder context menu — opens on right-click of a folder tile.
          Same z-layer as the info card, mutually exclusive in
          practice since opening one closes the other via Portal-level
          backdrop dismissal. */}
      {folderMenu && savedFolders.find((f) => f.id === folderMenu.folderId) && (
        <FolderMenu
          folder={savedFolders.find((f) => f.id === folderMenu.folderId)!}
          anchor={folderMenu.place}
          onClose={closeMenus}
          onRename={(name) => {
            commitFolders(editFolder(savedFolders, folderMenu.folderId, { name }));
          }}
          onColor={(color) => {
            commitFolders(editFolder(savedFolders, folderMenu.folderId, { color }));
          }}
          onDelete={() => {
            commitFolders(deleteFolder(savedFolders, folderMenu.folderId));
            closeMenus();
          }}
        />
      )}

      {/* GuildSettingsModal opened from the info card. ChannelList already
          renders one for the active guild's gear button; this duplicate is
          for the right-click flow, where the active guild may not match
          the right-clicked one. The two never render simultaneously
          because settingsOpen ≠ guildSettings. */}
      {guildSettings && guildsById[guildSettings.guildId] && (
        <Suspense fallback={null}>
          <GuildSettingsModal
            guild={guildsById[guildSettings.guildId]!}
            initialTab={guildSettings.tab}
            onClose={() => setGuildSettings(null)}
          />
        </Suspense>
      )}

    </div>
  );
}

/** Home / DMs tile. Same shape as GuildTile but routes to /channels/@me. */
function HomeTile({ active }: { active: boolean }) {
  // A poke you haven't looked at yet, outside muted DMs: its emoji badges
  // the tile (lib/pendingPokes unseenPokeEmoji — a string, so this re-renders
  // only when the badge changes). Opening that DM marks it seen; the strip
  // atop the DM list keeps it until it's answered.
  const pokeBadge = useAppStateSelector((v) =>
    unseenPokeEmoji(v.state.pendingPokes, (cid) => isChannelMuted(v.state.notificationOverrides, cid, null)),
  );
  return (
    <Link
      to="/channels/@me"
      title={pokeBadge ? 'Direct messages — a new poke' : 'Direct messages'}
      aria-label={pokeBadge ? 'Direct messages, a new poke' : undefined}
      className="relative group"
    >
      {/* Active rail-pin. Sits in the left gutter; cyan with accent
          glow when active, dim white nub on hover when not. The
          box-shadow uses the accent-glow CSS var so it picks up
          whatever palette the user has selected. */}
      <span
        className={`absolute -left-3 top-1/2 -translate-y-1/2 w-1.5 rounded-r transition-all ${
          active
            ? 'h-8 bg-accent shadow-[0_0_12px_var(--accent-glow)]'
            : 'h-2 bg-ink-2 opacity-0 group-hover:opacity-100'
        }`}
        aria-hidden
      />
      <span
        className={`block w-12 h-12 zk-squircle flex items-center justify-center transition-all ${
          active
            ? 'bg-gradient-to-br from-accent to-accent-2 text-bg-0 shadow-[0_0_0_1px_var(--accent-glow),0_8px_28px_var(--accent-glow)]'
            : 'bg-bg-2 text-ink-2 group-hover:bg-bg-3 group-hover:text-ink-1 group-hover:shadow-[inset_0_0_0_1px_var(--zk-line-glow)]'
        }`}
      >
        {/* Double speech bubble — matches iOS's
            bubble.left.and.bubble.right.fill rail glyph. */}
        <MessagesSquare size={20} />
      </span>
      {/* The new poke's badge: the emoji in the poke pill's accent tint,
          cut out of the rail by a ring of the rail's own colour. Pops in. */}
      {pokeBadge && (
        <span
          key={pokeBadge}
          aria-hidden
          className="absolute -top-1 -right-1 rounded-full bg-bg-0 p-[2px] animate-[zk-poke-pop_220ms_ease-out]"
        >
          <span className="w-[19px] h-[19px] rounded-full flex items-center justify-center text-[11px] leading-none bg-accent/25 border border-accent/60">
            {pokeBadge}
          </span>
        </span>
      )}
    </Link>
  );
}

/**
 * Discover-servers entry point. Visually identical to HomeTile —
 * same dimensions, same active treatment (gradient fill + glow + tall
 * rail-pin on the left) — to keep the top-of-rail grouping consistent.
 */
function DiscoverTile({ active }: { active: boolean }) {
  return (
    <Link to="/discover" title="Discover servers" className="relative group">
      <span
        className={`absolute -left-3 top-1/2 -translate-y-1/2 w-1.5 rounded-r transition-all ${
          active
            ? 'h-8 bg-accent shadow-[0_0_12px_var(--accent-glow)]'
            : 'h-2 bg-ink-2 opacity-0 group-hover:opacity-100'
        }`}
        aria-hidden
      />
      <span
        className={`block w-12 h-12 zk-squircle flex items-center justify-center transition-all ${
          active
            ? 'bg-gradient-to-br from-accent to-accent-2 text-bg-0 shadow-[0_0_0_1px_var(--accent-glow),0_8px_28px_var(--accent-glow)]'
            : 'bg-bg-2 text-ink-2 group-hover:bg-bg-3 group-hover:text-ink-1 group-hover:shadow-[inset_0_0_0_1px_var(--zk-line-glow)]'
        }`}
      >
        <Compass size={20} />
      </span>
    </Link>
  );
}

/**
 * Mentions inbox tile. Routes to /mentions; renders the inbox in the
 * main pane (matching Discover/Admin layout). Same visual shape as
 * HomeTile/DiscoverTile so the top of the rail stays coherent.
 */
function MentionsTile({ active }: { active: boolean }) {
  return (
    <Link to="/mentions" title="Inbox" aria-label="Open mentions inbox" className="relative group">
      <span
        className={`absolute -left-3 top-1/2 -translate-y-1/2 w-1.5 rounded-r transition-all ${
          active
            ? 'h-8 bg-accent shadow-[0_0_12px_var(--accent-glow)]'
            : 'h-2 bg-ink-2 opacity-0 group-hover:opacity-100'
        }`}
        aria-hidden
      />
      <span
        className={`block w-12 h-12 zk-squircle flex items-center justify-center transition-all ${
          active
            ? 'bg-gradient-to-br from-accent to-accent-2 text-bg-0 shadow-[0_0_0_1px_var(--accent-glow),0_8px_28px_var(--accent-glow)]'
            : 'bg-bg-2 text-ink-2 group-hover:bg-bg-3 group-hover:text-ink-1 group-hover:shadow-[inset_0_0_0_1px_var(--zk-line-glow)]'
        }`}
      >
        <AtSign size={18} />
      </span>
    </Link>
  );
}

/** Where a dragged server or folder would land: above or below what this is in,
    in the gap to the next tile (the column has gap-2). */
function DropLine({ at, wide }: { at: Landing['position'] | undefined; /** Than what it is in. */ wide?: boolean }) {
  if (at !== 'before' && at !== 'after') return null;
  return (
    <span
      aria-hidden
      className={`absolute ${at === 'before' ? '-top-1.5' : '-bottom-1.5'} ${
        wide ? '-inset-x-2' : 'inset-x-0'
      } h-1 bg-accent rounded-full shadow-[0_0_6px_var(--accent-glow)] pointer-events-none`}
    />
  );
}

/** A server's picture, or its letters. Fills what it is in. */
function GuildPicture({ guild, className }: { guild: Guild; className?: string }) {
  if (guild.iconUrl) return <img src={guild.iconUrl} alt="" className="w-full h-full object-cover" />;
  return <span className={`w-full h-full flex items-center justify-center ${className ?? ''}`}>{avatarInitials(guild.name)}</span>;
}

function GuildTile({
  guild,
  active,
  isDragging,
  dropIndicator,
}: {
  guild: Guild;
  active: boolean;
  /** True while this tile is the source of an active drag (dims it). */
  isDragging: boolean;
  dropIndicator: Landing['position'] | undefined;
}) {
  const tone = avatarColor(guild.id);
  return (
    <Link
      to={`/channels/${guild.id}`}
      title={guild.name}
      data-zk-press={guild.id}
      // No preview of the link or the picture on iPhones when it is held.
      className={`relative group touch-pan-y [-webkit-touch-callout:none] transition-opacity ${isDragging ? 'opacity-40' : ''}`}
    >
      <DropLine at={dropIndicator} />
      <span
        className={`absolute -left-3 top-1/2 -translate-y-1/2 w-1.5 rounded-r transition-all ${
          active
            ? 'h-8 bg-accent shadow-[0_0_12px_var(--accent-glow)]'
            : 'h-2 bg-ink-2 opacity-0 group-hover:opacity-100'
        }`}
        aria-hidden
      />
      <span
        className={`block w-12 h-12 zk-squircle transition-all flex items-center justify-center font-semibold overflow-hidden ${
          guild.iconUrl
            ? active
              ? 'shadow-[0_0_0_1px_var(--accent-glow),0_8px_28px_var(--accent-glow)]'
              : 'bg-bg-2 group-hover:shadow-[inset_0_0_0_1px_var(--zk-line-glow)]'
            : active
              ? 'bg-gradient-to-br from-accent to-accent-2 text-bg-0 shadow-[0_0_0_1px_var(--accent-glow),0_8px_28px_var(--accent-glow)]'
              : tone + ' opacity-90 group-hover:opacity-100 group-hover:shadow-[inset_0_0_0_1px_var(--zk-line-glow)]'
        }`}
      >
        <GuildPicture guild={guild} />
      </span>
    </Link>
  );
}

// ── FolderTile ────────────────────────────────────────────────────────────
//
// A rail tile representing a folder of guilds. Two visual states:
//   - Collapsed: 2x2 grid of mini guild icons inside a tinted square.
//     Compact form that takes one rail slot, same w/h as a GuildTile.
//   - Expanded: same square but with a Folder glyph instead of mini
//     icons (the actual guild tiles render in a separate column
//     below, handled by the parent renderer).
//
// Click toggles collapse. Right-click, or a finger held on it, opens the
// FolderMenu; dragged, the whole folder moves. Hover shows the folder name
// as a tooltip via the `title` attribute.

const DEFAULT_FOLDER_BG = '#5865f2'; // accent — same as default rail tint

function FolderTile({
  folder,
  guilds,
  collapsed,
  takesDrop,
  onToggle,
}: {
  folder: GuildFolder;
  guilds: Guild[];
  collapsed: boolean;
  /** A server let go now would be in this folder. */
  takesDrop: boolean;
  onToggle: () => void;
}) {
  // Folder color is applied as a low-alpha background overlay so the
  // mini guild icons inside remain visible at their own colors. When
  // no color is set we fall back to the default accent tint.
  const bg = folder.color ?? DEFAULT_FOLDER_BG;
  const miniGuilds = guilds.slice(0, 4);

  // Same continuous squircle as every other rail tile (iOS parity: the
  // folder tile is the standard 48pt squircle filled with the folder
  // color at low alpha — no hover shape morph, and no ring when a
  // contained guild is active; the active child tile below carries its
  // own pip/glow).
  return (
    <button
      type="button"
      onClick={onToggle}
      data-zk-press={folder.id}
      title={folder.name}
      aria-label={`${folder.name} folder, ${collapsed ? 'collapsed' : 'expanded'}`}
      className={`relative group w-12 h-12 zk-squircle transition-all flex items-center justify-center overflow-hidden touch-pan-y [-webkit-touch-callout:none] ${
        takesDrop ? 'ring-2 ring-accent' : ''
      }`}
      style={{
        // Low-alpha tint over bg-2 so the folder reads as a "container"
        // and not as a solid colored block. The hex+'33' suffix is a
        // 20% alpha — enough to distinguish, not enough to overpower
        // the contained icons.
        backgroundColor: `${bg}33`,
      }}
    >
      {collapsed ? (
        // 2x2 mini grid. Each cell holds a tiny version of the
        // contained guild icon or initials. Filled top-left first;
        // empty cells stay blank (don't render placeholders — the
        // tinted background reads as "this is a folder" by itself).
        <span className="grid grid-cols-2 grid-rows-2 gap-px w-9 h-9">
          {miniGuilds.map((g) => (
            <span
              key={g.id}
              className={`w-full h-full rounded-sm overflow-hidden flex items-center justify-center text-[0.5rem] font-bold ${
                g.iconUrl ? 'bg-bg-3' : avatarColor(g.id)
              }`}
            >
              {g.iconUrl ? (
                <img src={g.iconUrl} alt="" className="w-full h-full object-cover" />
              ) : (
                avatarInitials(g.name).slice(0, 1)
              )}
            </span>
          ))}
        </span>
      ) : (
        // Expanded: prominent folder glyph since the contained tiles
        // render below. Acts as a "header" for the group.
        <span style={{ color: bg }}>
          <Folder size={22} />
        </span>
      )}
    </button>
  );
}

// ── FolderMenu ────────────────────────────────────────────────────────────
//
// Compact popover beside a folder tile. Three actions: rename (inline
// input), change color (preset swatches), and delete (confirms by
// requiring a second click within 2s).

const FOLDER_COLOR_PRESETS = [
  null, // default tint
  '#5865f2', // blurple
  '#3ba55d', // green
  '#faa61a', // yellow
  '#ed4245', // red
  '#eb459e', // pink
  '#9b59b6', // purple
  '#2dd4bf', // teal
];

function FolderMenu({
  folder,
  anchor,
  onClose,
  onRename,
  onColor,
  onDelete,
}: {
  folder: GuildFolder;
  anchor: MenuPlace;
  onClose: () => void;
  onRename: (name: string) => void;
  onColor: (color: string | null) => void;
  onDelete: () => void;
}) {
  const [name, setName] = useState(folder.name);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  // Re-confirm delete window: the second click within 2s actually
  // deletes; otherwise the affordance resets so a stray click can't
  // wipe a folder.
  useEffect(() => {
    if (!confirmingDelete) return;
    const t = setTimeout(() => setConfirmingDelete(false), 2000);
    return () => clearTimeout(t);
  }, [confirmingDelete]);

  return (
    <MenuFrame anchor={anchor} onClose={onClose}>
      <div className="p-2 space-y-2">
        <label className="block">
          <span className="text-[0.65rem] uppercase tracking-wider text-ink-3 font-semibold">
            Folder name
          </span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            onBlur={() => {
              const trimmed = name.trim();
              if (trimmed && trimmed !== folder.name) onRename(trimmed);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                const trimmed = name.trim();
                if (trimmed && trimmed !== folder.name) onRename(trimmed);
                onClose();
              }
            }}
            maxLength={40}
            className="mt-1 w-full select-text bg-bg-2 border border-line rounded px-2 py-1 text-sm text-ink-1 focus:outline-none focus:border-accent"
          />
        </label>
        <div>
          <span className="text-[0.65rem] uppercase tracking-wider text-ink-3 font-semibold">
            Color
          </span>
          <div className="mt-1 grid grid-cols-8 gap-1">
            {FOLDER_COLOR_PRESETS.map((c, i) => (
              <button
                key={i}
                onClick={() => onColor(c)}
                className={`w-6 h-6 rounded-full transition-all ${
                  folder.color === c ? 'ring-2 ring-ink-1 scale-110' : ''
                }`}
                style={{
                  backgroundColor: c ?? DEFAULT_FOLDER_BG,
                  opacity: c === null ? 0.5 : 1,
                }}
                title={c === null ? 'Default' : c}
                aria-label={c === null ? 'Default color' : `Color ${c}`}
              />
            ))}
          </div>
        </div>
        <button
          onClick={() => {
            if (confirmingDelete) onDelete();
            else setConfirmingDelete(true);
          }}
          className="flex items-center gap-2 w-full px-2 py-1.5 rounded text-sm text-red-400 hover:bg-red-950/40 transition-colors"
        >
          <Trash size={14} />
          <span>{confirmingDelete ? 'Click again to confirm' : 'Delete folder'}</span>
        </button>
        <p className="text-[0.65rem] text-ink-3 leading-snug">
          Deleting a folder releases its servers back to the rail.
        </p>
      </div>
    </MenuFrame>
  );
}
