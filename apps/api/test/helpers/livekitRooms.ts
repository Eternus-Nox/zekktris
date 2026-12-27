/** A LiveKit that only knows who is in which room, and what they may send. */
import { expect, vi } from 'vitest';
import { RoomServiceClient, type ParticipantInfo, type Room } from '../../src/lib/livekit';

export const ALL = ['CAMERA', 'MICROPHONE', 'SCREEN_SHARE', 'SCREEN_SHARE_AUDIO'];

/** Until `vi.restoreAllMocks()`. */
export function livekitRooms() {
  const rooms = new Map<string, Map<string, string[]>>();
  /** Whoever may send something else from now on. */
  const told: string[] = [];
  const sfu = RoomServiceClient.prototype;
  vi.spyOn(sfu, 'removeParticipant').mockImplementation(async (room, person) => {
    if (!rooms.get(room)?.delete(person)) throw new Error('participant does not exist');
  });
  vi.spyOn(sfu, 'listRooms').mockImplementation(async () => [...rooms].flatMap(([name, there]) => (there.size > 0 ? [{ name } as Room] : [])));
  vi.spyOn(sfu, 'listParticipants').mockImplementation(async (room) =>
    [...(rooms.get(room) ?? [])].map(([identity, sources]) => {
      // As LiveKit says it: no sources named means all of them.
      const canPublishSources = sources.length === ALL.length ? [] : sources;
      return { identity, permission: { canPublish: sources.length > 0, canPublishSources } } as ParticipantInfo;
    }),
  );
  vi.spyOn(sfu, 'updateParticipant').mockImplementation(async (room, person, permission) => {
    expect(permission).toMatchObject({ canSubscribe: true, canPublishData: false });
    told.push(person);
    if (!rooms.get(room)?.has(person)) throw new Error('participant does not exist');
    rooms.get(room)!.set(person, permission.canPublish ? [...(permission.canPublishSources ?? ALL)].sort() : []);
  });
  return { rooms, told };
}
