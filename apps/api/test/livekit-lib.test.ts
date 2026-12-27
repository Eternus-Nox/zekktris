/**
 * src/lib/livekit.ts, against a local server that answers like LiveKit's.
 *
 * The claims, the paths and the messages are those of livekit-server-sdk
 * 2.15.2, which it replaced. (That left out what is false; to LiveKit it is the
 * same.) So is what is read from ROOM and PERSON. These are written as LiveKit
 * writes them: the names of the .proto files, null for a message that isn't
 * there.
 */
import { webcrypto } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../src/env';
import { accessToken, RoomServiceClient, TrackSource, TwirpError } from '../src/lib/livekit';
import { closeDb, probeDb } from './db-available';
import { decodeJwt } from './helpers/jwt';

const KEY = 'APIkey';
const SECRET = 'a-secret-of-more-than-32-characters-long';

// ── Tokens ──────────────────────────────────────────────────────────────────

describe('accessToken', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 22, 12, 0, 0, 999) });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The signature, checked by something that isn't ours. */
  async function isSignedWith(token: string, secret: string): Promise<boolean> {
    const [header, payload, signature] = token.split('.');
    const algorithm = { name: 'HMAC', hash: 'SHA-256' };
    const raw = new TextEncoder().encode(secret);
    const key = await webcrypto.subtle.importKey('raw', raw, algorithm, false, ['verify']);
    const data = new TextEncoder().encode(`${header}.${payload}`);
    return webcrypto.subtle.verify('HMAC', key, Buffer.from(signature!, 'base64url'), data);
  }

  const inACall = { roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: false };
  const recorded = [
    {
      what: 'someone in a voice channel',
      grant: { identity: '7', ttlSeconds: 300, video: { ...inACall, room: 'g42-c99' } },
      claims: {
        video: { ...inACall, room: 'g42-c99' },
        iss: 'APIkey',
        exp: 1797941100,
        nbf: 1797940800,
        sub: '7',
      },
    },
    {
      what: 'someone who may publish only some sources',
      grant: {
        identity: '7',
        ttlSeconds: 300,
        video: {
          ...inACall,
          room: 'dm-c99',
          canPublishSources: [
            TrackSource.MICROPHONE,
            TrackSource.CAMERA,
            TrackSource.SCREEN_SHARE,
            TrackSource.SCREEN_SHARE_AUDIO,
          ],
        },
      },
      claims: {
        video: {
          ...inACall,
          room: 'dm-c99',
          canPublishSources: ['microphone', 'camera', 'screen_share', 'screen_share_audio'],
        },
        iss: 'APIkey',
        exp: 1797941100,
        nbf: 1797940800,
        sub: '7',
      },
    },
    {
      what: 'someone with a name and metadata',
      grant: {
        identity: '7',
        name: 'Zoë "Z" 😀',
        metadata: '{"a":1}',
        ttlSeconds: 60,
        video: { roomJoin: true, room: 'g42-c99' },
      },
      claims: {
        metadata: '{"a":1}',
        name: 'Zoë "Z" 😀',
        video: { roomJoin: true, room: 'g42-c99' },
        iss: 'APIkey',
        exp: 1797940860,
        nbf: 1797940800,
        sub: '7',
      },
    },
  ];
  for (const { what, grant, claims } of recorded) {
    it(`has the claims of the SDK's: ${what}`, async () => {
      const token = accessToken(KEY, SECRET, grant);
      expect(decodeJwt(token)).toEqual(claims);
      const header = Buffer.from(token.split('.')[0]!, 'base64url').toString();
      expect(JSON.parse(header)).toEqual({ alg: 'HS256', typ: 'JWT' });
      expect(await isSignedWith(token, SECRET)).toBe(true);
      expect(await isSignedWith(token, `${SECRET}!`)).toBe(false);
    });
  }

  it('is refused where it would be useless, or worth more than it says', () => {
    const video = { roomJoin: true, room: 'g1-c2' };
    expect(() => accessToken('', SECRET, { identity: '7', ttlSeconds: 60, video })).toThrow();
    // Anyone could sign with an empty secret.
    expect(() => accessToken(KEY, '', { identity: '7', ttlSeconds: 60, video })).toThrow();
    expect(() => accessToken(KEY, SECRET, { ttlSeconds: 60, video })).toThrow(/identity/);
    // LiveKit reads an empty list as none, and allows everything.
    const none = { ...video, canPublishSources: [] };
    expect(() => accessToken(KEY, SECRET, { identity: '7', ttlSeconds: 60, video: none })).toThrow(
      /every source/,
    );
  });
});

// ── A server ────────────────────────────────────────────────────────────────

interface Asked {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}
let asked: Asked[] = [];
let answer: (res: ServerResponse, request: Asked) => void;
const server = createServer((req, res) => {
  let body = '';
  req.setEncoding('utf8').on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    const request = { method: req.method!, url: req.url!, headers: req.headers, body };
    asked.push(request);
    answer(res, request);
  });
});
let url = '';

const say =
  (status: number, body: string, type = 'application/json') =>
  (res: ServerResponse): void => {
    res.writeHead(status, { 'content-type': type }).end(body);
  };
const sayJson = (body: unknown) => say(200, JSON.stringify(body));

beforeAll(async () => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(() => {
  asked = [];
  answer = sayJson({});
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  await closeDb();
});

const client = (address = url, timeoutMs = 5000) =>
  new RoomServiceClient(address, KEY, SECRET, { timeoutMs });
const failure = (call: Promise<unknown>): Promise<Error> =>
  call.then(
    () => Promise.reject(new Error('it worked')),
    (err: Error) => err,
  );

// ── What goes out ───────────────────────────────────────────────────────────

describe('the calls', () => {
  const inRoom = { roomAdmin: true, room: 'g1-c2' };
  const speaker = { canPublish: true, canSubscribe: true, canPublishData: false };
  const calls = [
    {
      name: 'ListRooms',
      call: () => client().listRooms(),
      sends: {},
      video: { roomList: true },
    },
    {
      name: 'ListParticipants',
      call: () => client().listParticipants('g1-c2'),
      sends: { room: 'g1-c2' },
      video: inRoom,
    },
    {
      name: 'GetParticipant',
      call: () => client().getParticipant('g1-c2', '3'),
      sends: { room: 'g1-c2', identity: '3' },
      video: inRoom,
    },
    {
      name: 'RemoveParticipant',
      call: () => client().removeParticipant('g1-c2', '3'),
      sends: { room: 'g1-c2', identity: '3' },
      video: inRoom,
    },
    {
      name: 'UpdateParticipant',
      call: () => client().updateParticipant('g1-c2', '3', speaker),
      sends: { room: 'g1-c2', identity: '3', permission: speaker },
      video: inRoom,
    },
    {
      name: 'UpdateParticipant',
      call: () =>
        client().updateParticipant('g1-c2', '3', {
          ...speaker,
          canPublishSources: [TrackSource.MICROPHONE, TrackSource.SCREEN_SHARE_AUDIO],
        }),
      sends: {
        room: 'g1-c2',
        identity: '3',
        permission: { ...speaker, canPublishSources: ['MICROPHONE', 'SCREEN_SHARE_AUDIO'] },
      },
      video: inRoom,
    },
  ];
  for (const { name, call, sends, video } of calls) {
    it(`${name} ${JSON.stringify(sends)}`, async () => {
      await call();
      expect(asked).toHaveLength(1);
      const { method, url: path, headers, body } = asked[0]!;
      expect([method, path]).toEqual(['POST', `/twirp/livekit.RoomService/${name}`]);
      expect(headers['content-type']).toBe('application/json');
      expect(JSON.parse(body)).toEqual(sends);
      expect(headers.authorization).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
      const claims = decodeJwt(headers.authorization!.slice('Bearer '.length));
      expect(claims).toEqual({
        video,
        iss: 'APIkey',
        nbf: expect.any(Number),
        exp: claims.nbf + 600,
      });
    });
  }

  it('an empty list of sources goes nowhere: to LiveKit it means all of them', async () => {
    const nothing = { ...speaker, canPublishSources: [] };
    await expect(client().updateParticipant('g1-c2', '3', nothing)).rejects.toThrow(/every source/);
    expect(asked).toEqual([]);
  });

  it('takes the address the clients use, and no path in it', async () => {
    await client(url.replace('http:', 'ws:')).listRooms();
    await client(`${url}/livekit/?a=b`).listRooms();
    expect(asked.map((a) => a.url)).toEqual(Array(2).fill('/twirp/livekit.RoomService/ListRooms'));
    // Not that it asks for wss: in the clear.
    const err = await failure(client(url.replace('http:', 'wss:')).listRooms());
    expect(err.message).toBe('fetch failed');
    expect(asked).toHaveLength(2);
  });

  it('a password in the address is in no request and no error', async () => {
    const err = await failure(client(url.replace('//', '//someone:pa55word@')).listRooms());
    expect(err.message).toMatch(/user name or password/);
    expect(`${err.stack}${JSON.stringify(err)}`).not.toMatch(/pa55word|someone/);
    expect(asked).toEqual([]);
  });
});

// ── What comes back ─────────────────────────────────────────────────────────

const ROOM = {
  sid: 'RM_1',
  name: 'g42-c99',
  empty_timeout: 300,
  departure_timeout: 20,
  max_participants: 0,
  creation_time: '1766410000',
  creation_time_ms: '1766410000123',
  turn_password: 'turn-secret',
  enabled_codecs: ['audio/opus', 'audio/red', 'audio/PCMU', 'audio/PCMA']
    .concat(['VP8', 'H264', 'VP9', 'AV1', 'H265', 'rtx'].map((name) => `video/${name}`))
    .map((mime) => ({ mime, fmtp_line: '' })),
  metadata: '',
  num_participants: 3,
  num_publishers: 2,
  active_recording: true,
  version: { unix_micro: '1766410000123456', ticks: 0 },
};
const TRACK = {
  sid: 'TR_1',
  type: 'AUDIO',
  name: 'FaceTime HD Camera',
  muted: false,
  width: 0,
  height: 0,
  simulcast: false,
  source: 'MICROPHONE',
  layers: [],
  mime_type: 'audio/red',
  encryption: 'GCM',
  version: null,
  audio_features: [],
};
const PERSON = {
  sid: 'PA_1',
  identity: '7',
  state: 'ACTIVE',
  tracks: [
    TRACK,
    {
      ...TRACK,
      type: 'VIDEO',
      source: 'CAMERA',
      muted: true,
      encryption: 'NONE',
      width: 1280,
      height: 720,
    },
  ],
  metadata: '',
  joined_at: '1766410000',
  joined_at_ms: '1766410000123',
  name: 'Zoë',
  version: 0,
  permission: { can_subscribe: true, can_publish: true, can_publish_sources: [] },
  region: 'eu-west',
  is_publisher: true,
  kind: 'STANDARD',
  attributes: { some_key: 'v' },
  disconnect_reason: 'UNKNOWN_REASON',
  client_protocol: 0,
};
const AGENT = { ...PERSON, identity: 'agent-x', state: 'JOINING', kind: 'AGENT', permission: null };

const PERSON_READ = {
  identity: '7',
  state: 'ACTIVE',
  kind: 'STANDARD',
  isPublisher: true,
  joinedAt: 1766410000n,
  joinedAtMs: 1766410000123n,
  tracks: [
    { type: 'AUDIO', source: 'MICROPHONE', muted: false, encryption: 'GCM', width: 0, height: 0 },
    { type: 'VIDEO', source: 'CAMERA', muted: true, encryption: 'NONE', width: 1280, height: 720 },
  ],
  permission: { canPublish: true, canPublishSources: [] },
};
const ROOM_READ = {
  name: 'g42-c99',
  numParticipants: 3,
  numPublishers: 2,
  activeRecording: true,
  creationTime: 1766410000n,
  creationTimeMs: 1766410000123n,
};

describe('the answers', () => {
  it('rooms and people as LiveKit writes them, and no more of them than is used', async () => {
    // toEqual names every field there may be: no TURN password, no region.
    answer = sayJson({ rooms: [ROOM] });
    expect(await client().listRooms()).toEqual([ROOM_READ]);
    answer = sayJson({ participants: [PERSON, AGENT] });
    expect(await client().listParticipants('g42-c99')).toEqual([
      PERSON_READ,
      { ...PERSON_READ, identity: 'agent-x', state: 'JOINING', kind: 'AGENT', permission: null },
    ]);
    answer = sayJson(PERSON);
    expect(await client().getParticipant('g42-c99', '7')).toEqual(PERSON_READ);
  });

  it('the names of the JSON rules, and nothing that is zero', async () => {
    answer = sayJson({
      rooms: [
        {
          name: 'g42-c99',
          numParticipants: 3,
          numPublishers: 2,
          activeRecording: true,
          creationTime: '1766410000',
          creationTimeMs: '1766410000123',
        },
        {},
      ],
    });
    expect(await client().listRooms()).toEqual([
      ROOM_READ,
      {
        name: '',
        numParticipants: 0,
        numPublishers: 0,
        activeRecording: false,
        creationTime: 0n,
        creationTimeMs: 0n,
      },
    ]);
    answer = sayJson({ isPublisher: true, joinedAt: '5', joinedAtMs: '-6', tracks: [{}] });
    expect(await client().getParticipant('g42-c99', '7')).toEqual({
      identity: '',
      state: 'JOINING',
      kind: 'STANDARD',
      isPublisher: true,
      joinedAt: 5n,
      joinedAtMs: -6n,
      tracks: [
        { type: 'AUDIO', source: 'UNKNOWN', muted: false, encryption: 'NONE', width: 0, height: 0 },
      ],
      permission: null,
    });
    // What someone may send, from which sources.
    for (const [permission, read] of [
      [{}, { canPublish: false, canPublishSources: [] }],
      [{ canPublish: true, canPublishSources: ['MICROPHONE', 7] }, { canPublish: true, canPublishSources: ['MICROPHONE', '7'] }],
    ]) {
      answer = sayJson({ permission });
      expect((await client().getParticipant('g42-c99', '7')).permission).toEqual(read);
    }
    for (const none of [{}, { rooms: [] }, { rooms: null }]) {
      answer = sayJson(none);
      expect(await client().listRooms()).toEqual([]);
    }
  });

  it('64-bit numbers to the last digit', async () => {
    answer = sayJson({ joined_at_ms: '9007199254740993' });
    expect((await client().getParticipant('r', '7')).joinedAtMs).toBe(9007199254740993n);
  });

  it('what a newer LiveKit adds is there by its name, or by its number', async () => {
    answer = sayJson({
      ...PERSON,
      hologram: { depth: 3 },
      kind: 'ROBOT',
      state: 9,
      tracks: [{ ...TRACK, type: 'SMELL', source: 'WINDOW', encryption: 'ROT13' }],
    });
    expect(await client().getParticipant('r', '7')).toMatchObject({
      kind: 'ROBOT',
      state: '9',
      tracks: [{ type: 'SMELL', source: 'WINDOW', encryption: 'ROT13' }],
    });
  });

  it('and nothing else', async () => {
    const wrong: Array<[object, string]> = [
      [{ num_participants: '3' }, 'num_participants'],
      [{ num_participants: -1 }, 'num_participants'],
      [{ num_participants: 1.5 }, 'num_participants'],
      [{ num_participants: 4294967296 }, 'num_participants'],
      [{ numPublishers: true }, 'num_publishers'],
      [{ name: 5 }, 'name'],
      [{ active_recording: 'false' }, 'active_recording'],
      [{ active_recording: 0 }, 'active_recording'],
      [{ creation_time: 1766410000 }, 'creation_time'],
      [{ creation_time: '' }, 'creation_time'],
      [{ creation_time_ms: '0x10' }, 'creation_time_ms'],
      [{ creation_time_ms: ' 5' }, 'creation_time_ms'],
      [{ creation_time_ms: '1'.repeat(20) }, 'creation_time_ms'],
    ];
    for (const [room, field] of wrong) {
      answer = sayJson({ rooms: [ROOM, room] });
      const err = await failure(client().listRooms());
      expect([room, err.message]).toEqual([room, `LiveKit sent an unreadable ${field}`]);
    }
    const lists: Array<[object, string]> = [
      [{ participants: {} }, 'participants'],
      [{ participants: [null] }, 'participants'],
      [{ participants: [[]] }, 'participants'],
      [{ participants: ['7'] }, 'participants'],
      [{ participants: [{ tracks: 'none' }] }, 'tracks'],
      [{ participants: [{ tracks: [{ width: -1 }] }] }, 'width'],
      [{ participants: [{ tracks: [{ muted: null, source: [] }] }] }, 'source'],
      [{ participants: [{ state: 1.5 }] }, 'state'],
      [{ participants: [{ kind: {} }] }, 'kind'],
      [{ participants: [{ permission: 'all' }] }, 'permission'],
      [{ participants: [{ permission: { can_publish: 1 } }] }, 'can_publish'],
      [{ participants: [{ permission: { can_publish_sources: 'MICROPHONE' } }] }, 'can_publish_sources'],
      [{ participants: [{ permission: { can_publish_sources: [null] } }] }, 'can_publish_sources'],
    ];
    for (const [body, field] of lists) {
      answer = sayJson(body);
      const err = await failure(client().listParticipants('r'));
      expect([body, err.message]).toEqual([body, `LiveKit sent an unreadable ${field}`]);
    }
  });

  it('something that answers 200 and is not LiveKit', async () => {
    for (const body of ['<!doctype html><title>Hi</title>', '', 'null', '[]', '"ok"', '{"a":']) {
      answer = say(200, body);
      // Also where nobody looks at the answer: it doesn't mean they are out.
      for (const call of [client().listRooms(), client().removeParticipant('r', '7')]) {
        const err = await failure(call);
        expect([body, err.message]).toEqual([body, "what answered there isn't LiveKit's API"]);
        expect(err).not.toBeInstanceOf(TwirpError);
      }
    }
  });
});

// ── What goes wrong ─────────────────────────────────────────────────────────

describe('the errors', () => {
  it("are LiveKit's words and code", async () => {
    answer = say(404, '{"code":"not_found","msg":"participant does not exist","meta":{"a":"b"}}');
    const err = await failure(client().getParticipant('g1-c2', '7'));
    expect(err).toBeInstanceOf(TwirpError);
    expect(err).toMatchObject({
      status: 404,
      code: 'not_found',
      message: 'participant does not exist',
    });
  });

  it('or those of whatever else answers, cut short', async () => {
    const other: Array<[number, string, string]> = [
      [404, '404 page not found\n', '404 page not found'],
      [502, `<html>${'x'.repeat(100_000)}`, `<html>${'x'.repeat(194)}`],
      [502, '', 'HTTP 502'],
      [500, '{"error":"x"}', 'HTTP 500'],
      [500, '{"code":5,"msg":{}}', 'HTTP 500'],
    ];
    for (const [status, body, message] of other) {
      answer = say(status, body);
      const err = (await failure(client().listRooms())) as TwirpError;
      expect([err.status, err.code, err.message]).toEqual([status, undefined, message]);
    }
  });

  it('never quote the token, though LiveKit does', async () => {
    let token = '';
    answer = (res, request) => {
      token = request.headers.authorization!.slice('Bearer '.length);
      say(401, `invalid token: ${token}, error: token is expired (exp)`, 'text/plain')(res);
    };
    const err = (await failure(client().removeParticipant('g1-c2', '7'))) as TwirpError;
    expect(err).toMatchObject({
      status: 401,
      message: 'invalid token: <token>, error: token is expired (exp)',
    });
    for (const part of token.split('.')) expect(err.stack).not.toContain(part);
  });

  it('nobody there: the reason is where the diagnostic looks for it', async () => {
    const closed = createServer();
    await new Promise<void>((done) => closed.listen(0, '127.0.0.1', done));
    const { port } = closed.address() as AddressInfo;
    await new Promise((done) => closed.close(done));
    const err = await failure(client(`http://127.0.0.1:${port}`).listRooms());
    expect(err.cause).toMatchObject({ code: 'ECONNREFUSED' });
  });
});

describe('the limits', () => {
  /** How long a call takes that has 250 ms. */
  async function timed(call: Promise<unknown>): Promise<Error> {
    const start = performance.now();
    const err = await failure(call);
    const took = performance.now() - start;
    expect(took).toBeGreaterThan(200);
    expect(took).toBeLessThan(2000);
    return err;
  }

  it('time is up when nothing comes, when the rest does not, and when it trickles', async () => {
    answer = () => {};
    expect((await timed(client(url, 250).listRooms())).name).toBe('TimeoutError');
    answer = (res) => void res.writeHead(200).write('{"rooms":[');
    expect((await timed(client(url, 250).listRooms())).name).toBe('TimeoutError');
    answer = (res) => {
      res.writeHead(200);
      const drip = setInterval(() => res.write(' '), 20);
      res.on('close', () => clearInterval(drip));
    };
    expect((await timed(client(url, 250).listRooms())).name).toBe('TimeoutError');
  });

  it('an error is that error, even if its text never ends', async () => {
    answer = (res) => void res.writeHead(503).write('drain');
    expect(await timed(client(url, 250).listRooms())).toMatchObject({
      status: 503,
      message: 'HTTP 503',
    });
  });

  it('20,000 rooms are read', async () => {
    answer = sayJson({ rooms: Array(20_000).fill(ROOM) });
    expect(await client().listRooms()).toHaveLength(20_000);
  });

  it('more than 16 MB are not, counted after unpacking', async () => {
    const packed = gzipSync(`{${' '.repeat(17 * 1024 * 1024)}}`);
    answer = (res) => void res.writeHead(200, { 'content-encoding': 'gzip' }).end(packed);
    expect((await failure(client().listRooms())).message).toBe('LiveKit sent more than 16 MB');
  });

  it('and one that never ends is hung up on', async () => {
    const chunk = Buffer.alloc(1024 * 1024, ' ');
    let sent = 0;
    const hungUp = new Promise<void>((done) => {
      answer = (res) => {
        res.writeHead(200).on('close', done);
        const more = (): void => {
          while (!res.destroyed && res.write(chunk)) sent++;
        };
        res.on('drain', more);
        more();
      };
    });
    expect((await failure(client().listRooms())).message).toBe('LiveKit sent more than 16 MB');
    await hungUp;
    expect(sent).toBeLessThan(64);
  });
});

// ── Where the app uses it ───────────────────────────────────────────────────

const savedUrl = env.LIVEKIT_HTTP_URL;
const useStandIn = (): void => {
  env.LIVEKIT_HTTP_URL = url;
};
const useItNoMore = (): void => {
  env.LIVEKIT_HTTP_URL = savedUrl;
};
/** Not at once, or nobody would notice a limit in the wrong unit. */
const later =
  (reply: typeof answer): typeof answer =>
  (res, request) => {
    setTimeout(() => reply(res, request), 50);
  };

describe('the diagnostic', () => {
  beforeEach(useStandIn);
  afterEach(useItNoMore);

  it('is content with a server that answers', async () => {
    const { diagnoseLivekit } = await import('../src/services/livekitDiagnostic');
    answer = later(sayJson({ rooms: [ROOM, ROOM] }));
    const { ok, checks } = await diagnoseLivekit();
    expect(ok).toBe(true);
    const detail = new Map(checks.map((c) => [c.id, `${c.status}: ${c.detail}`]));
    expect(detail.get('token')).toBe('pass: Signed a join token successfully.');
    expect(detail.get('server')).toMatch(/^pass: .*credentials accepted \(2 active rooms\)/);
  });
});

const dbReady = await probeDb();

describe.runIf(dbReady)('the services', () => {
  beforeEach(useStandIn);
  afterEach(async () => {
    useItNoMore();
    const { cleanupAll } = await import('./seed');
    await cleanupAll();
  });

  it('the live monitor knows every name, and has something for the ones it doesn’t', async () => {
    const { getLiveVoice } = await import('../src/services/livekitLive');
    const states = {
      JOINING: 'joining',
      JOINED: 'joined',
      ACTIVE: 'active',
      DISCONNECTED: 'disconnected',
      ASLEEP: 'joining',
    };
    const kinds = {
      STANDARD: 'standard',
      INGRESS: 'ingress',
      EGRESS: 'egress',
      SIP: 'sip',
      AGENT: 'agent',
      CONNECTOR: 'other',
      BRIDGE: 'other',
      ROBOT: 'other',
    };
    const tracks = [
      { source: 'MICROPHONE', type: 'AUDIO', muted: true, encryption: 'NONE' },
      { source: 'CAMERA', type: 'VIDEO', encryption: 'GCM', width: 1280, height: 720 },
      { source: 'SCREEN_SHARE', type: 'VIDEO', encryption: 'CUSTOM' },
      { source: 'SCREEN_SHARE_AUDIO', type: 'AUDIO', encryption: 'NONE', width: 5 },
      { source: 'WINDOW', type: 'SMELL', encryption: 'ROT13' },
      {},
    ];
    const participants = [
      ...Object.keys(states).map((state) => ({ ...PERSON, identity: state, state })),
      ...Object.keys(kinds).map((kind) => ({ ...PERSON, identity: kind, kind })),
      { ...PERSON, tracks },
    ];
    const rooms = [{ ...ROOM, name: 'dm-c42' }];
    answer = later((res, request) =>
      sayJson(request.url.endsWith('ListRooms') ? { rooms } : { participants })(res),
    );

    const live = await getLiveVoice();
    expect(live.status).toBe('ok');
    // Others that use this database may have people in calls of their own.
    const room = live.rooms.find((r) => r.name === 'dm-c42')!;
    expect(room).toMatchObject({
      participantCount: 3,
      publisherCount: 2,
      recording: true,
      createdAt: '2025-12-22T13:26:40.123Z',
      participantsState: 'ok',
    });
    const seen = new Map(room.participants.map((p) => [p.identity, p]));
    for (const [name, state] of Object.entries(states)) expect(seen.get(name)!.state).toBe(state);
    for (const [name, kind] of Object.entries(kinds)) expect(seen.get(name)!.kind).toBe(kind);
    expect(seen.get('7')).toMatchObject({
      publishing: true,
      connectedAt: '2025-12-22T13:26:40.123Z',
    });
    const plain = { muted: false, encrypted: false, width: null, height: null };
    expect(seen.get('7')!.tracks).toEqual([
      { ...plain, source: 'microphone', kind: 'audio', muted: true },
      { ...plain, source: 'camera', kind: 'video', encrypted: true, width: 1280, height: 720 },
      { ...plain, source: 'screen', kind: 'video', encrypted: true },
      { ...plain, source: 'screen_audio', kind: 'audio' },
      { ...plain, source: 'unknown', kind: 'data', encrypted: true },
      { ...plain, source: 'unknown', kind: 'audio' },
    ]);
  });

  it('a child who may not use the camera still can’t after being made a speaker', async () => {
    const { db, schema } = await import('../src/db');
    const { setSpeaker } = await import('../src/services/stage');
    const { addMember, createChannel, createGuild, createUser } = await import('./seed');
    const [owner, parent, child] = [await createUser(), await createUser(), await createUser()];
    await db
      .insert(schema.parentChildLinks)
      .values({ parentId: parent, childId: child, status: 'active' });
    await db.insert(schema.childRestrictions).values({ childId: child, allowVideo: false });
    const guildId = await createGuild(owner);
    await addMember(guildId, owner);
    const channelId = await createChannel(guildId, { type: 'guild_voice' });
    await db.insert(schema.stageParticipants).values({ channelId, userId: child });

    const stage = { channelId, targetUserId: child, actorId: owner };
    await setSpeaker({ ...stage, isSpeaker: true });
    await setSpeaker({ ...stage, isSpeaker: false });
    const everyone = { canSubscribe: true, canPublishData: false };
    expect(asked.map((a) => [a.url.split('/').pop(), JSON.parse(a.body)])).toEqual(
      [
        {
          ...everyone,
          canPublish: true,
          canPublishSources: ['MICROPHONE', 'SCREEN_SHARE', 'SCREEN_SHARE_AUDIO'],
        },
        { ...everyone, canPublish: false },
      ].map((permission) => [
        'UpdateParticipant',
        { room: `g${guildId}-c${channelId}`, identity: `${child}`, permission },
      ]),
    );
  });
});
