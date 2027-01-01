/**
 * Where the Zekk Pet floats in a chat, and in which chats it doesn't. Both are
 * this device's own. One place for all chats: the side it is on, and how far
 * up it sits between the lowest place (0) and the highest (1), so it stays in
 * the chat whatever the window's height or the keyboard does.
 */
import { useSyncExternalStore } from 'react';

const PLACE_KEY = 'zk.pet.place';
const HIDDEN_KEY = 'zk.pet.hidden';

export const PET_BOX = 76;
/** From the side of the messages, and from their top at the highest place. */
export const PET_EDGE = 8;
/** Under the lowest place: the down arrow's own place above the text box
 *  (2 px + its 41.25 px button, MessageView), and 8 px. */
export const PET_BELOW = 51;

export interface PetPlace {
  side: 'left' | 'right';
  up: number;
}

/** Where it begins: in the upper part of the chat, which the owner asked for.
 *  Its middle is then at about 85 % of the chat's height. */
export const PET_HOME: PetPlace = { side: 'right', up: 0.9 };

/** The kept place, or the first one for anything that isn't a place. */
export function parsePetPlace(raw: string | null): PetPlace {
  try {
    const v = JSON.parse(raw ?? '') as Partial<PetPlace> | null;
    if ((v?.side === 'left' || v?.side === 'right') && typeof v.up === 'number' && v.up >= 0 && v.up <= 1) {
      return { side: v.side, up: v.up };
    }
  } catch {
    /* nothing kept, or not ours */
  }
  return PET_HOME;
}

/** Where a pet let go at (left, top) of an area belongs: the nearer side, at
 *  the same height. */
export function petPlaceAt(left: number, top: number, area: { width: number; height: number }): PetPlace {
  const room = area.height - PET_EDGE - PET_BOX - PET_BELOW;
  const down = room > 0 ? (top - PET_EDGE) / room : 1;
  return {
    side: left + PET_BOX / 2 < area.width / 2 ? 'left' : 'right',
    up: 1 - Math.min(1, Math.max(0, down)),
  };
}

/** The same place as CSS: the browser keeps it right as the area changes. */
export function petPlaceStyle(place: PetPlace): { top: string; left?: number; right?: number } {
  const room = `(100% - ${PET_EDGE + PET_BOX + PET_BELOW}px)`;
  return {
    top: `max(${PET_EDGE}px, calc(${PET_EDGE}px + ${1 - place.up} * ${room}))`,
    [place.side]: PET_EDGE,
  };
}

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function keep(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* no storage: until the page is loaded again */
  }
}

function readHidden(): ReadonlySet<string> {
  try {
    const v = JSON.parse(read(HIDDEN_KEY) ?? '[]') as unknown;
    return new Set(Array.isArray(v) ? v.filter((id): id is string => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

let place = parsePetPlace(read(PLACE_KEY));
let hidden = readHidden();
const listeners = new Set<() => void>();

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

// Moved or hidden in another tab.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === PLACE_KEY) place = parsePetPlace(e.newValue);
    else if (e.key === HIDDEN_KEY) hidden = readHidden();
    else return;
    for (const l of listeners) l();
  });
}

export function setPetPlace(next: PetPlace): void {
  place = next;
  keep(PLACE_KEY, JSON.stringify(next));
  for (const l of listeners) l();
}

export function usePetPlace(): PetPlace {
  return useSyncExternalStore(subscribe, () => place, () => PET_HOME);
}

/** "Show in chat" in the pet card, for one chat. */
export function setPetShownInChat(channelId: string, shown: boolean): void {
  const next = new Set(hidden);
  if (shown) next.delete(channelId);
  else next.add(channelId);
  hidden = next;
  keep(HIDDEN_KEY, JSON.stringify([...next]));
  for (const l of listeners) l();
}

export function usePetShownInChat(channelId: string): boolean {
  return useSyncExternalStore(subscribe, () => !hidden.has(channelId), () => true);
}
