/**
 * Whether we go along when we hear that we were moved from one call to
 * another. Moderators move people within their server. Nobody is taken out of
 * a private call, or put into one: what is said there is for the two of them.
 */
export function followsMove(from: string, to: string, privateChats: ReadonlyArray<{ id: string }>): boolean {
  return !privateChats.some((chat) => chat.id === from || chat.id === to);
}
