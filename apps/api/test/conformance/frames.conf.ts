/** B: what single frames get, good and broken ones, before anybody signs in. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ACK, createUser, OPCODE, type RawClient, signIn, useWorld } from './rig';

const world = useWorld();

type Act = (client: RawClient) => void;

/** Our own close, echoed: up to then the socket was open. */
const BYE = 'close 1000 bye';
const MALFORMED = 'close 4000 malformed frame';

/** What came after HELLO, a line for each frame. */
function answers(client: RawClient): string[] {
  return client.wire.slice(1).map(({ opcode, payload }) => {
    if (opcode === OPCODE.pong) return `pong ${payload}`;
    if (opcode !== OPCODE.close) return payload.toString();
    return payload.length < 2 ? 'close' : `close ${payload.readUInt16BE(0)} ${payload.subarray(2)}`;
  });
}

/** Does something on a new socket, waits for so many frames, and says BYE: all
 *  the gateway had to say has come before that. */
async function after(act: Act, frames = 1): Promise<RawClient> {
  const client = await world.openRaw();
  act(client);
  await client.until(`${frames} frames`, () => client.wire.length > frames);
  // On what isn't WebSocket it hangs up by itself, and so it does when we close
  // first. After a close of its own, 4000 and up, it waits for ours.
  if (!client.closed || client.closed.code >= 4000) client.sendClose(1000, 'bye');
  await client.end();
  return client;
}

const answersTo = async (act: Act, frames?: number) => answers(await after(act, frames));
const answersToText = (text: string, frames?: number) =>
  answersTo((client) => client.send(text), frames);

const heartbeatOf = (bytes: number) => `{"op":1,"d":"${'a'.repeat(bytes - 15)}"}`;
const nested = (depth: number) => `{"op":1,"d":${'['.repeat(depth)}${']'.repeat(depth)}}`;

describe('B recorded bytes get the recorded answers', () => {
  interface Recorded {
    name: string;
    /** In hex, like the answers. Missing where it would be long: see LONG. */
    client?: string;
    server: string[];
    tcp: 'open' | 'closed';
  }
  const FIXTURE = '../../../../rust/crates/zk-gateway/tests/vectors/protocol.json';
  const { inbound } = JSON.parse(readFileSync(new URL(FIXTURE, import.meta.url), 'utf8')) as {
    inbound: Recorded[];
  };
  const LONG: Record<string, string> = {
    'heartbeat of 65536 bytes': heartbeatOf(65_536),
    'heartbeat of 65537 bytes': heartbeatOf(65_537),
  };

  const hex = (text: string) => Buffer.from(text).toString('hex');
  /** No app writes `op` twice or as a fraction, or nests 300 levels deep. */
  const isOdd = (name: string) => /"op":(1\.0|1e0|99,)|\[\[/.test(name.replaceAll('\\', ''));

  // The one of 121 heartbeats is in limits.conf.ts: there it matters how fast
  // they arrive.
  it.each(inbound.filter(({ name }) => !name.startsWith('121 ')))(
    '$name',
    async ({ name, client, server, tcp }) => {
      const { wire } = await after((socket) => {
        if (client) socket.write(Buffer.from(client, 'hex'));
        else socket.send(LONG[name]);
      }, server.length);

      const recorded = tcp === 'open' ? [...server, `880503e8${hex('bye')}`] : server;
      const allowed = isOdd(name) ? [recorded, [`88110fa0${hex('malformed frame')}`]] : [recorded];
      expect(allowed).toContainEqual(wire.slice(1).map(({ bytes }) => bytes.toString('hex')));
    },
  );
});

describe('B a text message', () => {
  it.each([
    ['with d null', '{"op":1,"d":null}'],
    ['with a line break behind it', '{"op":1}\n'],
    ['with an escape in the name of the key', '{"\\u006fp":1}'],
  ])('is a heartbeat %s', async (_name, text) => {
    expect(await answersToText(text)).toEqual([ACK, BYE]);
  });

  it.each([
    ['with op twice, 1 last', '{"op":9,"op":1}'],
    ['200 levels deep', nested(200)],
    ['30,000 levels deep', nested(30_000)],
  ])('is a heartbeat %s, or malformed', async (_name, text) => {
    // No app sends these. They must not bring the gateway down.
    expect([[ACK, BYE], [MALFORMED]]).toContainEqual(await answersToText(text));
  });

  it.each([
    ['true', 'true'],
    ['two spaces', '  '],
    ['a key without quotes', '{op:1}'],
    ['something behind the object', '{"op":1} x'],
    ['a control character in a text', '{"op":1,"d":"\u0001"}'],
    ['op one level down', '{"__proto__":{"op":1}}'],
    ['NaN', '{"op":NaN}'],
  ])('is malformed: %s', async (_name, text) => {
    expect(await answersToText(text)).toEqual([MALFORMED]);
  });

  it('is ignored if it says how the device is', async () => {
    expect(await answersToText('{"op":3,"d":{"active":false}}', 0)).toEqual([BYE]);
  });

  it.each([6, 8, 9])('has op %i, which is not for apps to send', async (op) => {
    expect(await answersToText(`{"op":${op}}`)).toEqual([`close 4000 unsupported op ${op}`]);
  });

  it.each([
    ['{"op":-0}', '0'],
    ['{"op":1e400}', 'Infinity'],
    ['{"op":1e21}', '1e+21'],
    ['{"op":123456789012345678901}', '123456789012345680000'],
    ['{"op":0.1e-7}', '1e-8'],
    ['{"op":1,"op":9}', '9'],
  ])('has an op nobody would write: %s', async (text, asJavaScriptPrintsIt) => {
    const [answer, ...more] = await answersToText(text);
    expect(more).toEqual([]);
    // Rust may print the number its own way or call the whole thing malformed.
    if (answer !== `close 4000 unsupported op ${asJavaScriptPrintsIt}`)
      expect(answer).toMatch(/^close 4000 (unsupported op |malformed frame$)/);
  });
});

describe('B WebSocket', () => {
  it('answers a ping of 125 bytes with the same bytes', async () => {
    const text = 'y'.repeat(125);
    const ping: Act = (client) => client.sendFrame(OPCODE.ping, text);
    expect(await answersTo(ping)).toEqual([`pong ${text}`, BYE]);
  });

  it.each([1000, 1001, 1011, 3000, 4000, 4999])('echoes the close code %i', async (code) => {
    const client = await world.openRaw();
    client.sendClose(code, 'so long');
    expect(await client.end()).toEqual({ code, reason: 'so long' });
  });

  it.each([0, 999, 1004, 1015, 1016, 2999, 5000])('refuses the close code %i', async (code) => {
    expect(await answersTo((client) => client.sendClose(code))).toEqual(['close 1002 ']);
  });

  it('refuses a close reason that is not UTF-8', async () => {
    const close = Buffer.from([1000 >> 8, 1000 & 255, 0xff]);
    const send: Act = (client) => client.sendFrame(OPCODE.close, close);
    expect(await answersTo(send)).toEqual(['close 1007 ']);
  });

  it('refuses 65,537 bytes in two frames', async () => {
    const text = heartbeatOf(65_537);
    const split: Act = (client) => {
      client.send(text.slice(0, 40_000), { fin: false });
      client.sendFrame(OPCODE.continuation, text.slice(40_000));
    };
    expect(await answersTo(split)).toEqual(['close 1009 ']);
  });

  it('refuses a gigabyte as soon as it is announced', async () => {
    const announce: Act = (client) => client.send('', { claims: 2 ** 30 });
    expect(await answersTo(announce)).toEqual(['close 1009 ']);
  });
});

describe('B a close of its own', () => {
  it('comes once for two bad messages', async () => {
    const send: Act = (client) => client.atOnce(() => ['x', 'x'].forEach((x) => client.send(x)));
    expect(await answersTo(send)).toEqual([MALFORMED]);
  });

  it('waits for our answer, and nothing else counts any more', async () => {
    const { token } = await signIn(await createUser());
    const client = await world.openRaw();
    client.send('x');
    await client.until('the close', () => client.closed);
    client.heartbeat();
    client.sendFrame(OPCODE.ping, 'hello?');
    client.identify(token);
    await world.connect(await createUser()); // by now it would have had its READY
    expect(client.ended).toBe(false);
    client.sendClose(1000, 'bye');
    await client.end();
    expect(answers(client)).toEqual([MALFORMED]);
  });
});
