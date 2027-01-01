/** What Parental Controls says about guardians, blocks and requests. */
import {
  ApiError,
  type FamilyAccepted,
  type FamilyChild,
  type FamilyGuardian,
  type FamilyRequest,
  type FamilySummary,
} from '@zekktris/client';

export const REQUESTS_RUN_OUT = 'A request nobody answers runs out after 30 days.';

export function personName(p: { username: string; displayName: string | null }): string {
  return p.displayName || p.username;
}

/** Whoever has a guardian can't take a block back; the server refuses it too. */
export function mayUnblock(supervision: FamilySummary | null): boolean {
  return !supervision || supervision.supervisedBy.length === 0;
}

/** Everyone who waits for my yes, with the child they want to supervise. */
export function guardiansAsking(
  children: FamilyChild[],
): Array<{ child: FamilyChild; asking: FamilyGuardian }> {
  return children.flatMap((child) =>
    (child.askingGuardians ?? []).map((asking) => ({ child, asking })),
  );
}

export function alsoSupervisedBy(child: FamilyChild): string | null {
  const names = (child.guardians ?? []).map(personName);
  return names.length > 0 ? `Also supervised by ${names.join(' and ')}` : null;
}

export function whatAGuardianMayDo(childName: string): string {
  return `A guardian can read ${childName}'s direct messages, set limits, block servers and answer requests.`;
}

/** To the adult who asked for the child, or was asked by them. */
export function waitsForGuardianOf(childName: string): string {
  return `Waiting for a guardian of ${childName} to agree`;
}

/** To the child, whoever of the two asked first. */
export const WAITS_FOR_YOUR_GUARDIAN = "You both agreed. Waiting for your guardian's yes";

/** What an accept brought: the link itself, or only the wait for a guardian. */
export function acceptedNotice(answer: FamilyAccepted, now: string, waiting: string): string {
  return answer.waitsForGuardian ? waiting : now;
}

export function requestText(r: FamilyRequest): string {
  if (r.type === 'friend') return `wants to add ${r.target ? personName(r.target) : 'a friend'}`;
  return `wants to join ${r.guild?.name ? `“${r.guild.name}”` : 'a server'}`;
}

/** The yes was refused because the server or person is blocked for the child. */
export function isBlockedRefusal(e: unknown): boolean {
  return e instanceof ApiError && e.details?.reason === 'blocked';
}
