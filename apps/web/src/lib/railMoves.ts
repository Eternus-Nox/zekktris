/**
 * Dragging in the server bar: servers beside each other, into, within and out of
 * folders; folders, with all that is in them, among the rest of the bar.
 */
import type { GuildFolder } from '@zekktris/client';
import type { RailEntry } from './guildFolders';

/** Below all servers. */
export const RAIL_END = 'end';

/** Where a drag would end: beside a server or a folder, or in a closed folder. */
export interface Landing {
  /** Of the server or folder, or RAIL_END. */
  id: string;
  position: 'before' | 'after' | 'into';
}

type Folder = Extract<RailEntry, { kind: 'folder' }>;

const idOf = (e: RailEntry): string => (e.kind === 'guild' ? e.guild.id : e.folder.id);

/** The folder that `id` is in, or that it is itself. */
const folderAt = (bar: readonly RailEntry[], id: string) =>
  bar.find((e): e is Folder => e.kind === 'folder' && (e.folder.id === id || e.guilds.some((g) => g.id === id)));

/**
 * What letting go over a tile means. `depth`: how far down in it the pointer is,
 * 0 its top, 1 its bottom.
 */
export function landing(
  bar: readonly RailEntry[],
  source: string,
  over: { id: string; depth: number },
  isOpen: (folderId: string) => boolean,
): Landing | null {
  if (over.id === RAIL_END) return { id: RAIL_END, position: 'before' };
  const position = over.depth < 0.5 ? 'before' : 'after';
  const beside = (id: string, position: Landing['position']) => (id === source ? null : { id, position });
  const folder = folderAt(bar, over.id);
  const onItsTile = folder?.folder.id === over.id;
  // A folder stays whole: it goes before another one, or behind all that is in that.
  if (folder && folderAt(bar, source)?.folder.id === source) {
    return beside(folder.folder.id, onItsTile ? position : 'after');
  }
  if (!onItsTile) return beside(over.id, position);
  if (!isOpen(over.id)) return beside(over.id, over.depth < 0.25 ? 'before' : over.depth > 0.75 ? 'after' : 'into');
  // Below the tile of an open folder is the first place in it.
  return position === 'before' ? beside(over.id, position) : beside(folder.guilds[0]!.id, 'before');
}

/** The folder a server would be in there. */
export function landingFolder(bar: readonly RailEntry[], to: Landing): string | undefined {
  const folder = folderAt(bar, to.id)?.folder.id;
  return folder === to.id && to.position !== 'into' ? undefined : folder;
}

/** The bar after letting go of a server or a folder there. */
export function moveInRail(bar: readonly RailEntry[], source: string, to: Landing): RailEntry[] {
  const moved =
    bar.find((e) => idOf(e) === source) ??
    bar
      .flatMap((e): RailEntry[] => (e.kind === 'folder' ? e.guilds.map((guild) => ({ kind: 'guild', guild })) : []))
      .find((e) => idOf(e) === source);
  if (!moved) return [...bar];
  const next = bar
    .filter((e) => e !== moved)
    .map((e) => (e.kind === 'folder' ? { ...e, guilds: e.guilds.filter((g) => g.id !== source) } : e));
  const behind = to.position === 'after' ? 1 : 0;
  const folder = folderAt(next, to.id);
  const at = to.id === RAIL_END ? next.length : next.findIndex((e) => e === folder || idOf(e) === to.id);
  // Left meanwhile.
  if (at < 0) return [...bar];
  if (folder && moved.kind === 'guild' && landingFolder(next, to)) {
    const place = to.position === 'into' ? folder.guilds.length : folder.guilds.findIndex((g) => g.id === to.id) + behind;
    folder.guilds.splice(place, 0, moved.guild);
  } else next.splice(at + behind, 0, moved);
  // A folder goes with its last server.
  return next.filter((e) => e.kind === 'guild' || e.guilds.length > 0);
}

/** The servers as they stand in the bar. */
export const railOrder = (bar: readonly RailEntry[]): string[] =>
  bar.flatMap((e) => (e.kind === 'guild' ? [e.guild.id] : e.guilds.map((g) => g.id)));

/** The folders with the servers they have in the bar. The same list if none changed. */
export function railFolders(bar: readonly RailEntry[], saved: GuildFolder[]): GuildFolder[] {
  const shown = new Set(railOrder(bar));
  let changed = false;
  const folders = saved.flatMap((f) => {
    const inBar = folderAt(bar, f.id)?.guilds.map((g) => g.id) ?? [];
    // Servers that aren't in the bar (left, or not loaded) keep their folder.
    const guildIds = [...inBar, ...f.guildIds.filter((id) => !shown.has(id))];
    if (guildIds.length === f.guildIds.length && guildIds.every((id, i) => id === f.guildIds[i])) return [f];
    changed = true;
    return guildIds.length > 0 ? [{ ...f, guildIds }] : [];
  });
  return changed ? folders : saved;
}
