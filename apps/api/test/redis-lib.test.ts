/**
 * lib/redis.ts against a stand-in for Redis that hangs up, hangs, and answers
 * late, in pieces or with nonsense (test/helpers/fakeRedis.ts). At the end the
 * parts of the API that use it, and what they say when Redis isn't there.
 */
import { networkInterfaces } from 'node:os';
import type { ConnectionOptions } from 'node:tls';
import { inspect } from 'node:util';
import type { MessageEmbedJson } from '@zekktris/db/schema';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const world = vi.hoisted(() => ({
  /** Who vouches for the servers that Node trusts. */
  authority: '',
}));
vi.mock('node:tls', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:tls')>();
  const connect = (options: ConnectionOptions) => real.connect({ ca: world.authority, ...options });
  return { ...real, connect };
});

import { encodeCommand, Failure, Redis, ReplyReader, type RedisOptions, type Reply } from '../src/lib/redis';
import { makeAuthority, makeCertificate } from './certificates';
import { encodeReply, FakeRedis, type Trouble } from './helpers/fakeRedis';

const NOT_CONNECTED = 'Redis is not connected';
const LOST = 'the connection to Redis was lost';
const TOO_LATE = 'Redis did not answer in time';
const NOT_REDIS = 'this is not an answer from Redis';

/** The options of nearly everyone, */
const FAST: RedisOptions = { maxRetriesPerRequest: 1, enableOfflineQueue: false, commandTimeout: 1000 };
/** and without their limit, for a machine that is slow today. */
const USUAL: RedisOptions = { ...FAST, commandTimeout: undefined };
/** Those of the event bus, to listen. */
const LISTENER: RedisOptions = { maxRetriesPerRequest: null };
/** For connect(), once. */
const ONE_TRY: RedisOptions = { ...USUAL, lazyConnect: true, retryStrategy: () => null };

let redis: FakeRedis;
const others: FakeRedis[] = [];
const clients: Redis[] = [];

beforeEach(async () => {
  redis = await FakeRedis.start();
});
afterEach(async () => {
  vi.useRealTimers();
  for (const client of clients.splice(0)) client.disconnect();
  await Promise.all([redis, ...others.splice(0)].map((server) => server.stop()));
});

/** Nobody listens for its errors here, and that must do no harm. */
function make(options = USUAL, url = redis.url): Redis {
  const client = new Redis(url, options);
  clients.push(client);
  return client;
}
async function connected(options = USUAL, url = redis.url): Promise<Redis> {
  const client = make(options, url);
  await until('a connection', () => client.status === 'ready');
  return client;
}
async function other(options: Parameters<typeof FakeRedis.start>[0]): Promise<FakeRedis> {
  const server = await FakeRedis.start(options);
  others.push(server);
  return server;
}

/** By a clock that holdTime() doesn't stop. */
async function until(what: string, is: () => boolean | Promise<boolean>): Promise<void> {
  const since = process.hrtime.bigint();
  while (!(await is())) {
    if (process.hrtime.bigint() - since > 10_000_000_000n) throw new Error(`it never came to ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}
/** From here on time only passes with pass(). The network goes on. */
const holdTime = (): void =>
  void vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    shouldClearNativeTimers: true,
  });
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

const failure = (asked: Promise<unknown>): Promise<string> =>
  asked.then(
    () => 'it was answered',
    (err: Error) => err.message,
  );
/** For the first of the commands that it is asked about. */
const once = (trouble: Trouble) => vi.fn<() => Trouble | undefined>().mockReturnValueOnce(trouble);

describe('the protocol', () => {
  // What ioredis 5.11 sent, except for the names, which it wrote small.
  it.each<[string, Array<string | number>, string]>([
    [
      'numbers and options',
      ['SET', 'zekktris:cluster:leader', 'me', 'PX', 30_000, 'NX'],
      '*6\r\n$3\r\nSET\r\n$23\r\nzekktris:cluster:leader\r\n$2\r\nme\r\n$2\r\nPX\r\n$5\r\n30000\r\n$2\r\nNX\r\n',
    ],
    ['more than ASCII', ['GETDEL', 'Grüße €😀'], '*2\r\n$6\r\nGETDEL\r\n$15\r\nGrüße €😀\r\n'],
    ['an empty text', ['PUBLISH', 'bus', ''], '*3\r\n$7\r\nPUBLISH\r\n$3\r\nbus\r\n$0\r\n\r\n'],
    [
      'a text that looks like a command',
      ['PUBLISH', 'bus', 'a\r\n$1\r\nb'],
      '*3\r\n$7\r\nPUBLISH\r\n$3\r\nbus\r\n$8\r\na\r\n$1\r\nb\r\n',
    ],
    ['half an emoji', ['PUBLISH', 'bus', 'x\ud83d'], '*3\r\n$7\r\nPUBLISH\r\n$3\r\nbus\r\n$4\r\nx\ufffd\r\n'],
  ])('sends %s', (_, command, wire) => {
    expect(Buffer.from(encodeCommand(command))).toEqual(Buffer.from(wire));
  });

  function read(...pieces: Array<string | Buffer>): Reply[] {
    const reader = new ReplyReader();
    return pieces.flatMap((piece) => [...reader.read(Buffer.from(piece))]);
  }

  // The examples of the specification, and what its words leave to the reader.
  const answers: Array<[string, Reply]> = [
    ['+OK\r\n', 'OK'],
    ["-ERR unknown command 'asdf'\r\n", new Failure("ERR unknown command 'asdf'")],
    [':1000\r\n', 1000],
    [':-2\r\n', -2],
    [':+15\r\n', 15],
    ['$5\r\nhello\r\n', 'hello'],
    ['$0\r\n\r\n', ''],
    ['$-1\r\n', null],
    ['$9\r\n€\r\n😀\r\n', '€\r\n😀'],
    ['*0\r\n', []],
    ['*-1\r\n', null],
    ['*2\r\n$5\r\nhello\r\n$5\r\nworld\r\n', ['hello', 'world']],
    ['*3\r\n$5\r\nhello\r\n$-1\r\n$5\r\nworld\r\n', ['hello', null, 'world']],
    ['*2\r\n*3\r\n:1\r\n:2\r\n:3\r\n*2\r\n+Hello\r\n-World\r\n', [[1, 2, 3], ['Hello', new Failure('World')]]],
    ['*2\r\n*1\r\n*2\r\n*0\r\n*-1\r\n+end\r\n', [[[[], null]], 'end']],
    ['+\r\n', ''],
  ];
  const wire = Buffer.from(answers.map(([text]) => text).join(''));
  const values = answers.map(([, value]) => value);

  it('reads every kind of answer', () => {
    for (const [text, value] of answers) expect(read(text)).toEqual([value]);
  });

  it('reads them however they are cut up', () => {
    expect(read(wire)).toEqual(values);
    expect(read(...[...wire].map((byte) => Buffer.from([byte])))).toEqual(values);
    for (let at = 0; at <= wire.length; at++) {
      expect(read(wire.subarray(0, at), wire.subarray(at))).toEqual(values);
    }
  });

  it.each([
    ['another protocol', 'HTTP/1.1 400 Bad Request\r\n\r\n'],
    ['RESP3', '%1\r\n+key\r\n:1\r\n'],
    ['an empty line', '\r\n'],
    ['half the end of a line', '+O\rK\r\n'],
    ['a text longer than it says', '$2\r\nhello\r\n'],
    ['a text shorter than it says', '$5\r\nhey\r\n+OK\r\n'],
    ['no number', ':\r\n'],
    ['a letter in a number', ':12a\r\n'],
    ['a number with a point', ':1.5\r\n'],
    ['a size with a sign', '$+5\r\nhello\r\n'],
    ['a size below nothing', '*-2\r\n'],
    ['no size', '$\r\n\r\n'],
  ])('gives up at %s, after what came before', (_, nonsense) => {
    const reading = new ReplyReader().read(Buffer.from(`:1\r\n${nonsense}`));
    expect(reading.next().value).toBe(1);
    expect(() => reading.next()).toThrow(NOT_REDIS);
  });

  it.each([
    ['a text', '$67108865\r\n'],
    ['a list', '*2147483647\r\n'],
    ['a list of long texts', `*2\r\n$40000000\r\n${'x'.repeat(40_000_000)}\r\n$40000000\r\n`],
    ['a line', `+${'x'.repeat(65_536)}`],
    ['lists in lists', '*1\r\n'.repeat(9)],
  ])('does not wait for %s that no Redis would send here', (_, start) => {
    expect(() => read(start)).toThrow(NOT_REDIS);
  });

  it('does wait for what is long, but could be', () => {
    expect(read('$60000000\r\n')).toEqual([]);
    expect(read(`+${'x'.repeat(65_000)}`, '\r\n')).toEqual(['x'.repeat(65_000)]);
    expect(read('*1\r\n'.repeat(8), ':1\r\n')).toEqual([[[[[[[[[1]]]]]]]]]);
  });

  it('leaves out of an error what was asked for', () => {
    const [refused] = read(
      "-ERR unknown command 'GETDEL', with args beginning with: 'zekktris:quicklogin:code:1234567890123456' \r\n",
    );
    expect(refused).toEqual(new Failure("ERR unknown command 'GETDEL'"));
  });
});

describe('the connection', () => {
  it('begins with who we are and which database, every time', async () => {
    const guarded = await other({ user: 'me:@/', password: 'ü %/@?#' });
    const client = await connected(USUAL, `${guarded.url}/3?family=0`);
    const greeting = [['AUTH', 'me:@/', 'ü %/@?#'], ['SELECT', '3'], ['EXISTS', 'zekktris:']];
    expect(guarded.heard).toEqual(greeting);
    await client.set('key', 'in 3', 'EX', 60);
    expect(guarded.call('GET', 'key')).toBeNull(); // in 0

    guarded.heard.length = 0;
    guarded.cut();
    await until('its end', () => client.status !== 'ready');
    await until('a new one', () => client.status === 'ready');
    expect(guarded.heard).toEqual(greeting);
    expect(await client.get('key')).toBe('in 3');
  });

  it('needs no user for a password, and neither for a Redis that has none', async () => {
    const guarded = await other({ password: 'secret' });
    await connected(USUAL, `${guarded.url}/0`);
    expect(guarded.heard).toEqual([['AUTH', 'secret'], ['EXISTS', 'zekktris:']]);

    const withPassword = redis.url.replace('//', '//:secret@');
    await connected(USUAL, withPassword);
    // As it was said before version 6.
    redis.trouble = ([name]) =>
      name === 'AUTH' ? { error: 'ERR Client sent AUTH, but no password is set' } : undefined;
    await connected(USUAL, withPassword);
  });

  const hasIPv6 = Object.values(networkInterfaces()).some((all) => all?.some(({ address }) => address === '::1'));
  it.runIf(hasIPv6)('works over IPv6', async () => {
    const v6 = await other({ host: '::1' });
    expect(v6.url).toContain('[::1]');
    expect(await (await connected(USUAL, v6.url)).ping()).toBe('PONG');
  });

  it.each([
    ['', 'is not a URL'],
    ['cache:6379', 'does not begin with redis:// or rediss://'],
    ['http://:secret@cache', 'does not begin with redis:// or rediss://'],
    ['redis://', 'has no host in it'],
    ['redis://:secret@cache:x', 'is not a URL'],
    ['redis://:secret@cache/one', 'has a database that is not a number'],
    ['redis://:secret%zz@cache', 'has a user name or a password that is not percent-encoded'],
  ])('is not tried with the address "%s"', (url, why) => {
    expect(() => new Redis(url, FAST)).toThrow(new Error(`the address of Redis ${why}`));
  });

  it.each([
    ['a wrong password', '//:wrong@', null, 'WRONGPASS invalid username-password pair or user is disabled.'],
    ['no password', '//', null, 'NOAUTH Authentication required.'],
    ['a database that is not there', '//:secret@', '/99', 'ERR DB index is out of range'],
  ])('says so when there is %s', async (_, login, database, why) => {
    const guarded = await other({ password: 'secret' });
    const url = guarded.url.replace('//:secret@', login) + (database ?? '');
    const client = make(ONE_TRY, url);
    expect(await failure(client.connect())).toBe(why);
    expect(client.status).toBe('end');
  });

  const DENIED =
    'DENIED Redis is running in protected mode because protected mode is enabled and no password is set for the default user.';
  it.each<[string, Trouble, RegExp]>([
    ['is loading its data', { error: 'LOADING Redis is loading the dataset in memory' }, /^LOADING Redis is/],
    ['has too many clients', { error: 'ERR max number of clients reached' }, /^ERR max number of clients/],
    ['turns strangers away', { error: DENIED }, /^DENIED Redis is running in protected mode/],
    ['hangs up', 'cut', /^Redis closed the connection$/],
    ['is something else', { raw: 'HTTP/1.1 400 Bad Request\r\n\r\n' }, new RegExp(`^${NOT_REDIS}$`)],
    // As a connection from a port to itself does.
    ['repeats what it is told', { raw: encodeReply(['EXISTS', 'zekktris:']) }, new RegExp(`^${NOT_REDIS}$`)],
  ])('is not ready when Redis %s', async (_, trouble, why) => {
    redis.trouble = () => trouble;
    const client = make(ONE_TRY);
    expect(await failure(client.connect())).toMatch(why);
    // The others go on trying, and have it as soon as Redis is there.
    const patient = make();
    await until('two tries', () => redis.accepted >= 3);
    expect(patient.status).not.toBe('ready');
    redis.trouble = null;
    await until('a connection', () => patient.status === 'ready');
  });

  it('goes on with a Redis that cannot save its data', async () => {
    const full = { error: "MISCONF Redis is configured to save RDB snapshots, but it's currently unable to" };
    // PING as well: it isn't well.
    redis.trouble = ([name]) => (name === 'SET' || name === 'PING' ? full : undefined);
    const client = await connected();
    expect(await client.exists('a')).toBe(0);
    expect(await client.publish('bus', 'news')).toBe(0);
    expect(await failure(client.set('a', '1', 'EX', 5))).toMatch(/^MISCONF/);
  });

  it('has ten seconds until it is ready, or what the caller says', async () => {
    holdTime();
    redis.pause();
    const [patient, hasty] = [make(ONE_TRY), make({ ...ONE_TRY, connectTimeout: 3000 })];
    const why: string[] = [];
    for (const client of [patient, hasty]) void failure(client.connect()).then((message) => why.push(message));
    await pass(2999);
    expect(why).toEqual([]);
    await pass(1);
    expect(why).toEqual([TOO_LATE]);
    await pass(6999);
    expect(why).toEqual([TOO_LATE]);
    await pass(1);
    expect(why).toEqual([TOO_LATE, TOO_LATE]);
  });

  describe('over TLS', () => {
    const authority = makeAuthority('Test authority');
    beforeAll(() => {
      world.authority = authority.cert;
    });
    const at = (server: FakeRedis, host: string) => server.url.replace('127.0.0.1', host);

    it.each([
      ['localhost', { dns: 'localhost' }, ['localhost']],
      ['127.0.0.1', { ip: '127.0.0.1' }, []], // an address can't be asked for
    ])('reaches %s, and says which name it wants', async (host, subject, names) => {
      const wanted: string[] = [];
      const SNICallback = (name: string, done: (err: null) => void) => (wanted.push(name), done(null));
      const secure = await other({ password: 'secret', tls: { ...makeCertificate(authority, subject), SNICallback } });
      expect(secure.url).toMatch(/^rediss:/);
      const client = await connected(USUAL, at(secure, host));
      expect(await client.set('a', '1', 'EX', 5)).toBe('OK');
      expect(wanted).toEqual(names);
    });

    it.each([
      ['for another host', makeCertificate(authority, { dns: 'example.com', ip: '192.0.2.1' })],
      ['that has run out', makeCertificate(authority, { dns: 'localhost', ip: '127.0.0.1' }, -1)],
      ['from nobody', makeCertificate(makeAuthority('Nobody'), { dns: 'localhost', ip: '127.0.0.1' })],
    ])('tells its password to nobody with a certificate %s', async (_, tls) => {
      const secure = await other({ password: 'secret', tls });
      for (const host of ['localhost', '127.0.0.1']) {
        expect(await failure(make(ONE_TRY, at(secure, host)).connect())).toMatch(/certificate/i);
      }
      expect(secure.heard).toEqual([]);
    });
  });
});

describe('commands', () => {
  it('are answered in the shape that their callers read', async () => {
    const client = await connected();
    expect(await client.ping()).toBe('PONG');
    expect(await client.set('a', 'ü\r\n$5', 'PX', 5000, 'NX')).toBe('OK');
    expect(await client.set('a', 'x', 'EX', 5, 'NX')).toBeNull();
    expect(await client.get('a')).toBe('ü\r\n$5');
    expect(await client.exists('a')).toBe(1);
    expect(await client.pexpire('a', 9000)).toBe(1);
    expect(await client.getdel('a')).toBe('ü\r\n$5');
    expect(await client.getdel('a')).toBeNull();
    expect(await client.hset('h', '__proto__', '1')).toBe(1);
    expect(await client.hset('h', 'x', '2')).toBe(1);
    expect(await client.hset('h', 'x', '3')).toBe(0);
    expect(await client.hget('h', 'x')).toBe('3');
    expect(Object.entries(await client.hgetall('h'))).toEqual([['__proto__', '1'], ['x', '3']]);
    expect(await client.hgetall('nobody')).toEqual({});
    expect(await client.hdel('h', 'x')).toBe(1);
    // Looks like an event, and isn't one on this connection.
    redis.call('SADD', 's', 'message', 'bus', '1');
    expect(await client.spop('s', 25)).toEqual(['message', 'bus', '1']);
    expect(await client.spop('s', 25)).toEqual([]);
    expect(await client.publish('bus', 'x')).toBe(0);
    expect(await client.del('h', 'a')).toBe(1);
    expect(await failure(client.eval('return 1', 0))).toBe(
      'ERR Error compiling script (the stand-in does not know it)',
    );
    expect(redis.accepted).toBe(1);
  });

  it('go out together in a pipeline, and each has a result of its own', async () => {
    redis.call('SET', 'text', 'x');
    const client = await connected();
    const all = client.pipeline().hset('h', 'a', '1').hget('text', 'a').hgetall('h').hget('h', 'b');
    const wrong = new Error('WRONGTYPE Operation against a key holding the wrong kind of value');
    expect(await all.exec()).toEqual([[null, 1], [wrong], [null, { a: '1' }], [null, null]]);
    expect(await client.pipeline().exec()).toEqual([]);
  });

  it('happen together in a transaction, or not at all', async () => {
    const client = await connected();
    const change = (value: string) =>
      client.multi().hset('h', 'a', value).hdel('h', 'b').pexpire('h', 9000).hgetall('h').exec();
    expect(await change('1')).toEqual([[null, 1], [null, 0], [null, 1], [null, { a: '1' }]]);
    const names = redis.heard.slice(1).map(([name]) => name);
    expect(names).toEqual(['MULTI', 'HSET', 'HDEL', 'PEXPIRE', 'HGETALL', 'EXEC']);

    redis.trouble = ([name]) => (name === 'HDEL' ? { error: 'OOM command not allowed' } : undefined);
    expect(await failure(change('2'))).toBe('OOM command not allowed');
    redis.trouble = null;

    // The connection ends in the middle.
    redis.trouble = ([name]) => (name === 'PEXPIRE' ? 'cut' : undefined);
    expect(await failure(change('3'))).toBe(LOST);
    redis.trouble = null;
    expect(redis.call('HGET', 'h', 'a')).toBe('1');
  });

  it.each([Infinity, 1, 5])('may be a thousand at once, answered in pieces of %d bytes', async (pieces) => {
    const client = await connected();
    redis.pieces = pieces;
    const all = Array.from({ length: 1000 }, (_, i) => i);
    const answers = await Promise.all(
      all.map(async (i) => {
        await client.set(`key ${i}`, `value ${i}`, 'EX', 60);
        return client.get(`key ${i}`);
      }),
    );
    expect(answers).toEqual(all.map((i) => `value ${i}`));
  });
});

/** The answers may be about people's sign-ins. */
describe('an answer is for the one who asked', () => {
  beforeEach(() => {
    for (const key of ['a', 'b', 'c']) {
      redis.call('SET', key, `of ${key}`);
      redis.call('HSET', 'h', key, `of ${key}`);
    }
  });

  it('also when the one before came too late', async () => {
    holdTime();
    redis.trouble = (command) => (command[1] === 'a' ? { delayMs: 1500 } : undefined);
    const client = await connected(FAST);
    const late = failure(client.get('a'));
    await until('Redis to hear it', () => redis.calls('GET').length === 1);
    await pass(1000);
    expect(await late).toBe(TOO_LATE);
    const next = client.get('b');
    await pass(500);
    expect(await next).toBe('of b');
    expect(redis.accepted).toBe(1);
  });

  it('also when the connection ended in the middle of a pipeline', async () => {
    const client = await connected();
    redis.trouble = (command) => (command[2] === 'b' ? 'cut' : undefined);
    const all = client.pipeline().hget('h', 'a').hget('h', 'b').hget('h', 'c');
    expect(await all.exec()).toEqual([[null, 'of a'], [new Error(LOST)], [new Error(LOST)]]);
    await until('a connection', () => client.status === 'ready');
    expect(await client.hget('h', 'c')).toBe('of c');
    // Nor is the rest of it sent again.
    expect(redis.calls('HGET')).toEqual([['h', 'a'], ['h', 'b'], ['h', 'c']]);
  });

  it('also after nonsense', async () => {
    const nonsense = once({ raw: '?\r\n' });
    redis.trouble = (command) => (command[1] === 'b' ? nonsense() : undefined);
    const client = await connected();
    expect(await Promise.all(['a', 'b', 'c'].map((key) => client.get(key)))).toEqual(['of a', 'of b', 'of c']);
    expect(redis.accepted).toBe(2);
  });

  it('and one that nobody asked for ends the connection', async () => {
    const two = once({ raw: '$4\r\nof a\r\n$4\r\nof b\r\n' });
    redis.trouble = (command) => (command[1] === 'a' ? two() : undefined);
    const client = await connected();
    expect(await client.get('a')).toBe('of a');
    await until('a new connection', () => redis.accepted === 2 && client.status === 'ready');
    expect(await client.get('c')).toBe('of c');
  });
});

describe('when Redis goes away', () => {
  it.each<[string, Trouble, string | null]>([
    ['a command is sent again, so that nobody notices a short break', 'cut', '1'],
    ['even if only its answer was lost', 'cut after', null],
  ])('%s', async (_, trouble, answer) => {
    redis.call('SET', 'a', '1');
    const cut = once(trouble);
    redis.trouble = ([name]) => (name === 'GETDEL' ? cut() : undefined);
    const client = await connected();
    expect(await client.getdel('a')).toBe(answer);
    expect(redis.calls('GETDEL')).toHaveLength(2);
  });

  it.each([0, 1, 3])('but no more than %d times', async (times) => {
    redis.trouble = ([name]) => (name === 'GETDEL' ? 'cut' : undefined);
    const client = await connected({ ...USUAL, maxRetriesPerRequest: times });
    expect(await failure(client.getdel('a'))).toBe(LOST);
    expect(redis.calls('GETDEL')).toHaveLength(times + 1);
  });

  it('and not after its caller has given it up', async () => {
    holdTime();
    const client = await connected(FAST);
    redis.pause();
    const news = failure(client.publish('bus', 'news of yesterday'));
    await pass(999);
    redis.cut(); // on its way again, and still nobody answers
    await until('its end', () => client.status === 'reconnecting');
    await pass(1);
    expect(await news).toBe(TOO_LATE);
    redis.resume();
    await pass(50);
    await until('a connection', () => client.status === 'ready');
    await client.ping();
    expect(redis.calls('PUBLISH')).toEqual([]);
  });

  it('a command that comes before the first try has ended waits for it', async () => {
    const client = make();
    expect(await Promise.all([client.set('a', '1', 'EX', 9), client.get('a')])).toEqual(['OK', '1']);
    // With nobody there it fails soon, and the next ones at once.
    await redis.stop();
    const late = make();
    expect(await failure(late.get('a'))).toBe(LOST);
    expect(await failure(late.get('a'))).toBe(NOT_CONNECTED);
  });

  it('a command fails at once, for as long as it lasts', async () => {
    const client = await connected();
    // One that is under way, as soon as it turns out that Redis is gone.
    redis.trouble = () => (void redis.stop(), 'cut');
    expect(await failure(client.get('a'))).toBe(LOST);
    redis.trouble = null;
    expect(await failure(client.get('a'))).toBe(NOT_CONNECTED);
    expect(await failure(client.multi().hgetall('a').exec())).toBe(NOT_CONNECTED);
    expect(await client.pipeline().hgetall('a').exec()).toEqual([[new Error(NOT_CONNECTED)]]);
    await redis.listen();
    await until('a connection', () => client.status === 'ready');
    expect(await client.get('a')).toBeNull();
  });

  it('it is tried again after 50 ms, then 100, and so on up to two seconds', async () => {
    holdTime();
    redis.trouble = () => 'cut';
    const client = make();
    for (let tries = 1; tries <= 43; tries++) {
      await until('the end of a try', () => client.status === 'reconnecting');
      await pass(Math.min(tries * 50, 2000) - 1);
      expect([client.status, redis.accepted]).toEqual(['reconnecting', tries]);
      await pass(1);
      await until('the next', () => redis.accepted === tries + 1);
    }
  });

  it('and no sooner when it hangs up on every new connection', async () => {
    holdTime();
    const client = make();
    const hangUp = () => redis.cut();
    client.on('ready', hangUp);
    for (const ms of [50, 100, 150]) {
      await until('its end', () => client.status === 'reconnecting');
      await pass(ms - 1);
      expect(client.status).toBe('reconnecting');
      if (ms === 150) client.off('ready', hangUp);
      await pass(1);
    }
    // One that lasts makes up for them.
    await until('a connection', () => client.status === 'ready');
    await pass(1001);
    redis.cut();
    await until('its end', () => client.status === 'reconnecting');
    await pass(50);
    await until('a connection', () => client.status === 'ready');
  });

  it.each([['listeners', LISTENER], ['the others', FAST]])(
    'without a word, %s notice it within ten seconds',
    async (_, options) => {
      holdTime();
      const client = await connected(options);
      const why: string[] = [];
      client.on('error', (err) => why.push(err.message));
      const ask = () => (options === LISTENER ? client.subscribe('bus') : client.exists('a'));
      await ask();
      for (let i = 1; i <= 3; i++) {
        await pass(5000);
        await until('a sign of life', () => redis.calls('PING').length === i);
        await ask(); // Its answer comes after that one, so both are here now.
      }
      expect(redis.accepted).toBe(1);
      redis.pause();
      await pass(5000);
      await pass(4999);
      expect(client.status).toBe('ready');
      await pass(1);
      await until('its end', () => client.status === 'reconnecting');
      expect(why).toEqual([TOO_LATE]);
      redis.resume();
      await pass(50);
      await until('a connection', () => client.status === 'ready');
      expect(redis.listening('bus')).toBe(options === LISTENER ? 1 : 0);
    },
  );

  it('and comes back, again and again, nothing of the old connections is left', async () => {
    const client = await connected({ ...USUAL, retryStrategy: () => 0 });
    const held = () => process.getActiveResourcesInfo().filter((what) => /^(Timeout|TCP)/.test(what)).length;
    const before = held();
    for (let i = 2; i <= 200; i++) {
      redis.cut();
      await until('a new connection', () => redis.accepted === i && client.status === 'ready');
    }
    await until('the old ones to be gone', () => redis.open === 1 && held() <= before);
  });
});

/** This process was busy, and hasn't read it when the time is up. */
describe('an answer that is here already', () => {
  beforeEach(holdTime);
  const beBusyFor = (ms: number): void => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); // It arrives meanwhile.
    vi.advanceTimersByTime(ms);
  };

  it('is one to a command', async () => {
    const client = await connected(FAST);
    const asked = client.exists('a');
    await until('Redis to answer', () => redis.calls('EXISTS').length === 2);
    beBusyFor(1000);
    expect(await asked).toBe(0);
  });

  it('is a sign of life', async () => {
    const client = await connected();
    await pass(5000);
    await until('Redis to answer', () => redis.calls('PING').length === 1);
    beBusyFor(5000);
    await until('the next question', () => redis.calls('PING').length === 2);
    expect(client.status).toBe('ready');
    expect(redis.accepted).toBe(1);
  });
});

describe('a listener', () => {
  it('waits for the first connection, and hears what is said from then on', async () => {
    await redis.stop();
    const client = make(LISTENER);
    const heard: string[] = [];
    client.on('message', (channel, message) => heard.push(`${channel}: ${message}`));
    let failed = 0;
    client.on('error', () => failed++);
    const listening = client.subscribe('bus');
    await until('some failed tries', () => failed >= 3);
    await redis.listen();
    await listening;
    redis.pieces = 3;
    for (const news of ['one', '', 'ü €\r\n😀']) redis.call('PUBLISH', 'bus', news);
    redis.call('PUBLISH', 'another', 'x');
    await until('the last', () => heard.length === 3);
    expect(heard).toEqual(['bus: one', 'bus: ', 'bus: ü €\r\n😀']);
  });

  it('is not ready again before it can hear again', async () => {
    const client = await connected(LISTENER);
    await client.subscribe('bus');
    const why: string[] = [];
    client.on('error', (err) => why.push(err.message));
    redis.trouble = ([name]) => (name === 'SUBSCRIBE' ? { error: 'NOPERM no permissions' } : undefined);
    redis.cut();
    await until('two refusals', () => why.length >= 3);
    expect([...new Set(why)]).toEqual(['Redis closed the connection', 'NOPERM no permissions']);
    expect(client.status).not.toBe('ready');
    redis.trouble = null;
    const listening = new Promise((resolve) => client.once('ready', () => resolve(redis.listening('bus'))));
    expect(await listening).toBe(1);
  });

  it('hears of a refusal', async () => {
    redis.trouble = ([name]) => (name === 'SUBSCRIBE' ? { error: 'NOPERM no permissions' } : undefined);
    expect(await failure(make(LISTENER).subscribe('bus'))).toBe('NOPERM no permissions');
  });

  it('gets a message that comes along with the yes', async () => {
    const both = Buffer.concat([encodeReply(['subscribe', 'bus', 1]), encodeReply(['message', 'bus', 'x'])]);
    redis.trouble = ([name]) => (name === 'SUBSCRIBE' ? { raw: both } : undefined);
    const client = make(LISTENER);
    const heard: string[] = [];
    client.on('message', (_channel, message) => heard.push(message));
    await client.subscribe('bus');
    await until('it', () => heard.length === 1);
    expect(redis.accepted).toBe(1);
  });
});

describe('the end', () => {
  it('waits for what is under way, and is one', async () => {
    holdTime();
    redis.call('SET', 'a', '1');
    const client = await connected();
    redis.pause();
    const asked = client.get('a');
    const quit = client.quit();
    expect(await failure(client.get('a'))).toBe(NOT_CONNECTED);
    redis.resume();
    expect(await asked).toBe('1');
    await quit;
    expect(client.status).toBe('end');
    await until('silence', () => redis.open === 0);
    await pass(60_000);
    expect(redis.accepted).toBe(1);
  });

  it('comes after a second if Redis hangs, and at once if it is away', async () => {
    holdTime();
    const [one, two] = [await connected(), await connected(LISTENER)];
    await two.subscribe('bus');
    redis.pause();
    let over = 0;
    for (const client of [one, two]) void client.quit().then(() => over++);
    await pass(999);
    expect(over).toBe(0);
    await pass(1);
    await until('the end', () => over === 2);

    redis.resume();
    const three = await connected();
    await redis.stop();
    await until('its absence', () => three.status === 'reconnecting');
    await three.quit();
    await redis.listen();
    await pass(50); // when it would have tried again
    expect(three.status).toBe('end');
  });

  it('can also come at once, and then what is under way fails', async () => {
    const client = await connected();
    redis.pause();
    const asked = failure(client.get('a'));
    client.disconnect();
    expect(await asked).toBe(LOST);
    expect(await failure(client.get('a'))).toBe(NOT_CONNECTED);
  });

  it('need not be for good', async () => {
    const client = await connected();
    expect(await failure(client.connect())).toBe('Redis is connected already, or about to be');
    client.disconnect();
    await client.connect();
    expect(await client.ping()).toBe('PONG');
  });

  it('is no error, unlike the others', async () => {
    const client = make();
    const seen: string[] = [];
    client.on('ready', () => seen.push('ready'));
    client.on('error', (err) => seen.push(err.message));
    client.on('close', () => seen.push('close'));
    await until('a connection', () => seen.length === 1);
    redis.cut();
    await until('a new one', () => seen.length === 4);
    await client.quit();
    await until('the last word', () => seen.length === 5);
    expect(seen).toEqual(['ready', 'Redis closed the connection', 'close', 'ready', 'close']);
  });
});

it('shows nobody a password, a key or a value', async () => {
  const guarded = await other({ password: 'the password' });
  guarded.call('SET', 'the key', 'the value');
  const client = await connected(USUAL, guarded.url);
  const refused = await client.hget('the key', 'the field').catch((err: Error) => err);
  guarded.pause();
  void client.set('the key', 'the value', 'EX', 5).catch(() => undefined);
  const shown = [client, refused].map((what) => inspect(what, { depth: 20, showHidden: true }));
  expect(shown.join() + JSON.stringify(client)).not.toMatch(/the (password|key|value|field)/);
  expect(shown[1]).toContain('WRONGTYPE');
});

// Each of them has a client of its own, made when it is loaded or first used.
const shared = await FakeRedis.start();
vi.stubEnv('REDIS_URL', shared.url);
const { RateLimiter } = await import('../src/lib/rateLimit');
const { blacklistSession, isSessionBlacklisted } = await import('../src/auth/session-blacklist');
const { quickLoginStore } = await import('../src/auth/quick-login-store');
const { deviceLoginStore } = await import('../src/auth/device-login-store');
const { challengeStore } = await import('../src/auth/webauthn-challenges');
const { recallRotatedToken, rememberRotatedToken } = await import('../src/auth/refresh-replay');
const { cachedResolveEmbed } = await import('../src/services/embedCache');
const { createRedisEventBus } = await import('../src/gateway/redis-bus');
vi.unstubAllEnvs();

// Each of them finds none before it.
it('of several login codes asked for at the same moment one is good', async () => {
  const minter = { userId: '7', sessionId: '8' };
  const several = async () => (await Promise.all([1, 2, 3].map(() => quickLoginStore.create(minter)))).map(({ code }) => code);
  const good = async (codes: string[]) => (await Promise.all(codes.map((code) => quickLoginStore.consume(code)))).filter((whose) => whose !== null);
  expect(await good(await several())).toHaveLength(1);
  const codes = await several();
  await quickLoginStore.cancel('7');
  expect(await good(codes)).toHaveLength(0);
});

describe('without Redis', () => {
  const REFUSED = 'refused';
  const limiter = new RateLimiter(1, 60_000, 'test');
  const bus = createRedisEventBus(shared.url);
  const preview = (title: string) => async () => ({ title }) as MessageEmbedJson;
  let links = 0;

  /** What they do, and what comes of it with Redis and without. */
  const parts: Array<[string, () => Promise<unknown>, unknown, unknown]> = [
    // Each process counts by itself meanwhile.
    [
      'the rate limits go on',
      async () => {
        await limiter.consume('someone');
        return (await limiter.consume('someone')).ok;
      },
      false,
      false,
    ],
    // Nobody is kept out because it is missing.
    [
      'a session that was ended lives on until its token runs out',
      async () => {
        await blacklistSession(7n);
        return isSessionBlacklisted(7n);
      },
      true,
      false,
    ],
    [
      'the previews of links are fetched each time',
      async () => {
        const link = `https://example.com/${links++}`;
        await cachedResolveEmbed(link, preview('first'));
        return cachedResolveEmbed(link, preview('second'));
      },
      { title: 'first' },
      { title: 'second' },
    ],
    ['the event bus says that it is not well', () => bus.health(), true, false],
    // Nobody is let in because it is missing.
    [
      'no login code is good',
      async () => quickLoginStore.consume((await quickLoginStore.create({ userId: '7', sessionId: '8' })).code),
      { userId: '7', sessionId: '8' },
      REFUSED,
    ],
    [
      'no other device logs in',
      async () => {
        const nothing = { declaredName: null, userAgent: null, ipAddress: null, locale: null };
        const { deviceCode } = await deviceLoginStore.start({ ...nothing, platform: 'web' });
        return deviceLoginStore.poll(deviceCode);
      },
      { status: 'pending', interval: 5 },
      REFUSED,
    ],
    [
      'no passkey is taken',
      async () => {
        await challengeStore.put('id', 'challenge');
        return challengeStore.take('id');
      },
      'challenge',
      REFUSED,
    ],
    [
      'a refresh whose answer got lost is not made up for',
      async () => {
        const lost = { supersededToken: 'old', userAgent: 'test' };
        await rememberRotatedToken({ ...lost, issuedToken: 'new', ttlSeconds: 60 });
        return (await recallRotatedToken(lost))?.token ?? null;
      },
      'new',
      null,
    ],
  ];
  const outcome = (ask: () => Promise<unknown>): Promise<unknown> => ask().catch(() => REFUSED);
  const allWork = () =>
    Promise.all(
      parts.map(([what, ask, answer]) =>
        until(what, async () => inspect(await outcome(ask)) === inspect(answer)),
      ),
    );

  beforeAll(allWork);
  afterEach(async () => {
    vi.useRealTimers();
    shared.resume();
    if (shared.open === 0) await shared.listen();
    await allWork();
  });
  afterAll(async () => {
    await bus.close();
    await shared.stop();
  });

  describe('because it hangs', () => {
    it.each(parts)('%s, after a second per question', async (_, ask, _answer, without) => {
      holdTime();
      shared.pause();
      let came: unknown = 'nothing';
      void outcome(ask).then((it) => (came = it));
      await pass(999);
      expect(came).toBe('nothing');
      for (let i = 0; i < 4 && came === 'nothing'; i++) await pass(1000);
      expect(came).toEqual(without);
    });
  });

  it.each(parts)('because it is gone: %s, at once', async (_, ask, _answer, without) => {
    await shared.stop();
    expect(await outcome(ask)).toEqual(without); // which may be how it is noticed
    let came: unknown = 'nothing';
    void outcome(ask).then((it) => (came = it));
    await new Promise((resolve) => setImmediate(resolve));
    expect(came).toEqual(without);
  });
});
