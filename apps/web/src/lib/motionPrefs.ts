/**
 * What may move by itself on this device (Settings > Appearance > Animations):
 * the emoji of a poke that rises through the chat, the Zekk Pet, and the fog
 * over hidden words. Nobody has chosen yet: on, unless the system asks for
 * less motion. The same keys and values as on the phones.
 */
import { useSyncExternalStore } from 'react';

const KEYS = { pokes: 'zk.motion.pokes', pet: 'zk.motion.pet', fog: 'zk.motion.fog' } as const;
export type MotionPref = keyof typeof KEYS;
const PREFS = Object.keys(KEYS) as MotionPref[];

const lessMotion = typeof matchMedia === 'undefined' ? null : matchMedia('(prefers-reduced-motion: reduce)');
const listeners = new Set<() => void>();

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** On or off: what was chosen, otherwise what the system asks for. */
export function motionOn(kept: string | null, systemWantsLess: boolean): boolean {
  return kept === 'on' || (kept !== 'off' && !systemWantsLess);
}

const now = {
  pokes: motionOn(read(KEYS.pokes), lessMotion?.matches ?? false),
  pet: motionOn(read(KEYS.pet), lessMotion?.matches ?? false),
  fog: motionOn(read(KEYS.fog), lessMotion?.matches ?? false),
};

function refresh(): void {
  for (const which of PREFS) {
    now[which] = motionOn(read(KEYS[which]), lessMotion?.matches ?? false);
  }
  for (const l of listeners) l();
}

lessMotion?.addEventListener('change', refresh);
// Switched in another tab.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (PREFS.some((which) => e.key === KEYS[which])) refresh();
  });
}

export function setMotion(which: MotionPref, on: boolean): void {
  now[which] = on;
  try {
    localStorage.setItem(KEYS[which], on ? 'on' : 'off');
  } catch {
    /* no storage: until the page is loaded again */
  }
  for (const l of listeners) l();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useMotion(which: MotionPref): boolean {
  return useSyncExternalStore(
    subscribe,
    () => now[which],
    () => true,
  );
}
