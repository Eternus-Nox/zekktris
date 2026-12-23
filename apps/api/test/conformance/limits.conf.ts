/** A10, A12, A13, C6 to C8, M5, M6: how much an address, a person and a socket
 *  may ask for. */
import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  claims,
  type Client,
  createCast,
  createUser,
  eventually,
  freshAddress,
  itFailsOnNode,
  OPCODE,
  type RawClient,
  signIn,
  signToken,
  startWorld,
  useWorld,
} from './rig';

const CONNECTS = 'GATEWAY_CONNECTS_PER_MINUTE_PER_IP';
const HANDSHAKES = 'GATEWAY_IDENTIFIES_PER_MINUTE_PER_USER';

// Compose passes '' for what .env doesn't set. By A12 that is 120 and 60.
const world = useWorld({
  env: { [CONNECTS]: '', [HANDSHAKES]: '' },
  seams: { closeGraceMs: 50, voiceGraceMs: 100 },
});

/** The keys are fixed: while one gateway takes over from the other, both count
 *  under them. */
const connectsOf = (key: string) => `zekktris:ratelimit:gateway-connect-ip:${key}`;
const handshakesOf = (userId: bigint) => `zekktris:ratelimit:gateway-identify-user:${userId}`;
const count = (key: string, in_ = world) => Number(in_.redis.call('GET', key));

const TOO_MUCH = { code: 4008, reason: 'rate limited' };

describe('A10 connects per address', () => {
  const FIXTURE = '../../../../rust/crates/zk-gateway/tests/vectors/protocol.json';
  const { limitKeys, clientIp } = JSON.parse(
    readFileSync(new URL(FIXTURE, import.meta.url), 'utf8'),
  ) as {
    limitKeys: Array<{ ip: string; key: string }>;
    clientIp: Array<{ peer: string; headers: string[][]; ip: string }>;
  };
  /** Where our clients come from, whatever their headers say. */
  const PEER = '127.0.0.1';

  const status = async (ip: string) => (await world.openRaw({ ip })).http?.status;

  it('refuses the 121st in a minute, and lets another address in', async () => {
    const ip = freshAddress();
    for (let i = 1; i <= 120; i++) expect(await status(ip)).toBe(101);
    expect(await status(ip)).toBe(429);
    expect(await status(freshAddress())).toBe(101);
  });

  it('says in how many seconds to come back', async () => {
    const ip = freshAddress();
    const secondsLeft = () => Math.ceil(Number(world.redis.call('PTTL', connectsOf(ip))) / 1000);
    world.redis.call('SET', connectsOf(ip), '120', 'PX', '2500');
    const atMost = secondsLeft();
    const client = await world.openRaw({ ip });
    const { 'retry-after': seconds, ...headers } = client.http!.headers;
    expect({ ...client.http, headers }).toEqual({
      status: 429,
      headers: { connection: 'close', 'content-length': '0' },
      body: '',
    });
    expect(Number(seconds)).toBeLessThanOrEqual(atMost);
    expect(Number(seconds)).toBeGreaterThanOrEqual(secondsLeft());
    await client.end();
  });

  it('gives all addresses of one IPv6 customer one budget', async () => {
    world.redis.call('SET', connectsOf('2001:db8:1:2::/64'), '119', 'PX', '60000');
    expect(await status('2001:db8:1:2::1')).toBe(101);
    expect(await status('2001:db8:1:2:ffff:ffff:ffff:ffff')).toBe(429);
    expect(await status('2001:db8:1:3::1')).toBe(101);
  });

  /** Rust counts an address that only wraps an IPv4 one as that one. */
  const WRAPPED: Record<string, string> = {
    '::ffff:203.0.113.7': '203.0.113.7',
    '::FFFF:203.0.113.7': '203.0.113.7',
    '::ffff:cb00:7107': '203.0.113.7',
    '0:0:0:0:0:ffff:cb00:7108': '203.0.113.8',
    '64:ff9b::203.0.113.7': '203.0.113.7',
  };
  it.each(limitKeys)('counts $ip', async ({ ip, key }) => {
    world.redis.flush();
    await status(ip);
    // Rust may take the peer for what isn't a plain address.
    const other = isIP(ip) && !ip.includes('%') ? WRAPPED[ip] : PEER;
    expect(count(key) + (other ? count(connectsOf(other)) : 0)).toBe(1);
  });

  it.each(clientIp)('takes $ip from the headers $headers', async ({ peer, headers, ip }) => {
    world.redis.flush();
    const request = [
      'GET /gateway HTTP/1.1',
      'Host: gateway',
      'Upgrade: websocket',
      'Connection: Upgrade',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
      'Sec-WebSocket-Version: 13',
      ...headers.map((header) => header.join(': ')),
    ];
    await world.openRaw({ request: `${request.join('\r\n')}\r\n\r\n` });
    expect(count(connectsOf(ip === peer ? PEER : ip))).toBe(1);
  });

  it('believes no header without TRUST_PROXY', async () => {
    const open = await startWorld({ env: { TRUST_PROXY: 'false' } });
    const before = count(connectsOf(PEER), open);
    await open.openRaw({ ip: '203.0.113.7' });
    await open.openRaw({ headers: { 'X-Real-IP': null, 'X-Forwarded-For': '203.0.113.7' } });
    expect(count(connectsOf(PEER), open)).toBe(before + 2);
    expect(count(connectsOf('203.0.113.7'), open)).toBe(0);
  });
});

describe('A12 the settings', () => {
  it('0 switches a limit off', async () => {
    const open = await startWorld({ env: { [CONNECTS]: '0', [HANDSHAKES]: '0' } });
    const ip = freshAddress();
    for (let i = 1; i <= 121; i++) expect((await open.openRaw({ ip })).http?.status).toBe(101);
    const { token } = await signIn(await createUser());
    await refusedResumes(await open.open(), token, 61);
  });

  it.each([
    [CONNECTS, '-1'],
    [CONNECTS, '1.5'],
    [HANDSHAKES, '-1'],
    [HANDSHAKES, 'many'],
  ])('%s=%s stops the start', async (name, value) => {
    await expect(startWorld({ env: { [name]: value } })).rejects.toThrow(
      new RegExp(`ended with code 1\\n[^]*- ${name}: `),
    );
  });
});

describe('A13 without Redis nobody is kept out', () => {
  /** An address that has used up its budget, as far as Redis knows. */
  const usedUp = () => {
    const ip = freshAddress();
    world.redis.call('SET', connectsOf(ip), '500', 'PX', '60000');
    return ip;
  };

  async function msToConnect(): Promise<number> {
    const ip = usedUp();
    const start = performance.now();
    expect((await world.openRaw({ ip })).http?.status).toBe(101);
    return performance.now() - start;
  }

  it('at once when it is gone', async () => {
    await world.redis.stop();
    expect(await msToConnect()).toBeLessThan(1_000);
  });

  it('after a second when it hangs', async () => {
    world.redis.pause();
    expect(await msToConnect()).toBeLessThan(2_000);
  });
});

/** So many RESUMEs that find no session, one after the other. Each counts as a
 *  handshake and leaves the socket open. */
async function refusedResumes(client: Client, token: string, times: number): Promise<void> {
  for (let i = 1; i <= times; i++) {
    client.resume(token, 'no such session', 0);
    await client.until(`answer ${i}`, () => client.frames[i]);
  }
}

describe('C6 handshakes per person', () => {
  it('the 61st in a minute is refused, without INVALID_SESSION or a look at the database', async () => {
    const { token } = await signIn(await createUser());
    const client = await world.open();
    await refusedResumes(client, token, 59);
    client.identify(token);
    await client.event('READY');

    const statements = world.postgres.statements.length;
    const again: Array<(late: Client) => void> = [
      (late) => late.identify(token),
      (late) => late.resume(token, client.sessionId, client.seq),
    ];
    for (const handshake of again) {
      const late = await world.open();
      handshake(late);
      expect(await late.end()).toEqual(TOO_MUCH);
      expect(late.frames).toHaveLength(1); // HELLO
    }
    const asked = world.postgres.statements.slice(statements).join('\n');
    expect(asked).not.toMatch(/\bsessions\b/);

    await world.connect(await createUser()); // everybody has a budget of their own
  });

  it("bad tokens don't count, or anybody could lock others out", async () => {
    const userId = await createUser();
    const client = await world.open();
    client.identify(signToken(claims(userId, 1n), { secret: 'x'.repeat(40) }));
    expect(await client.end()).toEqual({ code: 4004, reason: 'invalid token' });
    expect(count(handshakesOf(userId))).toBe(0);
  });
});

describe('one sign-in per socket', () => {
  const ONE_ONLY = { code: 4005, reason: 'already authenticated' };

  it('C7 another IDENTIFY ends the socket, not the session', async () => {
    const client = await world.connect(await createUser());
    client.identify(client.token);
    expect(await client.end()).toEqual(ONE_ONLY);
    await world.resume(client);
  });

  it.each(['the same person', 'somebody else', 'a RESUME'])(
    'C8 two at once end the socket and leave nobody behind: %s',
    async (second) => {
      const { A, B, O } = await createCast();
      const [a, b] = [await signIn(A), await signIn(B)];
      const o = await world.connect(O);
      const client = await world.open();

      const gate = await world.gate('sessions');
      client.identify(a.token);
      await gate.reached();
      if (second === 'a RESUME') client.resume(a.token, 'some session', 0);
      else client.identify(second === 'somebody else' ? b.token : a.token);
      expect(await client.end()).toEqual(ONE_ONLY);
      await gate.open();
      expect(client.events()).toEqual([]);

      // Whoever stayed registered would now never go offline.
      for (const userId of [A, B]) {
        (await world.connect(userId)).drop();
        await o.event('PRESENCE_UPDATE', { user_id: userId, status: 'offline' });
      }
    },
  );
});

/** A message costs 1, and 1 more for each whole KiB. A socket starts with 120,
 *  earns 60 a second, and never has more than 120. */
describe('M5, M6, 6.R messages per socket', () => {
  const message = (op: number, bytes: number) => `{"op":${op},"d":"${'a'.repeat(bytes - 15)}"}`;
  const heartbeats = (times: number, bytes = 15) => Array<string>(times).fill(message(1, bytes));

  /** Sends all this at once, and behind it an IDENTIFY without a token. If that is
   *  refused for what it is, there was enough for it and for all before it. */
  async function ending(client: RawClient, messages: string[], lastBytes = 15) {
    const start = performance.now();
    client.atOnce(() => [...messages, message(2, lastBytes)].forEach((m) => client.send(m)));
    await client.until('the close', () => client.closed);
    return { closed: client.closed, ms: performance.now() - start };
  }
  const ENOUGH = { code: 4004, reason: 'missing token' };

  /** The first ending that took less than 16 ms. After that there is one more to
   *  spend. */
  async function fastEnding(open: () => Promise<RawClient>, messages: string[], last?: number) {
    const fast = await eventually('an attempt of less than 16 ms', async () => {
      const attempt = await ending(await open(), messages, last);
      return attempt.ms < 16 && attempt;
    });
    return fast.closed;
  }

  it.each<[string, string[]]>([
    ['120 small ones', heartbeats(119)],
    ['one of 1,023 bytes and 119 small ones', [...heartbeats(1, 1_023), ...heartbeats(118)]],
    ['one of 64 KiB and 55 small ones', [...heartbeats(1, 65_536), ...heartbeats(54)]],
  ])('%s at once are fine', async (_name, messages) => {
    expect((await ending(await world.openRaw(), messages)).closed).toEqual(ENOUGH);
  });

  it.each<[string, string[], number?]>([
    ['121 small ones', heartbeats(120)],
    ['one of 1,024 bytes and 119 small ones', [...heartbeats(1, 1_024), ...heartbeats(118)]],
    ['one of 64 KiB and 56 small ones', [...heartbeats(1, 65_536), ...heartbeats(55)]],
    ['two of 60 KiB', heartbeats(1, 61_440), 61_440],
  ])('%s at once are too much', async (_name, messages, last) => {
    expect(await fastEnding(() => world.openRaw(), messages, last)).toEqual(TOO_MUCH);
  });

  it.each<[string, (client: RawClient) => void]>([
    ['heartbeats', (client) => client.heartbeat()],
    ['pings', (client) => client.sendFrame(OPCODE.ping)],
    ['pongs', (client) => client.sendFrame(OPCODE.pong)],
  ])('1,000 %s at once are too much', async (_name, send) => {
    const client = await world.openRaw();
    client.atOnce(() => {
      for (let i = 0; i < 1_000; i++) send(client);
    });
    await client.until('the close', () => client.closed);
    expect(client.closed).toEqual(TOO_MUCH);
  });

  itFailsOnNode('one message in 1,000 pieces is too much', async () => {
    const client = await world.openRaw();
    client.atOnce(() => {
      client.send('{"op":', { fin: false });
      for (let i = 0; i < 998; i++) client.sendFrame(OPCODE.continuation, '', { fin: false });
      client.sendFrame(OPCODE.continuation, '1}');
      client.sendClose(1000, 'bye');
    });
    await client.until('the close', () => client.closed);
    // Any refusal will do: no app sends pieces.
    expect(client.closed!.code).not.toBe(1000);
  });

  describe('after half a second', () => {
    const halfASecond = () => new Promise((resolve) => setTimeout(resolve, 510));

    /** A socket that has nothing left. */
    async function spent(): Promise<RawClient> {
      const client = await world.openRaw();
      client.atOnce(() => {
        for (const heartbeat of heartbeats(119)) client.send(heartbeat);
        client.sendFrame(OPCODE.ping);
      });
      await client.until('the pong', () => client.wire.find((f) => f.opcode === OPCODE.pong));
      return client;
    }

    it('30 more are fine', async () => {
      const client = await spent();
      await halfASecond();
      expect((await ending(client, heartbeats(29))).closed).toEqual(ENOUGH);
    });

    it('61 more are too much', async () => {
      const inTime = async () => {
        const start = performance.now();
        const client = await spent();
        await halfASecond();
        const { closed } = await ending(client, heartbeats(60));
        return performance.now() - start < 1_000 && closed;
      };
      expect(await eventually('an attempt of less than a second', inTime)).toEqual(TOO_MUCH);
    });

    it('a socket that said nothing still has 120', async () => {
      const rested = async () => {
        const client = await world.openRaw();
        await halfASecond();
        return client;
      };
      expect(await fastEnding(rested, heartbeats(120))).toEqual(TOO_MUCH);
    });
  });
});
