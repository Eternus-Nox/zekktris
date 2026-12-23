/**
 * lib/smtp.ts against a mail server that is as strict as real ones can be
 * (test/helpers/mailServer.ts), and against some that aren't mail servers at all.
 */
import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from 'vitest';
import type { Socket } from 'node:net';
import type { ConnectionOptions, TLSSocket } from 'node:tls';

const world = vi.hoisted(() => ({
  /** What name servers know. mail.example.com is ::1 as well, where nobody
      listens. */
  names: {
    'mail.example.com': [
      { address: '::1', family: 6 },
      { address: '127.0.0.1', family: 4 },
    ],
  } as Record<string, Array<{ address: string; family: number }>>,
  /** The authority that Node trusts. */
  authority: '',
  /** Where the test's server seems to be, if not on this machine. */
  address: '',
  isOutOfReach: false,
  /** The client's end of every connection, below the encryption. */
  sockets: [] as Socket[],
}));
/** Lets a socket say that its other end is where the test wants it. */
const pretend = vi.hoisted(() => <T extends Socket>(socket: T): T => {
  if (world.address) {
    const remoteFamily = world.address.includes(':') ? 'IPv6' : 'IPv4';
    Object.defineProperty(socket, 'remoteAddress', { value: world.address });
    Object.defineProperty(socket, 'remoteFamily', { value: remoteFamily });
  }
  return socket;
});
vi.mock('../src/lib/resolveHost', () => ({
  resolveHost: async (name: string) => {
    if (!world.names[name]) throw new Error('no such name');
    return world.names[name];
  },
}));
vi.mock('node:tls', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:tls')>();
  const connect = (options: ConnectionOptions) =>
    pretend(real.connect({ ca: world.authority, ...options }));
  return { ...real, connect };
});
vi.mock('node:net', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:net')>();
  const connect = (options: import('node:net').NetConnectOpts) => {
    const socket = world.isOutOfReach ? new real.Socket() : real.connect(options);
    world.sockets.push(socket);
    return pretend(socket);
  };
  return { ...real, connect };
});

import { MailClient, type MailServer } from '../src/lib/smtp';
import { makeAuthority, makeCertificate } from './certificates';
import { dice } from './helpers/dice';
import {
  startMailServer,
  type MailServerOptions,
  type Talk,
  type TestMailServer,
} from './helpers/mailServer';

const LETTER = {
  from: 'no-reply@example.com',
  to: 'sam@example.org',
  message: 'Subject: Hello\r\n\r\nHi Sam\r\n',
};
const letters = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ ...LETTER, to: `sam${i}@example.org` }));
const USER = { name: 'relay-user', pass: 'pässword=/+ of 1' };
const AUTH = { user: USER.name, pass: USER.pass };
const base64 = (text: string): string => Buffer.from(text).toString('base64');

const servers: TestMailServer[] = [];
async function serve(options: MailServerOptions = {}): Promise<TestMailServer> {
  const server = await startMailServer(options);
  servers.push(server);
  return server;
}
const clientOf = ({ port }: { port: number }, more: Partial<MailServer> = {}): MailClient =>
  new MailClient({ host: '127.0.0.1', port, secure: false, ...more });

interface Failure extends Error {
  code: string;
  responseCode?: number;
}
const failureOf = (sending: Promise<void>): Promise<Failure> =>
  sending.then(
    () => Promise.reject(new Error('it was sent')),
    (err: Failure) => err,
  );
/** What the server heard, without the name of this machine. */
const heardBy = (server: TestMailServer): string[] =>
  server.heard.map((line) => line.replace(/(EHLO|HELO) .*/, '$1'));
/** Without time passing, which some tests hold. */
async function until(what: () => boolean): Promise<void> {
  for (let i = 0; !what(); i++) {
    if (i > 20_000) throw new Error('it never came to that');
    await new Promise((resolve) => setImmediate(resolve));
  }
}
const holdTime = (): void => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

const authority = makeAuthority('Test authority');
const good = makeCertificate(authority, { dns: 'mail.example.com', ip: '127.0.0.1' });
beforeAll(() => {
  world.authority = authority.cert;
});
afterEach(async () => {
  vi.useRealTimers();
  Object.assign(world, { address: '', isOutOfReach: false });
  const wrongs = servers.flatMap((server) => server.wrongs);
  await Promise.all(servers.splice(0).map((server) => server.close()));
  expect(wrongs).toEqual([]);
});

describe('handing over a mail', () => {
  it('does it in the order of RFC 5321', async () => {
    const server = await serve();
    await clientOf(server).send(LETTER);
    expect(heardBy(server)).toEqual([
      '1 EHLO',
      '1 MAIL FROM:<no-reply@example.com>',
      '1 RCPT TO:<sam@example.org>',
      '1 DATA',
      '1 .',
    ]);
    expect(server.mails).toEqual([{ ...LETTER, connection: 1, encrypted: false, user: null }]);
  });

  it('brings every line through, whatever dots it starts with', async () => {
    const server = await serve();
    const message = '.\r\n..\r\n\r\n.x\r\nx.\r\n...\r\n .\r\n.\r\n';
    await clientOf(server).send({ ...LETTER, message });
    expect(server.mails.map((mail) => mail.message)).toEqual([message]);
  });

  it.each([
    ['mail.example.com', 'mail.example.com'],
    // A container's.
    ['f3a1b2c3d4e5', '[127.0.0.1]'],
    ['my_server.example.com', '[127.0.0.1]'],
    ['192.0.2.7', '[127.0.0.1]'],
    ['', '[127.0.0.1]'],
  ])('on a machine called "%s", says that it is %s', async (hostname, name) => {
    vi.resetModules();
    vi.doMock('node:os', async (importOriginal) => ({
      ...(await importOriginal<typeof import('node:os')>()),
      hostname: () => hostname,
    }));
    const { MailClient: OtherClient } = await import('../src/lib/smtp');
    vi.doUnmock('node:os');
    const server = await serve();
    await new OtherClient({ host: '127.0.0.1', port: server.port, secure: false }).send(LETTER);
    expect(server.heard[0]).toBe(`1 EHLO ${name}`);
  });

  it('talks to servers from before there was EHLO', async () => {
    const server = await serve({
      answer: (line) => (/^EHLO/.test(line) ? '502 what?' : undefined),
    });
    await clientOf(server, { auth: AUTH }).send(LETTER);
    expect(heardBy(server).slice(0, 3)).toEqual([
      '1 EHLO',
      '1 HELO',
      '1 MAIL FROM:<no-reply@example.com>',
    ]);
    expect(server.mails).toHaveLength(1);
  });

  it('tries every address of a name', async () => {
    const server = await serve();
    await clientOf(server, { host: 'mail.example.com' }).send(LETTER);
    expect(server.mails).toHaveLength(1);
  });

  it('finds a name that only the system knows', async () => {
    const server = await serve();
    await clientOf(server, { host: 'localhost' }).send(LETTER);
    expect(server.mails).toHaveLength(1);
  });

  it.each([
    ['a line feed alone', { message: 'Subject: x\r\n\r\na\n.\nMAIL FROM:<eve@example.net>\r\n' }],
    ['a carriage return alone', { message: 'Subject: x\r\n\r\na\r.\rb\r\n' }],
    ['a NUL', { message: 'a\0b\r\n' }],
    ['more than ASCII', { message: 'Grüße\r\n' }],
    ['a line of 999', { message: `${'x'.repeat(999)}\r\n` }],
    ['no end to its last line', { message: 'a\r\nb' }],
    ['two lines as the recipient', { to: 'sam@example.org>\r\nRCPT TO:<eve@example.net' }],
    ['more than a recipient', { to: 'sam@example.org> SIZE=1 <x' }],
    ['two lines as the sender', { from: 'a@example.com\nDATA' }],
    ['no recipient', { to: '' }],
  ])('never sends a mail with %s', async (_, wrong) => {
    const server = await serve();
    const failure = await failureOf(clientOf(server).send({ ...LETTER, ...wrong }));
    expect(failure).toMatchObject({ code: 'EMESSAGE', message: 'not a mail that can be sent' });
    expect(server.connections).toBe(0);
  });

  it('takes a line of 998, but not more', async () => {
    const server = await serve();
    const message = `${'x'.repeat(998)}\r\n`;
    await clientOf(server).send({ ...LETTER, message });
    expect(server.mails[0]!.message).toBe(message);
  });
});

describe('encryption', () => {
  it('comes before everything else if the server offers it', async () => {
    const server = await serve({ tls: good, logins: 'PLAIN', user: USER });
    await clientOf(server, { auth: AUTH }).send(LETTER);
    expect(heardBy(server)).toEqual([
      '1 EHLO',
      '1 STARTTLS',
      '1* EHLO',
      `1* AUTH PLAIN ${base64(`\0${USER.name}\0${USER.pass}`)}`,
      '1* MAIL FROM:<no-reply@example.com>',
      '1* RCPT TO:<sam@example.org>',
      '1* DATA',
      '1* .',
    ]);
    expect(server.mails).toMatchObject([{ encrypted: true, user: USER.name }]);
  });

  it('forgets what was said without it', async () => {
    // Someone in between promises logins that the server doesn't have.
    const server = await serve({
      tls: good,
      logins: 'LOGIN',
      user: USER,
      answer: (line, { encrypted }) =>
        /^EHLO/.test(line) && !encrypted ? '250-x\r\n250-STARTTLS\r\n250 AUTH PLAIN' : undefined,
    });
    await clientOf(server, { auth: AUTH }).send(LETTER);
    expect(server.heard).toContain('1* AUTH LOGIN');
    expect(server.mails).toHaveLength(1);
  });

  // With TLS 1.2, the greeting comes in together with the end of the handshake.
  it.each(['TLSv1.2', 'TLSv1.3'] as const)(
    'starts with the first byte if it is told to (%s)',
    async (v) => {
      const server = await serve({
        tls: { ...good, minVersion: v, maxVersion: v },
        secure: true,
        logins: 'PLAIN',
        user: USER,
      });
      await clientOf(server, { secure: true, auth: AUTH }).send(LETTER);
      expect(heardBy(server)[0]).toBe('1* EHLO');
      expect(server.mails).toMatchObject([{ encrypted: true, user: USER.name }]);
    },
  );

  const nobody = makeAuthority('Nobody');
  const wrongCertificates = {
    'is for another host': makeCertificate(authority, { dns: 'example.com', ip: '192.0.2.1' }),
    'has run out': makeCertificate(authority, { dns: 'mail.example.com', ip: '127.0.0.1' }, -1),
    'is from nobody': makeCertificate(nobody, { dns: 'mail.example.com', ip: '127.0.0.1' }),
  };
  describe.each(Object.entries(wrongCertificates))('with a certificate that %s', (_, tls) => {
    it.each(['mail.example.com', '127.0.0.1'])('sends nothing to %s', async (host) => {
      const later = await serve({ tls, logins: 'PLAIN', user: USER });
      const first = await serve({ tls, secure: true, logins: 'PLAIN', user: USER });
      const failures = [
        await failureOf(clientOf(later, { host, auth: AUTH }).send(LETTER)),
        await failureOf(clientOf(first, { host, auth: AUTH, secure: true }).send(LETTER)),
      ];
      expect(failures.map((f) => f.code)).toEqual(['ETLS', 'ETLS']);
      expect(heardBy(later)).toEqual(['1 EHLO', '1 STARTTLS']);
      expect(first.heard).toEqual([]);
    });
  });

  it('takes a certificate for the name, or for the address if there is no name', async () => {
    const send = async (tls: { key: string; cert: string }, host: string): Promise<string> => {
      const server = await serve({ tls });
      return clientOf(server, { host })
        .send(LETTER)
        .then(
          () => 'sent',
          (err: Failure) => err.code,
        );
    };
    const byName = makeCertificate(authority, { dns: 'mail.example.com' });
    const byAddress = makeCertificate(authority, { ip: '127.0.0.1' });
    expect(await send(byName, 'mail.example.com')).toBe('sent');
    expect(await send(byName, '127.0.0.1')).toBe('ETLS');
    expect(await send(byAddress, '127.0.0.1')).toBe('sent');
    expect(await send(byAddress, 'mail.example.com')).toBe('ETLS');
  });

  it('tells the server which name it wants, as many share an address', async () => {
    const wanted: unknown[] = [];
    const server = await serve({
      tls: good,
      answer: (line, { socket }) => {
        if (line === '.') wanted.push((socket as TLSSocket).servername);
        return undefined;
      },
    });
    await clientOf(server, { host: 'mail.example.com' }).send(LETTER);
    await clientOf(server).send(LETTER);
    expect(wanted).toEqual(['mail.example.com', false]);
  });

  it.each([
    ['refuses', () => '454 4.7.0 not now', 454],
    ['hangs up', (talk: Talk) => (talk.socket.destroy(), null), undefined],
    [
      'answers without encryption',
      (talk: Talk) => {
        talk.socket.removeAllListeners('data');
        talk.socket.on('data', () => talk.socket.write('250 ok\r\n'));
        return '220 ready';
      },
      undefined,
    ],
  ])('goes no further when the server offers it and then %s', async (_, answer, number) => {
    const server = await serve({
      logins: 'PLAIN',
      answer: (line, talk) =>
        /^EHLO/.test(line)
          ? '250-x\r\n250-STARTTLS\r\n250 AUTH PLAIN'
          : line === 'STARTTLS'
            ? answer(talk)
            : undefined,
    });
    const failure = await failureOf(clientOf(server, { auth: AUTH }).send(LETTER));
    // Hung up on the question itself, or in the handshake.
    expect(['ETLS', 'ECONNECTION']).toContain(failure.code);
    expect(failure.responseCode).toBe(number);
    expect(heardBy(server).filter((line) => !line.includes('QUIT'))).toEqual([
      '1 EHLO',
      '1 STARTTLS',
    ]);
  });

  describe('when someone on the way takes the offer out', () => {
    const stripped = {
      'the offer': (line: string) =>
        /^EHLO/.test(line) ? '250-x\r\n250 AUTH PLAIN LOGIN' : undefined,
      'all of EHLO': (line: string) => (/^EHLO/.test(line) ? '500 what?' : undefined),
    };
    beforeEach(() => {
      world.address = '203.0.113.7';
    });
    it.each(Object.entries(stripped))('says nothing more without %s', async (_, answer) => {
      const server = await serve({ tls: good, logins: 'PLAIN', user: USER, answer });
      for (const auth of [AUTH, undefined]) {
        server.heard.length = 0;
        const failure = await failureOf(clientOf(server, { auth }).send(LETTER));
        expect(failure.code).toBe('ETLS');
        await until(() => server.open === 0);
        expect(heardBy(server).map((line) => line.slice(2))).toEqual(
          _ === 'the offer' ? ['EHLO', 'QUIT'] : ['EHLO', 'HELO', 'QUIT'],
        );
      }
    });

    it('does send with it', async () => {
      const server = await serve({ tls: good, logins: 'PLAIN', user: USER });
      await clientOf(server, { auth: AUTH }).send(LETTER);
      expect(server.mails).toHaveLength(1);
    });
  });

  it.each([
    // This machine, and the private networks from end to end.
    '127.0.0.1',
    '10.0.0.1',
    '10.255.255.254',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.0.1',
    '192.168.255.254',
    '169.254.0.1',
    '100.64.0.1',
    '100.127.255.254',
    '::1',
    'fc00::1',
    'fdff::1',
    'fe80::1',
    '::ffff:192.168.0.1',
  ])('is not asked of a server at %s', async (address) => {
    world.address = address;
    const server = await serve({ logins: 'PLAIN', user: USER });
    await clientOf(server, { auth: AUTH }).send(LETTER);
    expect(server.mails).toHaveLength(1);
  });

  it.each([
    // Their neighbours.
    '126.255.255.254',
    '128.0.0.1',
    '9.255.255.254',
    '11.0.0.1',
    '172.15.255.254',
    '172.32.0.1',
    '192.167.255.254',
    '192.169.0.1',
    '169.253.255.254',
    '169.255.0.1',
    '100.63.255.254',
    '100.128.0.1',
    '::2',
    'fbff::1',
    'fe00::1',
    'fec0::1',
    '2001:db8::1',
    '::ffff:203.0.113.7',
    // 10.0.0.1, but behind a gateway from IPv6 to IPv4 (RFC 6052).
    '64:ff9b::a00:1',
  ])('is asked of a server at %s', async (address) => {
    world.address = address;
    const server = await serve({ logins: 'PLAIN', user: USER });
    const failure = await failureOf(clientOf(server, { auth: AUTH }).send(LETTER));
    expect(failure.code).toBe('ETLS');
    expect(heardBy(server).filter((line) => !line.includes('QUIT'))).toEqual(['1 EHLO']);
  });

  it.each([
    ['a whole answer', '250-x\r\n250 AUTH PLAIN\r\n'],
    ['the start of one', '250-AUTH PLAIN\r\n'],
    ['the start of a line', '250-'],
    ['a single letter', '2'],
  ])('ends when there is %s behind the answer to STARTTLS', async (_, more) => {
    const server = await serve({
      tls: good,
      logins: 'PLAIN',
      user: USER,
      answer: (line, { encrypted, socket }) => {
        if (line !== 'STARTTLS' || encrypted) return undefined;
        socket.write(`220 ready\r\n${more}`);
        return null;
      },
    });
    const failure = await failureOf(clientOf(server, { auth: AUTH }).send(LETTER));
    expect(failure).toMatchObject({
      code: 'EPROTOCOL',
      message: 'the mail server spoke out of turn',
    });
    await until(() => server.open === 0);
    expect(heardBy(server)).toEqual(['1 EHLO', '1 STARTTLS']);
  });
});

describe('logging in', () => {
  const words = (server: TestMailServer): string[] =>
    server.heard
      .filter((line) => line.includes('AUTH'))
      .map((line) => line.split(' ').slice(1, 3).join(' '));

  it.each([
    ['PLAIN', 'PLAIN'],
    ['LOGIN', 'LOGIN'],
    // Gmail's, Microsoft's, Postmark's.
    ['LOGIN PLAIN XOAUTH2 PLAIN-CLIENTTOKEN OAUTHBEARER XOAUTH', 'PLAIN'],
    ['LOGIN XOAUTH2', 'LOGIN'],
    ['CRAM-MD5 PLAIN', 'PLAIN'],
    ['login plain', 'PLAIN'],
  ])('to a server that offers %s, with %s', async (logins, way) => {
    const server = await serve({ tls: good, logins, user: USER });
    await clientOf(server, { auth: AUTH }).send(LETTER);
    expect(words(server)).toEqual([`AUTH ${way}`]);
    expect(server.mails).toMatchObject([{ user: USER.name }]);
  });

  it('reads the offer the way old servers write it', async () => {
    const answer = (line: string) =>
      /^EHLO/.test(line) ? '250-x\r\n250-AUTH=LOGIN\r\n250 SIZE' : undefined;
    const server = await serve({ user: USER, answer });
    await clientOf(server, { auth: AUTH }).send(LETTER);
    expect(server.mails).toMatchObject([{ user: USER.name }]);
  });

  it('does not take the name of a server for an offer', async () => {
    const answer = (line: string) =>
      /^EHLO/.test(line) ? '250-auth login\r\n250 SIZE' : undefined;
    const server = await serve({ answer });
    await clientOf(server, { auth: AUTH }).send(LETTER);
    expect(server.mails).toMatchObject([{ user: null }]);
  });

  it('sends a long password in a line of its own', async () => {
    // The command may have 510 characters (RFC 5321 4.5.3.1.4): 374 bytes in
    // base64 are 500, and there are 11 in front of them.
    for (const [bytes, lines] of [
      [372, 1],
      [373, 2],
      [2000, 2],
    ] as const) {
      const user = { name: 'u', pass: 'p'.repeat(bytes - 3) };
      const server = await serve({ logins: 'PLAIN', user });
      await clientOf(server, { auth: { user: user.name, pass: user.pass } }).send(LETTER);
      expect(server.mails).toMatchObject([{ user: 'u' }]);
      expect(server.heard.findIndex((line) => line.includes('MAIL')) - 1).toBe(lines);
    }
  });

  it('a server that offers no login gets the mail without one, and has its say', async () => {
    const open = await serve();
    await clientOf(open, { auth: AUTH }).send(LETTER);
    expect(open.mails).toMatchObject([{ user: null }]);
    const strict = await serve({ user: USER });
    const failure = await failureOf(clientOf(strict, { auth: AUTH }).send(LETTER));
    expect(failure).toMatchObject({ code: 'EENVELOPE', responseCode: 530 });
    expect(strict.mails).toEqual([]);
  });

  it('gives up if it knows none of the ways', async () => {
    const server = await serve({ logins: 'XOAUTH2 CRAM-MD5 PLAIN-CLIENTTOKEN', user: USER });
    const failure = await failureOf(clientOf(server, { auth: AUTH }).send(LETTER));
    expect(failure).toMatchObject({ code: 'EAUTH' });
    expect(failure.responseCode).toBeUndefined();
    expect(words(server)).toEqual([]);
  });

  it('never tells a user or a password, wherever it goes wrong', async () => {
    const plain = [USER.name, USER.pass, `\0${USER.name}\0${USER.pass}`];
    const secrets = [...plain, ...plain.map(base64)];
    const steps = {
      PLAIN: [(line: string) => line.startsWith('AUTH PLAIN')],
      LOGIN: [
        (line: string) => line === 'AUTH LOGIN',
        (line: string) => line === base64(USER.name),
        (line: string) => line === base64(USER.pass),
      ],
    };
    for (const [logins, lines] of Object.entries(steps)) {
      for (const isStep of lines) {
        const server = await serve({
          logins,
          user: USER,
          // Servers do repeat what they were told.
          answer: (line) => (isStep(line) ? `535 5.7.8 not with ${line}` : undefined),
        });
        const failure = await failureOf(clientOf(server, { auth: AUTH }).send(LETTER));
        expect(failure).toMatchObject({ code: 'EAUTH', responseCode: 535 });
        const told = `${failure.stack} ${JSON.stringify(Object.getOwnPropertyDescriptors(failure))}`;
        for (const secret of secrets) expect(told).not.toContain(secret);
        expect(server.mails).toEqual([]);
      }
    }
  });
});

describe('what the server says', () => {
  /** All of it as given, byte by byte if wanted. */
  const saying = (greeting: string, inBytes = false): MailServerOptions => ({
    answer: (line, { socket }) => {
      if (line !== '') return undefined;
      for (const piece of inBytes ? greeting : [greeting]) socket.write(piece, 'latin1');
      return null;
    },
  });

  it.each([
    ['in several lines', '220-welcome\r\n220-to\r\n220 us\r\n'],
    ['without a text', '220\r\n'],
    ['with empty lines', '220-\r\n220-\r\n220 \r\n'],
    ['with line feeds only', '220-welcome\n220 to us\n'],
    ['in whatever charset', '220 g\xfc\xdfe \xff\xfe\r\n'],
  ])('is understood %s, and in pieces', async (_, greeting) => {
    for (const inBytes of [false, true]) {
      const server = await serve(saying(greeting, inBytes));
      await clientOf(server).send(LETTER);
      expect(server.mails).toHaveLength(1);
    }
  });

  it.each([
    ['another protocol', 'HTTP/1.1 400 Bad Request\r\n'],
    ['no number', 'welcome\r\n'],
    ['a number too short', '22 welcome\r\n'],
    ['a number too long', '2200 welcome\r\n'],
    ['a number that is none', '020 welcome\r\n'],
    ['nothing between the number and the text', '220welcome\r\n'],
    ['an empty line', '\r\n220 welcome\r\n'],
    ['two numbers in one answer', '220-welcome\r\n250 to us\r\n'],
    ['a line without an end', `220 ${'x'.repeat(20_000)}`],
    ['lines without an end', '220-x\r\n'.repeat(3_000)],
  ])('ends the connection if it is %s', async (_, greeting) => {
    const server = await serve(saying(greeting));
    const failure = await failureOf(clientOf(server).send(LETTER));
    expect(failure.code).toBe('EPROTOCOL');
    expect(failure.message).not.toMatch(/welcome|HTTP|x{3}/);
    expect(server.heard).toEqual([]);
    await until(() => server.open === 0);
  });

  it('is not a yes if there is a zero in front', async () => {
    const server = await serve({ answer: (line) => (/^MAIL/.test(line) ? '025 ok' : undefined) });
    const failure = await failureOf(clientOf(server).send(LETTER));
    expect(failure.code).toBe('EPROTOCOL');
    expect(server.heard.at(-1)).toMatch(/MAIL/);
  });

  it('can be long, again and again', async () => {
    const long = `250-${'x'.repeat(9_000)}\r\n250 ok`;
    const server = await serve({
      answer: (line) => (/^(MAIL|RCPT)/.test(line) ? long : undefined),
    });
    await clientOf(server).send(LETTER);
    expect(server.mails).toHaveLength(1);
  });

  it('ends the connection if it comes without a question', async () => {
    // Two answers to one: from then on, every answer would be the one before.
    const server = await serve({
      answer: (line) => (/^MAIL/.test(line) ? '250 ok\r\n250 ok' : undefined),
    });
    const failure = await failureOf(clientOf(server).send(LETTER));
    expect(failure).toMatchObject({
      code: 'EPROTOCOL',
      message: 'the mail server spoke out of turn',
    });
    expect(server.heard.at(-1)).toMatch(/MAIL/);
  });

  const refusals: Array<[step: RegExp, answer: string, code: string]> = [
    [/^$/, '554 5.7.1 no service for you, sam@example.org', 'EPROTOCOL'],
    [/^$/, '421 4.3.2 too busy', 'EPROTOCOL'],
    [/^EHLO/, '421 4.3.2 too busy', 'EPROTOCOL'],
    [/^MAIL/, '550 5.7.1 no-reply@example.com is not yours', 'EENVELOPE'],
    [/^MAIL/, '451 4.3.0 try again', 'EENVELOPE'],
    [/^RCPT/, '550 5.1.1 <sam@example.org>: user unknown', 'EENVELOPE'],
    [/^RCPT/, '450 4.2.0 <sam@example.org>: greylisted', 'EENVELOPE'],
    [/^DATA/, '554 5.5.1 no valid recipients', 'EENVELOPE'],
    // Nothing but 354 means that it is waiting for a message.
    [/^DATA/, '250 ok', 'EENVELOPE'],
    [/^\.$/, '554 5.7.1 spam for sam@example.org', 'EMESSAGE'],
    [/^\.$/, '452 4.3.1 disk full', 'EMESSAGE'],
  ];
  it.each(refusals)('is a no at %s: %s', async (step, answer, code) => {
    const server = await serve({ answer: (line) => (step.test(line) ? answer : undefined) });
    const failure = await failureOf(clientOf(server).send(LETTER));
    expect(failure).toMatchObject({ code, responseCode: Number(answer.slice(0, 3)) });
    // Nothing of what it said, and nobody's address.
    expect(`${failure.stack} ${JSON.stringify(failure)}`).not.toMatch(
      /sam|no-reply|spam|busy|5\.\d/,
    );
    // It says goodbye all the same, and doesn't go on.
    await until(() => server.open === 0);
    expect(server.heard.at(-1)).toBe('1 QUIT');
    expect(server.connections).toBe(1);
  });
});

describe('a server that keeps us waiting', () => {
  const steps: Array<[name: string, step: RegExp, limit: number, options?: MailServerOptions]> = [
    ['with its greeting', /^$/, 30_000],
    ['after EHLO', /^EHLO/, 30_000],
    ['after STARTTLS', /^STARTTLS/, 30_000, { tls: good }],
    ['after the login', /^AUTH/, 30_000, { logins: 'PLAIN', user: USER }],
    ['after the user', /^cmVsYXktdXNlcg==$/, 30_000, { logins: 'LOGIN', user: USER }],
    ['after the sender', /^MAIL/, 30_000],
    ['after the recipient', /^RCPT/, 30_000],
    ['after DATA', /^DATA/, 30_000],
    ['after the message', /^\.$/, 120_000],
  ];
  it.each(steps)('%s: %s', async (_, step, limit, options = {}) => {
    holdTime();
    let isWaiting = false;
    const server = await serve({
      ...options,
      answer: (line, { socket }) => {
        if (!step.test(line)) return undefined;
        isWaiting = true;
        // Drop by drop: it isn't enough to say something now and then.
        socket.write('2');
        return null;
      },
    });
    let failure: Failure | null = null;
    void failureOf(clientOf(server, { auth: AUTH }).send(LETTER)).then((f) => (failure = f));
    await until(() => isWaiting);
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(failure).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(failure).toMatchObject({ code: 'ETIMEDOUT' });
    await until(() => server.open === 0);
  });

  it('in the TLS handshake', async () => {
    holdTime();
    let isWaiting = false;
    const server = await serve({
      answer: (line, { socket }) => {
        if (/^EHLO/.test(line)) return '250-x\r\n250 STARTTLS';
        if (line !== 'STARTTLS') return undefined;
        socket.removeAllListeners('data').on('data', () => (isWaiting = true));
        return '220 ready';
      },
    });
    let failure: Failure | null = null;
    void failureOf(clientOf(server).send(LETTER)).then((f) => (failure = f));
    await until(() => isWaiting);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(failure).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(failure).toMatchObject({ code: 'ETIMEDOUT' });
    expect(world.sockets.at(-1)!.destroyed).toBe(true);
  });

  it('for the connection', async () => {
    holdTime();
    world.isOutOfReach = true;
    let failure: Failure | null = null;
    void failureOf(clientOf({ port: 25 }).send(LETTER)).then((f) => (failure = f));
    await vi.advanceTimersByTimeAsync(14_999);
    expect(failure).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(failure).toMatchObject({ code: 'ETIMEDOUT' });
  });
});

describe('a server that cannot be reached', () => {
  it('has nobody listening', async () => {
    const server = await startMailServer();
    await server.close();
    expect(await failureOf(clientOf(server).send(LETTER))).toMatchObject({
      code: 'ESOCKET',
      message: 'no connection to the mail server: ECONNREFUSED',
    });
  });

  it('has a name that nobody knows', async () => {
    // Too long for the system to ask for, so no question leaves this machine.
    const failure = await failureOf(clientOf({ port: 25 }, { host: 'x'.repeat(300) }).send(LETTER));
    expect(failure.code).toBe('EDNS');
    expect(failure.message).not.toContain('xxx');
  });

  it('hangs up right away, and is not asked again and again', async () => {
    const server = await serve({ answer: (_, { socket }) => (socket.destroy(), null) });
    const failure = await failureOf(clientOf(server).send(LETTER));
    // Which of the two depends on how the connection ends.
    expect(['ECONNECTION', 'ESOCKET']).toContain(failure.code);
    expect(server.connections).toBe(1);
  });
});

describe('connections', () => {
  const recipients = (server: TestMailServer): string[] => server.mails.map((mail) => mail.to);

  it('one does for mails that come one after the other', async () => {
    const server = await serve({ tls: good, logins: 'PLAIN', user: USER });
    const client = clientOf(server, { auth: AUTH });
    for (const letter of letters(5)) await client.send(letter);
    expect(server.connections).toBe(1);
    expect(server.heard.filter((line) => /AUTH/.test(line))).toHaveLength(1);
    expect(recipients(server)).toEqual(letters(5).map((letter) => letter.to));
  });

  it('three do for any number at once, and every mail goes out once', async () => {
    const server = await serve();
    const client = clientOf(server);
    await Promise.all(letters(60).map((letter) => client.send(letter)));
    expect(server.connections).toBe(3);
    expect(recipients(server).sort()).toEqual(
      letters(60)
        .map((letter) => letter.to)
        .sort(),
    );
  });

  it('are closed politely when there is nothing more to send for five seconds', async () => {
    holdTime();
    const server = await serve();
    const client = clientOf(server);
    await client.send(LETTER);
    await vi.advanceTimersByTimeAsync(4_999);
    await client.send(LETTER);
    await vi.advanceTimersByTimeAsync(4_999);
    expect([server.connections, server.open]).toEqual([1, 1]);
    await vi.advanceTimersByTimeAsync(1);
    await until(() => server.open === 0);
    expect(server.heard.at(-1)).toBe('1 QUIT');
    await client.send(LETTER);
    expect(server.connections).toBe(2);
  });

  it('are closed even if the server does not hang up', async () => {
    holdTime();
    // Once it has the message, it doesn't read any more.
    const answer = (line: string, { socket }: Talk) => (line === '.' && socket.pause(), undefined);
    await clientOf(await serve({ tls: good, answer })).send(LETTER);
    const socket = world.sockets.at(-1)!;
    await vi.advanceTimersByTimeAsync(6_999);
    expect(socket.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.destroyed).toBe(true);
  });

  it('a mail that is refused does not hold up the others', async () => {
    const server = await serve({
      answer: (line) => {
        if (/^RCPT TO:<sam[15]@/.test(line)) return '550 5.1.1 unknown';
        // Only after the message, some on connections that others went over before.
        return line === '.' && /sam[0-9]*[37]@/.test(server.mails.at(-1)!.to)
          ? '554 5.7.1 spam'
          : undefined;
      },
    });
    const client = clientOf(server);
    const results = await Promise.allSettled(letters(30).map((letter) => client.send(letter)));
    const refused = results.flatMap(({ status }, i) => (status === 'rejected' ? [i] : []));
    expect(refused).toEqual([1, 3, 5, 7, 13, 17, 23, 27]);
  });

  it('a mail waits five minutes for one, but not longer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    world.isOutOfReach = true;
    const client = clientOf({ port: 25 });
    // Each of these takes a connection fifteen seconds, and there are three.
    const failures: Array<[after: number, message: string]> = [];
    for (const letter of letters(70)) {
      const start = performance.now();
      void failureOf(client.send(letter)).then(({ code, message }) => {
        expect(code).toBe('ETIMEDOUT');
        failures.push([performance.now() - start, message]);
      });
    }
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(failures).toHaveLength(70);
    const tried = failures.filter(([, message]) => message === 'the mail server took too long');
    const left = failures.filter(([, message]) => message === 'the mail waited too long');
    // At 0, 15, ... 300 seconds.
    expect([tried.length, left.length]).toEqual([63, 7]);
    expect(Math.max(...failures.map(([after]) => after))).toBe(315_000);
  });

  it('no more than a thousand mails wait for one', async () => {
    const server = await serve({ answer: () => null });
    const client = clientOf(server);
    const waiting = letters(1_003).map((letter) => failureOf(client.send(letter)));
    expect(await failureOf(client.send(LETTER))).toMatchObject({ code: 'EQUEUE' });
    await until(() => server.connections === 3);
    await server.close();
    const codes = new Set((await Promise.all(waiting)).map((failure) => failure.code));
    expect(codes.has('EQUEUE')).toBe(false);
  });
});

describe('never twice, and not lost without need', () => {
  /** The first mail goes through. What becomes of the second? */
  async function second(answer: (line: string, talk: Talk) => string | null | undefined) {
    const server = await serve({
      answer: (line, talk) =>
        talk.connection === 1 && talk.mails > 0 ? answer(line, talk) : undefined,
    });
    const client = clientOf(server);
    await client.send(LETTER);
    const failure = await client.send({ ...LETTER, to: 'second@example.org' }).then(
      () => null,
      (err: Failure) => err,
    );
    const taken = server.mails.filter((mail) => mail.to === 'second@example.org');
    return { server, client, failure, taken: taken.length, onto: taken[0]?.connection };
  }
  const drop = ({ socket }: Talk): null => (socket.destroy(), null);

  it.each([
    ['closed at the sender', /^MAIL/, drop],
    ['closed at the recipient', /^RCPT/, drop],
    ['closed at DATA', /^DATA/, drop],
    ['a goodbye at the sender', /^MAIL/, () => '421 4.4.2 idle for too long'],
    ['a goodbye at the recipient', /^RCPT/, () => '421 4.7.0 enough mails'],
    ['a goodbye at DATA', /^DATA/, () => '421 4.7.0 enough mails'],
    // Amazon's words for it.
    [
      'another number for the same',
      /^MAIL/,
      () => '451 4.4.2 Timeout waiting for data from client.',
    ],
    ['nonsense', /^MAIL/, () => 'what?'],
  ])('%s: goes over a new connection', async (_, at, answer) => {
    const { server, failure, taken, onto } = await second((line, talk) =>
      at.test(line) ? answer(talk) : undefined,
    );
    expect(failure).toBeNull();
    expect({ taken, onto, connections: server.connections }).toEqual({
      taken: 1,
      onto: 2,
      connections: 2,
    });
  });

  it('a silence at the sender: goes over a new connection', async () => {
    holdTime();
    let isSilent = false;
    const sending = second((line) => {
      if (!/^MAIL/.test(line)) return undefined;
      isSilent = true;
      return null;
    });
    await until(() => isSilent);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await sending).toMatchObject({ failure: null, taken: 1, onto: 2 });
  });

  it.each([
    ['hung up', (talk: Talk) => void talk.socket.end()],
    ['said goodbye', (talk: Talk) => void talk.socket.end('421 4.4.2 idle for too long\r\n')],
    ['said anything', (talk: Talk) => void talk.socket.write('250 ok\r\n')],
  ])('after the server %s between two mails, the next goes over a new one', async (_, act) => {
    let talk: Talk | null = null;
    const server = await serve({ answer: (_line, t) => ((talk = t), undefined) });
    const client = clientOf(server);
    await client.send(LETTER);
    act(talk!);
    // Time for it to arrive.
    await new Promise((resolve) => setTimeout(resolve, 50));
    await client.send(LETTER);
    expect(server.mails.map((mail) => mail.connection)).toEqual([1, 2]);
  });

  it.each([
    ['gone', drop, 'ECONNECTION', undefined],
    ['a no for now', () => '451 4.3.0 try again', 'EMESSAGE', 451],
    ['a goodbye', () => '421 4.3.2 shutting down', 'EMESSAGE', 421],
    ['a no', () => '554 5.7.1 spam', 'EMESSAGE', 554],
    ['nonsense', () => 'what?', 'EPROTOCOL', undefined],
  ])('after the message, %s is the end of it', async (_, answer, code, number) => {
    const { server, failure, taken } = await second((line, talk) =>
      line === '.' ? answer(talk) : undefined,
    );
    // Reset or closed: which one is up to the network.
    expect(code === 'ECONNECTION' ? ['ECONNECTION', 'ESOCKET'] : [code]).toContain(failure?.code);
    expect(failure?.responseCode).toBe(number);
    expect({ taken, connections: server.connections }).toEqual({ taken: 1, connections: 1 });
  });

  it('a silence after the message is the end of it, too', async () => {
    holdTime();
    let isSilent = false;
    const sending = second((line) => {
      if (line !== '.') return undefined;
      isSilent = true;
      return null;
    });
    await until(() => isSilent);
    await vi.advanceTimersByTimeAsync(120_000);
    const { server, failure, taken } = await sending;
    expect(failure?.code).toBe('ETIMEDOUT');
    expect({ taken, connections: server.connections }).toEqual({ taken: 1, connections: 1 });
  });

  it('a no for good is not asked about again', async () => {
    const { server, failure } = await second((line) =>
      /^RCPT/.test(line) ? '550 5.1.1 unknown' : undefined,
    );
    expect(failure).toMatchObject({ code: 'EENVELOPE', responseCode: 550 });
    expect(server.connections).toBe(1);
  });

  it('a new connection that fails is not followed by another', async () => {
    const server = await serve({
      answer: (line, talk) =>
        /^MAIL/.test(line) && (talk.connection > 1 || talk.mails > 0) ? drop(talk) : undefined,
    });
    const client = clientOf(server);
    await client.send(LETTER);
    await failureOf(client.send(LETTER));
    expect(server.connections).toBe(2);
    await failureOf(client.send(LETTER));
    expect(server.connections).toBe(3);
    expect(server.mails).toHaveLength(1);
  });

  it('that holds whatever goes wrong, wherever, for many mails at once', async () => {
    const roll = dice(20_261_222);
    const troubles: Array<(talk: Talk) => string | null> = [
      drop,
      ({ socket }) => (socket.end(), null),
      ({ socket }) => (socket.write('25'), socket.destroy(), null),
      () => '421 4.4.2 idle for too long',
      () => '451 4.3.0 try again',
      () => '550 5.1.1 unknown',
      () => '250 ok\r\n250 ok',
      () => 'what?',
    ];
    const outcomes = { sent: 0, failed: 0 };
    for (let round = 0; round < 40; round++) {
      const server = await serve({
        tls: round % 2 ? good : undefined,
        answer: (_, talk) => (roll(12) ? undefined : troubles[roll(troubles.length)]!(talk)),
      });
      const client = clientOf(server);
      const results = await Promise.allSettled(letters(25).map((letter) => client.send(letter)));
      for (const [i, { status }] of results.entries()) {
        const taken = server.mails.filter((mail) => mail.to === `sam${i}@example.org`).length;
        if (status === 'fulfilled') expect(taken).toBe(1);
        else expect(taken).toBeLessThanOrEqual(1);
        outcomes[status === 'fulfilled' ? 'sent' : 'failed']++;
      }
    }
    // There has to be enough of both for this to say anything.
    expect(outcomes.sent).toBeGreaterThan(400);
    expect(outcomes.failed).toBeGreaterThan(100);
  });

  it.each([
    ['says goodbye', '421 4.3.2 bye'],
    ['talks nonsense', 'what?'],
  ])('a mail that was taken counts as sent, even if the server %s right after', async (_, more) => {
    const { failure, taken, client, server } = await second((line, { socket }) => {
      if (line !== '.') return undefined;
      socket.end(`250 2.0.0 taken\r\n${more}\r\n`);
      return null;
    });
    expect({ failure, taken }).toEqual({ failure: null, taken: 1 });
    await client.send(LETTER);
    expect(server.mails.map((mail) => mail.connection)).toEqual([1, 1, 2]);
  });
});

describe('the settings of the operator (services/email.ts)', () => {
  async function send(settings: Record<string, unknown>): Promise<void> {
    vi.resetModules();
    const { env } = await import('../src/env');
    const { isEmailConfigured, sendEmail } = await import('../src/services/email');
    Object.assign(env, { SMTP_HOST: undefined, SMTP_FROM: undefined, SMTP_SECURE: false });
    Object.assign(env, { SMTP_USER: undefined, SMTP_PASS: undefined });
    expect(isEmailConfigured()).toBe(false);
    Object.assign(env, { SMTP_FROM: 'Zekktris <no-reply@example.com>', ...settings });
    expect(isEmailConfigured()).toBe(true);
    for (const to of ['sam@example.org', 'kim@example.org']) {
      await sendEmail({ to, subject: 'Hello', text: 'Hi' });
    }
  }

  it('all reach the mail server, which gets one connection for two mails', async () => {
    const server = await serve({ tls: good, secure: true, logins: 'PLAIN', user: USER });
    await send({
      SMTP_HOST: 'mail.example.com',
      SMTP_PORT: server.port,
      SMTP_SECURE: true,
      SMTP_USER: USER.name,
      SMTP_PASS: USER.pass,
    });
    const mail = { from: 'no-reply@example.com', connection: 1, encrypted: true, user: USER.name };
    expect(server.mails).toMatchObject([
      { ...mail, to: 'sam@example.org' },
      { ...mail, to: 'kim@example.org' },
    ]);
  });

  it('without a user there is no login', async () => {
    const server = await serve({ logins: 'PLAIN' });
    await send({ SMTP_HOST: '127.0.0.1', SMTP_PORT: server.port });
    expect(server.heard.filter((line) => /AUTH/.test(line))).toEqual([]);
    expect(server.mails).toHaveLength(2);
  });

  it('a user without a password is a login that fails', async () => {
    const server = await serve({ logins: 'PLAIN', user: USER });
    const sending = send({ SMTP_HOST: '127.0.0.1', SMTP_PORT: server.port, SMTP_USER: USER.name });
    expect(await failureOf(sending)).toMatchObject({ code: 'EAUTH', responseCode: 535 });
  });
});
