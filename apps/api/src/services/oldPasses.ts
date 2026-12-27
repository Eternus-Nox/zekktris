/**
 * Passes for a room of LiveKit that say more than somebody may by now
 * -------------------------------------------------------------------
 * No pass can be taken back, and LiveKit itself gives another one to whoever
 * comes into a room. Somebody who has left, was put out or may not speak any
 * more could go in again with it, in a changed app, and listen or speak, and
 * nobody would see them there. So it is looked who is in there until it has run
 * out.
 */
import { and, eq, inArray } from 'drizzle-orm';
import { db, schema } from '../db';
import type { RoomServiceClient, TrackSource } from '../lib/livekit';
import { log } from '../log';
import { rightsWhereTheyAre } from './permissions';
import { getEffectiveRestrictions } from './supervision';
import { allowedToSend, asPermission, EVERY_SOURCE, maySend, quietOnes, roomNameForRow, sendsNow, sfuAdmin } from './voice';

/** Somebody's place in a call, or on a stage. */
export type Seat = Pick<schema.VoiceState, 'userId' | 'guildId' | 'channelId'>;

const EVERY_MS = 5_000;
/** LiveKit's are good for ten minutes, and it takes them for another one. Each
 *  time somebody comes in they get a new one. */
const GOOD_FOR_MS = 12 * 60_000;

interface Old extends Seat {
  until: number;
  /** What they were found to send, and may. */
  right: TrackSource[];
}

const all = new Map<string, Old>();
const keyOf = (channelId: bigint, userId: bigint | string) => `${channelId}:${userId}`;

/** For whoever has left these, or may do less there than before. */
export function lookAfter(seats: Seat[]): void {
  if (seats.length === 0 || !sfuAdmin()) return;
  if (all.size === 0) void keepLooking();
  const until = Date.now() + GOOD_FOR_MS;
  for (const { userId, guildId, channelId } of seats) all.set(keyOf(channelId, userId), { userId, guildId, channelId, until, right: [] });
}

/** For all of them together, until there is none left. */
async function keepLooking(): Promise<void> {
  do {
    await new Promise<void>((resolve) => void setTimeout(resolve, EVERY_MS).unref());
    // LiveKit is away: next time.
    await look().catch(() => undefined);
    for (const [key, old] of all) if (old.until <= Date.now()) all.delete(key);
  } while (all.size > 0);
}

async function look(): Promise<void> {
  const svc = sfuAdmin();
  if (!svc) return;
  const watched = new Map([...all.values()].map((old) => [roomNameForRow(old), old]));
  for (const { name } of await svc.listRooms()) {
    const { channelId } = watched.get(name) ?? {};
    // LiveKit or the database is away: next time.
    if (channelId !== undefined) await lookInto(svc, name, channelId).catch(() => undefined);
  }
}

/** Tells LiveKit about those who shouldn't be there, or send what they may not. */
async function lookInto(svc: RoomServiceClient, room: string, channelId: bigint): Promise<void> {
  const there = (await svc.listParticipants(room)).flatMap((person) => {
    const old = all.get(keyOf(channelId, person.identity));
    return old ? [{ old, sends: sendsNow(person) }] : [];
  });
  if (there.length === 0) return;
  const seats = await seatsOf(channelId, there.map(({ old }) => old.userId));
  for (const { old, sends } of there) {
    const { userId } = old;
    const seat = seats.find((one) => one.userId === userId);
    const only = (sources: TrackSource[]) => sends.every((source) => sources.includes(source));
    if (seat && only(old.right)) continue;
    const may = seat && (await maySend(userId, await seat.sources(), await getEffectiveRestrictions(userId)));
    const fine = may !== undefined && only(may);
    // Unless they have left again meanwhile, or lost something.
    if (all.get(keyOf(channelId, userId)) === old) {
      // If they may send everything no pass can say more.
      if (may?.length === EVERY_SOURCE.length) all.delete(keyOf(channelId, userId));
      else all.set(keyOf(channelId, userId), { ...old, right: may ?? [], until: fine ? old.until : Date.now() + GOOD_FOR_MS });
    }
    if (fine) continue;
    log.info('somebody in a call with an old pass', { userId: `${userId}`, channelId: `${channelId}`, hasSeat: may !== undefined });
    const telling = may
      ? svc.updateParticipant(room, `${userId}`, { canSubscribe: true, canPublishData: false, ...asPermission(may) })
      : svc.removeParticipant(room, `${userId}`);
    // An error if they have just left.
    await telling.catch(() => undefined);
  }
}

/** Who of these has a seat there, and what goes with it. */
async function seatsOf(channelId: bigint, people: bigint[]): Promise<Array<{ userId: bigint; sources: () => Promise<TrackSource[]> }>> {
  const { voiceStates, stageParticipants } = schema;
  const calls = await db.select().from(voiceStates).where(and(eq(voiceStates.channelId, channelId), inArray(voiceStates.userId, people)));
  const stages = await db
    .select()
    .from(stageParticipants)
    .where(and(eq(stageParticipants.channelId, channelId), inArray(stageParticipants.userId, people)));
  return [
    ...calls.map(({ userId, guildId }) => ({
      userId,
      sources: async () => {
        if (guildId === null) return EVERY_SOURCE;
        const [there] = await rightsWhereTheyAre(guildId, [{ userId, channelId }]);
        return allowedToSend(there!.perms, (await quietOnes([channelId])).has(channelId));
      },
    })),
    ...stages.map(({ userId, isSpeaker }) => ({ userId, sources: async () => (isSpeaker ? EVERY_SOURCE : []) })),
  ];
}
