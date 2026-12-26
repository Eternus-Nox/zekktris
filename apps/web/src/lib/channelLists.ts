/** A server's channel list, after what an event or a drag changed in it. */
import type { Channel } from '@zekktris/client';

/** With a channel as an event describes it. */
export function withChannel(list: Channel[], channel: Channel): Channel[] {
  const old = list.find((c) => c.id === channel.id);
  const next = { ...channel, ...onlyInList(list, old, channel.parentId) };
  return old ? list.map((c) => (c === old ? next : c)) : [...list, next];
}

export function withOrder(
  list: Channel[],
  changes: ReadonlyArray<{ id: string; position: number; parentId?: string | null }>,
): Channel[] {
  const byId = new Map(changes.map((c) => [c.id, c]));
  return list.map((channel) => {
    const change = byId.get(channel.id);
    if (!change) return channel;
    const parentId = change.parentId === undefined ? channel.parentId : change.parentId;
    return { ...channel, position: change.position, parentId, ...onlyInList(list, channel, parentId) };
  });
}

/**
 * The lock, and what one may do in a channel: events go to everyone alike and
 * leave these out. A channel that is new or went elsewhere has them from its
 * category, until the list is loaded again.
 */
function onlyInList(list: Channel[], old: Channel | undefined, parentId: string | null) {
  const from = old && old.parentId === parentId ? old : list.find((c) => c.id === parentId);
  return { restricted: from?.restricted, permissions: from?.permissions };
}

/**
 * What changes while the answer is on its way isn't in it, and would be gone
 * with it: then it is asked again. Where something always changes, the third
 * answer will do.
 */
export async function askedInPeace<T>(ask: () => Promise<T>, current: () => unknown): Promise<T> {
  for (let tries = 1; ; tries++) {
    const before = current();
    const answer = await ask();
    if (current() === before || tries === 3) return answer;
  }
}

/** The order in which channels, or categories, stand next to each other. */
export const byPlace = (a: Channel, b: Channel): number =>
  a.position - b.position || a.id.length - b.id.length || (a.id < b.id ? -1 : 1);

/** Whether the channels that are in both lists are shown in the same order. */
export function sameOrder(one: Channel[], other: Channel[]): boolean {
  const shown = (list: Channel[], also: Channel[]) =>
    list
      .filter((c) => also.some((o) => o.id === c.id))
      .map((c) => ({ ...c, group: c.type === 'guild_category' ? 'categories' : `in ${c.parentId}` }))
      .sort((a, b) => a.group.localeCompare(b.group) || byPlace(a, b))
      .map((c) => `${c.group} ${c.id}`)
      .join();
  return shown(one, other) === shown(other, one);
}

/** Whether a channel is the other one or lies in it: a category's channels, a channel's threads. */
export function isWithin(list: Channel[], id: string | undefined, outer: string): boolean {
  for (let at = id; at; at = list.find((c) => c.id === at)?.parentId ?? undefined) if (at === outer) return true;
  return false;
}
