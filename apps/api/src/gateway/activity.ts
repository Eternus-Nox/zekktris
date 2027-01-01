import type { PresenceActivity } from '@zekktris/shared/events';

/** What is done with a device: it is in use; it is away, on the screen but
 *  untouched for some minutes; or absent, in the background or locked. */
export type Activity = 'active' | 'away' | 'absent';

const ORDER: Activity[] = ['absent', 'away', 'active'];
export const isLess = (a: Activity, than: Activity): boolean =>
  ORDER.indexOf(a) < ORDER.indexOf(than);

/** What a client says (`presence` in IDENTIFY and RESUME, op 3), or null if it
 *  says nothing that makes sense. Apps from before January 2027 don't say
 *  `away`: what they call not active is mostly a phone in a pocket. */
export function activityOf(said: PresenceActivity | undefined): Activity | null {
  if (!said || typeof said !== 'object' || typeof said.active !== 'boolean') return null;
  if (said.active) return 'active';
  return said.away === true ? 'away' : 'absent';
}
