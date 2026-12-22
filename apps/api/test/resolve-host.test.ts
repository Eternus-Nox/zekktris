/**
 * lib/resolveHost.ts: a name server that never answers must not hold up
 * anything but the name it was asked for, and one that takes its time, or
 * loses a question, must still get us the address.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { createSocket, type Socket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { __setNameServers, resolveHost } from '../src/lib/resolveHost';

const V4 = { address: '203.0.113.5', family: 4 };
const V6 = { address: '2001:db8::1', family: 6 };

/** What the name asks for: `a400` answers its IPv4 address after 400 ms,
 *  `aaaa20` its IPv6 one after 20, `lost` ignores the first question, `none`
 *  says there is no such name, `broken` that the server failed. Without a
 *  word about it, a kind is never answered. */
function answer(socket: Socket, question: Buffer, port: number, seen: Map<string, number>): void {
  const labels: string[] = [];
  let at = 12;
  while (question[at] !== 0) {
    labels.push(question.subarray(at + 1, at + 1 + question[at]!).toString());
    at += question[at]! + 1;
  }
  const type = question.readUInt16BE(at + 1);
  const name = labels.join('.');
  const times = (seen.get(`${name} ${type}`) ?? 0) + 1;
  seen.set(`${name} ${type}`, times);
  const words = labels[0]!.split('-');
  if (words.includes('lost') && times === 1) return;
  const head = Buffer.alloc(12);
  question.copy(head, 0, 0, 2);
  head.writeUInt16BE(1, 4);
  const asked = question.subarray(12, at + 5);
  const say = (code: number, records: Buffer[], after = 0): void => {
    head.writeUInt16BE(0x8180 | code, 2);
    head.writeUInt16BE(records.length, 6);
    setTimeout(() => socket.send(Buffer.concat([head, asked, ...records]), port, '127.0.0.1'), after);
  };
  if (words.includes('none')) return say(3, []);
  if (words.includes('broken')) return say(2, []);
  const after = words.map((w) => (type === 1 ? /^a(\d+)$/ : /^aaaa(\d+)$/).exec(w)).find(Boolean);
  if (!after) return words.includes('only') ? say(0, []) : undefined;
  const address = type === 1 ? Buffer.from([203, 0, 113, 5]) : Buffer.from('20010db8000000000000000000000001', 'hex');
  const record = Buffer.alloc(12);
  record.writeUInt16BE(0xc00c, 0);
  record.writeUInt16BE(type, 2);
  record.writeUInt16BE(1, 4);
  record.writeUInt32BE(60, 6);
  record.writeUInt16BE(address.length, 10);
  say(0, [Buffer.concat([record, address])], Number(after[1]));
}

describe('looking up names someone else chose', () => {
  let server: Socket;
  let silent: Socket;
  let working: string;
  let dead: string;
  const seen = new Map<string, number>();

  beforeAll(async () => {
    const open = async (hear: (m: Buffer, from: { port: number }) => void): Promise<Socket> => {
      const socket = createSocket('udp4');
      socket.on('message', hear);
      await new Promise<void>((r) => socket.bind(0, '127.0.0.1', r));
      return socket;
    };
    server = await open((m, from) => answer(server, m, from.port, seen));
    silent = await open(() => undefined);
    working = `127.0.0.1:${server.address().port}`;
    dead = `127.0.0.1:${silent.address().port}`;
  });
  beforeEach(() => {
    seen.clear();
    __setNameServers([working]);
  });
  afterAll(() => {
    __setNameServers(null);
    server.close();
    silent.close();
  });

  async function timed(host: string) {
    const started = performance.now();
    const found = await resolveHost(host).catch((err: NodeJS.ErrnoException) => err.code);
    return { found, ms: performance.now() - started };
  }

  it('takes an address written out as it is', async () => {
    expect(await resolveHost('203.0.113.7')).toEqual([{ address: '203.0.113.7', family: 4 }]);
    expect(await resolveHost('[2001:db8::1]')).toEqual([V6]);
    expect(seen.size).toBe(0);
  });

  it('names IPv4 first, and says at once when there is nothing', async () => {
    expect((await timed('a20-aaaa1.example')).found).toEqual([V4, V6]);
    expect((await timed('aaaa1-only.example')).found).toEqual([V6]);
    const none = await timed('none.example');
    expect(none.found).toBe('ENOTFOUND');
    expect(none.ms).toBeLessThan(1_000);
  });

  // A Resolver goes by how fast its last answers were: after a few quick ones
  // it gave up on the rest after a quarter of a second.
  it('waits for a slow answer, however quick the others were', async () => {
    for (let i = 0; i < 12; i++) await resolveHost(`a1-aaaa1-${i}.example`);
    const names = ['a400-aaaa380', 'a900-aaaa1', 'a1200', 'a1-aaaa400'];
    const all = await Promise.all(names.map((n) => timed(`${n}.example`)));
    for (const [i, { found }] of all.entries()) expect(found, names[i]).toContainEqual(V4);
    // Docker's name server, while the first of the host's own is down.
    const docker = await timed('a4000-aaaa4000.example');
    expect(docker.found).toContainEqual(V4);
  }, 15_000);

  it('doesn’t wait long for a kind of address that never comes', async () => {
    const { found, ms } = await timed('a10.example');
    expect(found).toEqual([V4]);
    expect(ms).toBeLessThan(1_000);
  });

  it('asks again when a question got lost, and the next server when one is down or fails', async () => {
    const lost = await timed('a1-lost.example');
    expect(lost.found).toEqual([V4]);
    __setNameServers([dead, working]);
    const down = await timed('a1-aaaa1-down.example');
    expect(down.found).toEqual([V4, V6]);
    expect(Math.max(lost.ms, down.ms)).toBeLessThan(4_000);

    __setNameServers([working]);
    const broken = await timed('broken.example');
    expect(broken.found).toBe('ESERVFAIL');
    expect(broken.ms).toBeLessThan(4_000);
    expect(seen.get('broken.example 1')).toBe(2);
  }, 15_000);

  it('gives up on silent name servers, and other lookups don’t wait for them', async () => {
    __setNameServers([dead]);
    const started = performance.now();
    const all = Promise.all(Array.from({ length: 100 }, (_, i) => timed(`dead-${i}.example`)));
    // The system's own lookups, which the database and FCM use.
    for (let i = 0; i < 5; i++) await lookup('localhost');
    expect(performance.now() - started).toBeLessThan(1_000);
    for (const { found, ms } of await all) {
      expect(found).toBe('ETIMEOUT');
      expect(ms).toBeLessThan(6_500);
    }
  }, 15_000);
});
