/** A: from the HTTP request to the first frame. */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { freshAddress, HELLO, type RawClient, useWorld } from './rig';

const CONNECTS_PER_MINUTE = 5;
const world = useWorld({
  env: { GATEWAY_CONNECTS_PER_MINUTE_PER_IP: String(CONNECTS_PER_MINUTE) },
});

const KEY = 'dGhlIHNhbXBsZSBub25jZQ==';
const ACCEPT = createHash('sha1')
  .update(`${KEY}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
  .digest('base64');

/** As it comes over the wire: whole, text, not masked, 41 bytes long. */
const HELLO_FRAME = `\x81\x29${HELLO}`;

const upgrade = (headers: Record<string, string | null> = {}, path = '/gateway') =>
  world.openRaw({ path, headers: { 'Sec-WebSocket-Key': KEY, ...headers } });

/** The socket is open, with no more headers than these, and HELLO is there. */
function expectSocket(client: RawClient, more: Record<string, string> = {}): void {
  const { connection = '', ...headers } = client.http!.headers;
  expect(client.http!.status).toBe(101);
  expect(connection.toLowerCase()).toBe('upgrade');
  expect(headers).toEqual({ upgrade: 'websocket', 'sec-websocket-accept': ACCEPT, ...more });
  expect(client.wire.map((frame) => frame.bytes.toString('latin1'))).toEqual([HELLO_FRAME]);
  expect(client.ended).toBe(false);
}

/** An HTTP refusal that ends the connection. */
async function expectRefusal(client: RawClient, status: number, body: string): Promise<void> {
  expect(client.http).toMatchObject({ status, body });
  await client.end();
}

describe('what is a gateway socket', () => {
  it('A1 GET /gateway opens one, and HELLO is the first frame', async () => {
    expectSocket(await upgrade());
  });

  it('A2 a query string changes nothing', async () => {
    expectSocket(await upgrade({}, '/gateway?x=1'));
  });

  it('A2 version 8 is as good as 13, or refused', async () => {
    const client = await upgrade({ 'Sec-WebSocket-Version': '8' });
    // No app speaks version 8, so Rust may drop it.
    if (client.http!.status === 101) expectSocket(client);
    else await expectRefusal(client, 400, 'Missing or invalid Sec-WebSocket-Version header');
  });

  it.each(['/gateway/', '/', '/Gateway', '/gateway%20', '//gateway', 'http://127.0.0.1/gateway'])(
    'A3 %s opens none',
    async (path) => {
      const client = await upgrade({}, path);
      // Node hangs up without a word. Rust may say 404: to an app every answer
      // but 101 means trying again later.
      expect([undefined, 404]).toContain(client.http?.status);
      await client.end();
      expect(client.wire).toEqual([]);
    },
  );

  it('A6 a request without Upgrade gets an ordinary answer', async () => {
    const client = await upgrade({ Upgrade: null, Connection: 'close' });
    // 404 on Node, like any unknown path; 426 on Rust. Nothing depends on it.
    expect([404, 426]).toContain(client.http?.status);
  });

  it('A9 the page it comes from plays no part', async () => {
    expectSocket(await upgrade({ Origin: 'https://evil.example' }));
  });
});

describe('what is refused', () => {
  it('A4 any method but GET', async () => {
    const client = await world.openRaw({ method: 'POST' });
    await expectRefusal(client, 405, 'Invalid HTTP method');
  });

  it('A5 an upgrade to something else', async () => {
    await expectRefusal(await upgrade({ Upgrade: 'h2c' }), 400, 'Invalid Upgrade header');
  });

  it.each([null, 'abc'])('A5 the key %s', async (key) => {
    const client = await upgrade({ 'Sec-WebSocket-Key': key });
    await expectRefusal(client, 400, 'Missing or invalid Sec-WebSocket-Key header');
  });

  it.each([null, '12'])('A5 the version %s', async (version) => {
    const client = await upgrade({ 'Sec-WebSocket-Version': version });
    await expectRefusal(client, 400, 'Missing or invalid Sec-WebSocket-Version header');
    // Only 13 if version 8 was dropped, see A2.
    expect(['13, 8', '13']).toContain(client.http!.headers['sec-websocket-version']);
  });

  it('A7 a broken list of subprotocols', async () => {
    const client = await upgrade({ 'Sec-WebSocket-Protocol': 'a, a' });
    await expectRefusal(client, 400, 'Invalid Sec-WebSocket-Protocol header');
  });
});

describe('what is negotiated', () => {
  it('A7 the first subprotocol on offer is taken', async () => {
    const client = await upgrade({ 'Sec-WebSocket-Protocol': 'a, b' });
    expectSocket(client, { 'sec-websocket-protocol': 'a' });
  });

  it.each(['permessage-deflate; client_max_window_bits', ';;;'])(
    'A8 the extension %s is not',
    async (extensions) => {
      expectSocket(await upgrade({ 'Sec-WebSocket-Extensions': extensions }));
    },
  );
});

describe('A11 the limit per address', () => {
  const status = async (ip: string, path: string, headers = {}) =>
    (await world.openRaw({ ip, path, headers })).http?.status;

  it('counts broken upgrades of the gateway', async () => {
    const ip = freshAddress();
    for (let i = 0; i < CONNECTS_PER_MINUTE; i++) {
      expect(await status(ip, '/gateway', { 'Sec-WebSocket-Key': 'abc' })).toBe(400);
    }
    expect(await status(ip, '/gateway')).toBe(429);
  });

  it("doesn't count upgrades of other paths", async () => {
    const ip = freshAddress();
    for (let i = 0; i <= CONNECTS_PER_MINUTE; i++) await status(ip, '/elsewhere');
    expect(await status(ip, '/gateway')).toBe(101);
  });
});
