/**
 * The reader's asks for a whole message window, per channel: the newest page
 * (the open, the present after a send or the down arrow in a gapped window)
 * or the rows around a message (a jump). The latest ask wins whichever answer
 * lands first: an answer that comes back after a later ask is dropped. A
 * present load landing after the jump the reader made next threw them to the
 * bottom, off the message they jumped to.
 *
 * Background loads (the poll's first load, a refocus's, a resync) take no ask
 * of their own: they note the current one (`current`) and drop their answer
 * if it changed meanwhile, and a first load skips altogether while one of the
 * reader's is on its way (`loading`).
 */
/** What an ask was for: the newest page, the rows around a message (a jump),
 *  or nothing — only to stand in for the reader's later ask (supersedeJump). */
export type WindowAskKind = 'page' | 'around' | 'cancel';

export interface WindowAsks {
  /** A new ask for the channel's window; returns its number. */
  ask(channelId: string, kind?: WindowAskKind): number;
  /** The latest ask's number (undefined: none yet). */
  current(channelId: string): number | undefined;
  /** Whether `ask` (from `ask` or `current`) is still the latest. */
  isCurrent(channelId: string, ask: number | undefined): boolean;
  /** One of the reader's window loads is on its way / has ended. */
  started(channelId: string): void;
  ended(channelId: string): void;
  /** Whether one of the reader's window loads is on its way. */
  loading(channelId: string): boolean;
  /** The reader asked for something else (the newest, a row already on
   *  screen) with no window to load: a jump still on its way lands nowhere.
   *  True when there was one. */
  supersedeJump(channelId: string): boolean;
}

export function createWindowAsks(): WindowAsks {
  const asks = new Map<string, number>();
  const kinds = new Map<string, WindowAskKind>();
  const inFlight = new Map<string, number>();
  const ask = (channelId: string, kind: WindowAskKind = 'page') => {
    const n = (asks.get(channelId) ?? 0) + 1;
    asks.set(channelId, n);
    kinds.set(channelId, kind);
    return n;
  };
  return {
    ask,
    current(channelId) {
      return asks.get(channelId);
    },
    isCurrent(channelId, ask) {
      return asks.get(channelId) === ask;
    },
    started(channelId) {
      inFlight.set(channelId, (inFlight.get(channelId) ?? 0) + 1);
    },
    ended(channelId) {
      const n = (inFlight.get(channelId) ?? 1) - 1;
      if (n > 0) inFlight.set(channelId, n);
      else inFlight.delete(channelId);
    },
    loading(channelId) {
      return inFlight.has(channelId);
    },
    supersedeJump(channelId) {
      if (kinds.get(channelId) !== 'around' || !inFlight.has(channelId)) return false;
      ask(channelId, 'cancel');
      return true;
    },
  };
}
