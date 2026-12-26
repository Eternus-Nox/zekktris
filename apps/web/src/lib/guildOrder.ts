/**
 * guildOrder
 * ----------
 * Per-user preferred ordering of the guild rail. It is kept with the
 * account (`users.guild_order`).
 *
 * Sort semantics: guilds present in the saved order render in that
 * order at the top; any guild not in the saved list (e.g. one the
 * user just joined) appends afterwards in the natural order returned
 * by the API.
 */

/**
 * Apply the saved order to a list of guild ids. Items in the saved
 * order render first (in that order), filtered to ids actually
 * present in the input. Items not in the saved order append at the
 * tail in their original position-relative order. Stable: equal
 * ordering decisions don't reshuffle.
 */
export function applyGuildOrder(allIds: string[], saved: string[]): string[] {
  if (saved.length === 0) return allIds;
  const present = new Set(allIds);
  const head = saved.filter((id) => present.has(id));
  const headSet = new Set(head);
  const tail = allIds.filter((id) => !headSet.has(id));
  return [...head, ...tail];
}
