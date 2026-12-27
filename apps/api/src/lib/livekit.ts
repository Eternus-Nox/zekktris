/**
 * LiveKit's tokens, and the API of its server
 * -------------------------------------------
 * A token is a JWT signed with the secret that we share with LiveKit. Its
 * `video` claim says what the holder may do (auth/grants.go in
 * github.com/livekit/protocol).
 *
 * The API is Twirp: one POST for each call, JSON both ways
 * (twitchtv.github.io/twirp/docs/spec_v7.html). The messages are those of
 * livekit_room.proto and livekit_models.proto in the same repository, written
 * by the rules of protobuf.dev/programming-guides/json: enums are names,
 * 64-bit numbers are strings, and what is zero or empty may be missing.
 *
 * Here are the five calls this app makes. Left out on purpose:
 *  - Protobuf's binary form. LiveKit answers in the form it is asked in.
 *  - The fields nobody here reads. Some must not get any further anyway: a
 *    room's TURN password, the region a person connects from.
 */
import { nowSeconds, signHs256 } from './jwt';

/** LiveKit's names. Its tokens want them in small letters. */
export const TrackSource = {
  CAMERA: 'CAMERA',
  MICROPHONE: 'MICROPHONE',
  SCREEN_SHARE: 'SCREEN_SHARE',
  SCREEN_SHARE_AUDIO: 'SCREEN_SHARE_AUDIO',
} as const;
export type TrackSource = keyof typeof TrackSource;

interface ParticipantPermission {
  canPublish: boolean;
  canSubscribe: boolean;
  canPublishData: boolean;
  /** Nothing but these. Left out: anything. */
  canPublishSources?: TrackSource[];
}

interface VideoGrant extends Partial<ParticipantPermission> {
  /** To connect to `room`. */
  roomJoin?: boolean;
  /** To control `room`. */
  roomAdmin?: boolean;
  roomList?: boolean;
  room?: string;
}

/** LiveKit can't tell an empty list from none. */
function refuseEmptyList({ canPublishSources }: Partial<ParticipantPermission>): void {
  if (canPublishSources?.length === 0) {
    throw new Error('an empty canPublishSources would allow every source');
  }
}

export function accessToken(
  apiKey: string,
  apiSecret: string,
  grant: {
    /** Who it is for. Needed to join a room. */
    identity?: string;
    /** What the others in the room see about them. */
    name?: string;
    metadata?: string;
    ttlSeconds: number;
    video: VideoGrant;
  },
): string {
  const { identity, name, metadata, ttlSeconds, video } = grant;
  if (!apiKey || !apiSecret) throw new Error('LiveKit key or secret missing');
  if (video.roomJoin && !identity) throw new Error('joining a room takes an identity');
  refuseEmptyList(video);
  const canPublishSources = video.canPublishSources?.map((source) => source.toLowerCase());
  const nbf = nowSeconds();
  return signHs256(
    {
      name,
      metadata,
      video: { ...video, canPublishSources },
      iss: apiKey,
      sub: identity,
      nbf,
      exp: nbf + ttlSeconds,
    },
    apiSecret,
  );
}

/** LiveKit, or something in front of it, answered with an error. */
export class TwirpError extends Error {
  /** Of the HTTP answer. */
  readonly status: number;
  /** Twirp's word for it, such as not_found. Missing if LiveKit's API isn't
  what answered. */
  readonly code?: string;

  constructor(
    message: string,
    status: number,
    code?: string,
  ) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface Room {
  name: string;
  numParticipants: number;
  numPublishers: number;
  activeRecording: boolean;
  /** Seconds since 1970. */
  creationTime: bigint;
  creationTimeMs: bigint;
}

// The enums below are strings and not a choice of names, because a newer
// LiveKit may know more of them than we do.

export interface TrackInfo {
  /** AUDIO, VIDEO, DATA */
  type: string;
  /** A TrackSource, or UNKNOWN */
  source: string;
  muted: boolean;
  /** NONE, GCM, CUSTOM */
  encryption: string;
  /** 0 if the publisher didn't say. */
  width: number;
  height: number;
}

export interface ParticipantInfo {
  identity: string;
  /** JOINING, JOINED, ACTIVE, DISCONNECTED */
  state: string;
  /** STANDARD, INGRESS, EGRESS, SIP, AGENT, CONNECTOR, BRIDGE */
  kind: string;
  isPublisher: boolean;
  /** Seconds since 1970. */
  joinedAt: bigint;
  joinedAtMs: bigint;
  tracks: TrackInfo[];
  /** Null if the answer doesn't say. Without sources: from anywhere. */
  permission: { canPublish: boolean; canPublishSources: string[] } | null;
}

// ── Reading the answers ─────────────────────────────────────────────────────

type Message = Record<string, unknown>;

const isMessage = (value: unknown): value is Message =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const camelCase = (name: string): string =>
  name.replace(/_(.)/g, (_, letter: string) => letter.toUpperCase());

/** `zero` is the value of a field that is missing. LiveKit writes the names of
    the .proto files (joined_at). The JSON rules have others (joinedAt), and
    want a reader to take both. */
function read<T>(
  message: Message,
  field: string,
  zero: T,
  convert: (value: unknown) => T | undefined,
): T {
  const value = message[field] ?? message[camelCase(field)] ?? null;
  if (value === null) return zero;
  const result = convert(value);
  if (result === undefined) throw new Error(`LiveKit sent an unreadable ${field}`);
  return result;
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined;
const flag = (value: unknown): boolean | undefined =>
  typeof value === 'boolean' ? value : undefined;
const uint32 = (value: unknown): number | undefined =>
  typeof value === 'number' && value >>> 0 === value ? value : undefined;
const int64 = (value: unknown): bigint | undefined =>
  typeof value === 'string' && /^-?\d{1,19}$/.test(value) ? BigInt(value) : undefined;
/** The name of an enum's value, or the number of one the server can't name. */
const enumName = (value: unknown): string | undefined =>
  Number.isInteger(value) ? String(value) : text(value);
const enumNames = (value: unknown): string[] | undefined => {
  const names = Array.isArray(value) ? value.map(enumName) : [undefined];
  return names.every((name) => name !== undefined) ? names : undefined;
};
const messages = (value: unknown): Message[] | undefined =>
  Array.isArray(value) && value.every(isMessage) ? value : undefined;

const toRoom = (m: Message): Room => ({
  name: read(m, 'name', '', text),
  numParticipants: read(m, 'num_participants', 0, uint32),
  numPublishers: read(m, 'num_publishers', 0, uint32),
  activeRecording: read(m, 'active_recording', false, flag),
  creationTime: read(m, 'creation_time', 0n, int64),
  creationTimeMs: read(m, 'creation_time_ms', 0n, int64),
});

const toTrack = (m: Message): TrackInfo => ({
  type: read(m, 'type', 'AUDIO', enumName),
  source: read(m, 'source', 'UNKNOWN', enumName),
  muted: read(m, 'muted', false, flag),
  encryption: read(m, 'encryption', 'NONE', enumName),
  width: read(m, 'width', 0, uint32),
  height: read(m, 'height', 0, uint32),
});

const toPermission = (value: unknown): ParticipantInfo['permission'] | undefined =>
  isMessage(value)
    ? { canPublish: read(value, 'can_publish', false, flag), canPublishSources: read(value, 'can_publish_sources', [], enumNames) }
    : undefined;

const toParticipant = (m: Message): ParticipantInfo => ({
  identity: read(m, 'identity', '', text),
  state: read(m, 'state', 'JOINING', enumName),
  kind: read(m, 'kind', 'STANDARD', enumName),
  isPublisher: read(m, 'is_publisher', false, flag),
  joinedAt: read(m, 'joined_at', 0n, int64),
  joinedAtMs: read(m, 'joined_at_ms', 0n, int64),
  tracks: read(m, 'tracks', [], messages).map(toTrack),
  permission: read(m, 'permission', null, toPermission),
});

// ── The calls ───────────────────────────────────────────────────────────────

/** Room for 20,000 calls, or 4,000 people in one with everything switched on. */
const MAX_ANSWER_BYTES = 16 * 1024 * 1024;

async function readBody(res: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_ANSWER_BYTES) throw new Error('LiveKit sent more than 16 MB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** undefined if it isn't one. */
function parseMessage(body: string): Message | undefined {
  try {
    const value: unknown = JSON.parse(body);
    return isMessage(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** An error of Twirp's is JSON. Plain text comes from LiveKit when it refuses
    a token, and from a proxy when it can't reach LiveKit. */
function toError(status: number, body: string, token: string): TwirpError {
  const { msg, code } = parseMessage(body) ?? { msg: body };
  // LiveKit quotes the token it refuses, and callers log what we say here.
  const why = (text(msg) ?? '').replaceAll(token, '<token>').trim().slice(0, 200);
  return new TwirpError(why || `HTTP ${status}`, status, text(code));
}

export class RoomServiceClient {
  /** ws:// and wss:// will do as well: the address the clients connect to. */
  private readonly url: string;
  private readonly apiKey: string;
  private readonly apiSecret: string;
  /** For a whole call, from connecting to the end of the answer. */
  private readonly options: { timeoutMs: number };

  constructor(
    url: string,
    apiKey: string,
    apiSecret: string,
    options: { timeoutMs: number },
  ) {
    this.url = url;
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.options = options;
  }

  async listRooms(): Promise<Room[]> {
    return read(await this.call('ListRooms', {}), 'rooms', [], messages).map(toRoom);
  }

  async listParticipants(room: string): Promise<ParticipantInfo[]> {
    const answer = await this.call('ListParticipants', { room });
    return read(answer, 'participants', [], messages).map(toParticipant);
  }

  /** Throws not_found if they aren't in the room, or there is no such room. */
  async getParticipant(room: string, identity: string): Promise<ParticipantInfo> {
    return toParticipant(await this.call('GetParticipant', { room, identity }));
  }

  async removeParticipant(room: string, identity: string): Promise<void> {
    await this.call('RemoveParticipant', { room, identity });
  }

  /** From now on `permission` is all they may do. */
  async updateParticipant(
    room: string,
    identity: string,
    permission: ParticipantPermission,
  ): Promise<void> {
    refuseEmptyList(permission);
    await this.call('UpdateParticipant', { room, identity, permission });
  }

  private async call(method: string, request: { room?: string } & Message): Promise<Message> {
    const { room } = request;
    const token = accessToken(this.apiKey, this.apiSecret, {
      ttlSeconds: 10 * 60,
      video: room === undefined ? { roomList: true } : { roomAdmin: true, room },
    });
    const url = new URL(`/twirp/livekit.RoomService/${method}`, this.url.replace(/^ws/i, 'http'));
    // fetch refuses them too, but with the whole address in the error.
    if (url.username || url.password) {
      throw new Error("LiveKit's address must not contain a user name or password");
    }
    const res = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(this.options.timeoutMs),
    });
    // Without its text an error still has a status, and that is what counts.
    if (!res.ok) throw toError(res.status, await readBody(res).catch(() => ''), token);
    const answer = parseMessage(await readBody(res));
    if (!answer) throw new Error("what answered there isn't LiveKit's API");
    return answer;
  }
}
