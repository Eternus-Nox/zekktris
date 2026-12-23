/**
 * Handing mails to the operator's mail server
 * -------------------------------------------
 * The sending half of SMTP (RFC 5321), as much of it as relays ask for: TLS
 * from the first byte or after STARTTLS (RFC 3207), a login with PLAIN or
 * LOGIN (RFC 4954), one recipient per mail.
 *
 *  - Encryption. STARTTLS is used whenever the server offers it, and then its
 *    certificate has to be right, or nothing is sent. But whoever sits on the
 *    way can take the offer out of the server's answer, and would be sent the
 *    password and every reset link. So without encryption this talks only to
 *    servers close by: on this machine, in Docker's networks, on the LAN.
 *  - One question, one answer. Nothing is sent ahead of an answer, so whatever
 *    the server says without being asked is a mistake, or not from the server,
 *    and ends the connection. That holds for what comes in before the
 *    encryption starts, too: it would be read as if it had come after
 *    (RFC 3207 5).
 *  - Never twice. A server closes a connection that was idle for a while, and
 *    that can cross with the next mail. The mail then goes out over a new one,
 *    but only if nothing of the message itself was sent. A server that has all
 *    of it may have taken the mail, whether its answer gets here or not
 *    (RFC 5321 4.1.1.4), and nobody can tell how much has arrived.
 *  - What the server says stays out of the errors: it quotes the recipient's
 *    address. They have the step, a code and the number of the answer.
 *
 * Left out, on purpose: other logins (TLS leaves nothing for CRAM-MD5 to do,
 * and OAuth takes more than a user and a password), PIPELINING (two round
 * trips less per mail), 8BITMIME and SMTPUTF8 (lib/mime.ts writes ASCII), and
 * trying again later: whoever sends a mail is told that it failed.
 */
import { lookup } from 'node:dns';
import { BlockList, connect, isIP, type LookupFunction, type Socket } from 'node:net';
import { hostname } from 'node:os';
import { connect as connectTls } from 'node:tls';
import type { Letter } from './mime';
import { resolveHost } from './resolveHost';

export interface MailServer {
  host: string;
  port: number;
  /** TLS from the first byte (port 465), rather than STARTTLS (587, 25). */
  secure: boolean;
  /** Without it, mails are handed over without logging in. */
  auth?: { user: string; pass: string };
}

/** At once. Microsoft allows a mailbox no more. */
const CONNECTIONS_MAX = 3;
/** So many wait only if the server has been out of reach for a while. */
const WAITING_MAX = 1_000;
/** Whoever asked for the mail has given up by then. */
const WAITING_MS = 5 * 60_000;
/** For looking up the name and connecting, and again for the TLS handshake. */
const CONNECT_MS = 15_000;
/** An address that doesn't answer must not use up all of that. */
const ONE_ADDRESS_MS = 3_000;
/** For each answer. Some servers keep everyone waiting for the first one, to
    see which spammers don't. */
const ANSWER_MS = 30_000;
/** For the answer to the message itself. The server may look for viruses
    first, and giving up here leaves open whether the mail went out. */
const ACCEPT_MS = 120_000;
/** How long a connection waits for the next mail: enough for a run of them.
    Sooner or later the server closes it by itself. */
const KEEP_IDLE_MS = 5_000;
/** For a goodbye to get through. */
const GOODBYE_MS = 2_000;
/** For one answer with all its lines. Real ones have a few hundred bytes. */
const ANSWER_BYTES_MAX = 16 * 1024;
/** RFC 5321 4.5.3.1.4 and 4.5.3.1.6, without the CRLF. */
const COMMAND_MAX = 510;
const LINE_MAX = 998;

/** Loopback, private and link-local addresses, and those that carriers and
    Tailscale use in their networks (RFC 6598). Not isPrivateIp from
    services/embeds.ts: that one says yes when in doubt. */
const closeBy = new BlockList();
closeBy.addSubnet('127.0.0.0', 8, 'ipv4');
closeBy.addSubnet('10.0.0.0', 8, 'ipv4');
closeBy.addSubnet('172.16.0.0', 12, 'ipv4');
closeBy.addSubnet('192.168.0.0', 16, 'ipv4');
closeBy.addSubnet('169.254.0.0', 16, 'ipv4');
closeBy.addSubnet('100.64.0.0', 10, 'ipv4');
closeBy.addAddress('::1', 'ipv6');
closeBy.addSubnet('fc00::', 7, 'ipv6');
closeBy.addSubnet('fe80::', 10, 'ipv6');

/** IPv4 addresses first, and no thread is held (lib/resolveHost.ts says why).
    The system knows some names that no name server does, from /etc/hosts. */
const lookupHost: LookupFunction = (name, options, callback) => {
  resolveHost(name).then(
    (addresses) => callback(null, addresses),
    () => lookup(name, options, callback),
  );
};

/** What this machine is called in EHLO: its full name, or an address if it has
    none (RFC 5321 4.1.4). A container has none. */
const OWN_NAME = /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(hostname())
  ? hostname()
  : '[127.0.0.1]';

/** What the log shows of a mail that failed (mailErrorForLog in
    services/email.ts). All but the last are nodemailer's, which sent the mails
    before. */
type Trouble =
  | 'EDNS' // the server's name can't be found
  | 'ESOCKET' // it can't be reached, or the connection broke
  | 'ECONNECTION' // it hung up
  | 'ETIMEDOUT' // it took too long
  | 'ETLS' // no encryption, or a certificate that isn't right
  | 'EPROTOCOL' // it doesn't want to talk, or makes no sense
  | 'EAUTH' // user or password refused
  | 'EENVELOPE' // sender or recipient refused
  | 'EMESSAGE' // the message refused
  | 'EQUEUE'; // too many mails were waiting already

interface MailError extends Error {
  code: Trouble;
  /** The number of the server's answer, if that was the trouble. */
  responseCode?: number;
}

const failure = (code: Trouble, message: string, responseCode?: number): MailError =>
  Object.assign(new Error(message), { code, ...(responseCode ? { responseCode } : {}) });

interface Answer {
  number: number;
  /** The text of its lines. */
  lines: string[];
}

class Connection {
  /** Whether the server may have the last mail: from the first byte of its
      message on. */
  mayHaveMail = false;

  private socket: Socket;
  private encrypted = false;
  /** Why it can't be used any more, once that is so. */
  private over: MailError | null = null;
  /** What came in and wasn't read yet: whole answers, one that goes on in the
      next line, and a line that isn't complete. */
  private answers: Answer[] = [];
  private unfinished: Answer | null = null;
  private rest = '';
  /** How much came in since the last question. */
  private bytesIn = 0;
  /** Has another look at what is being waited for. */
  private wake: () => void = () => undefined;

  private readonly server: MailServer;

  private constructor(server: MailServer) {
    this.server = server;
    this.socket = connect({
      host: server.host,
      port: server.port,
      lookup: lookupHost,
      // All of its addresses, one after the other.
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: ONE_ADDRESS_MS,
    });
  }

  /** One that is ready for mails: encrypted if need be, and logged in. */
  static async open(server: MailServer): Promise<Connection> {
    const connection = new Connection(server);
    try {
      await connection.start();
      return connection;
    } catch (err) {
      connection.end();
      throw err;
    }
  }

  private async start(): Promise<void> {
    const { secure, auth } = this.server;
    await this.ready('connect');
    if (secure) await this.encrypt();
    await this.answer('connecting', /^220/, 'EPROTOCOL');
    let offers = await this.hello();
    if (!secure && offers.has('STARTTLS')) {
      await this.ask('STARTTLS', 'STARTTLS', /^220/, 'ETLS');
      await this.encrypt();
      offers = await this.hello();
    }
    if (!this.encrypted && !this.isCloseBy()) {
      throw failure('ETLS', 'the mail server offers no encryption and is not close by');
    }
    // One that offers no login may still take mails from this address. If it
    // doesn't, it will say so.
    const ways = offers.get('AUTH');
    if (auth && ways) await this.login(auth, ways);
  }

  /** Listens to the socket, and waits until it can be used. */
  private async ready(event: 'connect' | 'secureConnect'): Promise<void> {
    const { socket } = this;
    let isReady = false;
    const whileOpening: Trouble = event === 'connect' ? 'ESOCKET' : 'ETLS';
    socket.once(event, () => {
      isReady = true;
      this.wake();
    });
    socket.on('data', (chunk: Buffer) => this.hear(chunk));
    socket.on('error', (err: NodeJS.ErrnoException) => {
      const code = err.syscall === 'getaddrinfo' ? 'EDNS' : isReady ? 'ESOCKET' : whileOpening;
      this.fail(code, `no connection to the mail server: ${err.code}`);
    });
    socket.on('close', () => {
      this.fail(isReady ? 'ECONNECTION' : whileOpening, 'the mail server hung up');
    });
    await this.until(CONNECT_MS, () => isReady || undefined);
  }

  /** The certificate is checked the way Node always does: it has to be for
      this host, and from an authority that Node knows or that
      NODE_EXTRA_CA_CERTS names. */
  private async encrypt(): Promise<void> {
    this.expectSilence();
    const { host } = this.server;
    const servername = isIP(host) ? undefined : host;
    this.socket = connectTls({ socket: this.socket, host, servername });
    await this.ready('secureConnect');
    this.encrypted = true;
  }

  private isCloseBy(): boolean {
    const { remoteAddress, remoteFamily } = this.socket;
    if (!remoteAddress) return false;
    return closeBy.check(remoteAddress, remoteFamily === 'IPv6' ? 'ipv6' : 'ipv4');
  }

  /** Says hello. Returns what the server offers: the words, each with what
      stands behind it. */
  private async hello(): Promise<Map<string, string[]>> {
    let answer = await this.ask('EHLO', `EHLO ${OWN_NAME}`, /^[25]/, 'EPROTOCOL');
    if (answer.number >= 500) {
      // From before there was anything to offer (RFC 5321 3.2).
      answer = await this.ask('HELO', `HELO ${OWN_NAME}`, /^2/, 'EPROTOCOL');
    }
    const offers = new Map<string, string[]>();
    // The first line has the server's name.
    for (const line of answer.lines.slice(1)) {
      // Some repeat their logins as "AUTH=PLAIN LOGIN", for programs that are
      // long gone.
      const [word = '', ...more] = line.toUpperCase().split(/[ =]+/);
      offers.set(word, [...(offers.get(word) ?? []), ...more]);
    }
    return offers;
  }

  private async login(auth: { user: string; pass: string }, ways: string[]): Promise<void> {
    const base64 = (text: string): string => Buffer.from(text).toString('base64');
    if (ways.includes('PLAIN')) {
      const both = base64(`\0${auth.user}\0${auth.pass}`);
      const inOne = `AUTH PLAIN ${both}`;
      if (inOne.length <= COMMAND_MAX) {
        await this.ask('AUTH', inOne, /^2/, 'EAUTH');
      } else {
        await this.ask('AUTH', 'AUTH PLAIN', /^334/, 'EAUTH');
        await this.ask('AUTH', both, /^2/, 'EAUTH');
      }
    } else if (ways.includes('LOGIN')) {
      await this.ask('AUTH', 'AUTH LOGIN', /^334/, 'EAUTH');
      await this.ask('AUTH', base64(auth.user), /^334/, 'EAUTH');
      await this.ask('AUTH', base64(auth.pass), /^2/, 'EAUTH');
    } else {
      throw failure('EAUTH', 'the mail server offers neither PLAIN nor LOGIN');
    }
  }

  /** Resolves once the server has taken the mail. */
  async send({ from, to, message }: Letter): Promise<void> {
    this.mayHaveMail = false;
    await this.ask('MAIL', `MAIL FROM:<${from}>`, /^2/, 'EENVELOPE');
    await this.ask('RCPT', `RCPT TO:<${to}>`, /^2/, 'EENVELOPE');
    await this.ask('DATA', 'DATA', /^354/, 'EENVELOPE');
    this.mayHaveMail = true;
    // A line with nothing but a dot is the end, so every line that starts with
    // one gets another (RFC 5321 4.5.2).
    const text = `${message.replace(/^\./gm, '..')}.`;
    await this.ask('the message', text, /^2/, 'EMESSAGE', ACCEPT_MS);
  }

  /** Sends a line and waits for the answer. `step` is what an error calls it:
      the line itself can be a password. */
  private async ask(
    step: string,
    line: string,
    wanted: RegExp,
    code: Trouble,
    ms = ANSWER_MS,
  ): Promise<Answer> {
    this.expectSilence();
    this.socket.write(`${line}\r\n`);
    return this.answer(step, wanted, code, ms);
  }

  /** The answer, or an error if its number isn't as wanted. */
  private async answer(
    step: string,
    wanted: RegExp,
    code: Trouble,
    ms = ANSWER_MS,
  ): Promise<Answer> {
    const answer = await this.until(ms, () => this.answers.shift());
    if (wanted.test(String(answer.number))) return answer;
    throw failure(code, `the mail server answered ${answer.number} to ${step}`, answer.number);
  }

  /** Throws if the connection is over, or the server said something that it
      wasn't asked. */
  private expectSilence(): void {
    if (this.answers.length > 0 || this.unfinished || this.rest) {
      this.fail('EPROTOCOL', 'the mail server spoke out of turn');
    }
    if (this.over) throw this.over;
    this.bytesIn = 0;
  }

  private hear(chunk: Buffer): void {
    this.bytesIn += chunk.length;
    if (this.bytesIn > ANSWER_BYTES_MAX) {
      return this.fail('EPROTOCOL', 'the mail server talks too much');
    }
    const lines = (this.rest + chunk.toString('latin1')).split('\n');
    this.rest = lines.pop() ?? '';
    for (const line of lines) {
      const parts = /^([2-5]\d\d)(?:([ -])(.*))?$/.exec(line.trimEnd());
      const number = Number(parts?.[1]);
      this.unfinished ??= { number, lines: [] };
      // Every line of an answer has the same number (RFC 5321 4.2.1).
      if (!parts || number !== this.unfinished.number) {
        return this.fail('EPROTOCOL', 'the mail server makes no sense');
      }
      this.unfinished.lines.push(parts[3] ?? '');
      if (parts[2] === '-') continue;
      this.answers.push(this.unfinished);
      this.unfinished = null;
    }
    this.wake();
  }

  /** Waits until `look` finds something. Throws when the connection is over
      before that, and ends it when the time is up. */
  private until<T>(ms: number, look: () => T | undefined): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail('ETIMEDOUT', 'the mail server took too long');
      }, ms);
      this.wake = () => {
        // First what came in before it was over: the mail may have been taken.
        const found = look();
        if (found === undefined && !this.over) return;
        clearTimeout(timer);
        this.wake = () => undefined;
        if (found !== undefined) resolve(found);
        else reject(this.over);
      };
      this.wake();
    });
  }

  private fail(code: Trouble, message: string): void {
    this.over ??= failure(code, message);
    this.socket.destroy();
    this.wake();
  }

  /** Closes the connection, with a goodbye if that is still possible. */
  end(): void {
    if (this.over) return;
    this.over = failure('ECONNECTION', 'closed');
    const { socket } = this;
    socket.end('QUIT\r\n');
    setTimeout(() => socket.destroy(), GOODBYE_MS);
  }
}

/** lib/mime.ts makes nothing else. But a line break too many would be a command
    here, or the end of the mail: some servers take any for one. */
function isSafe({ from, to, message }: Letter): boolean {
  // Printable ASCII, and neither a space nor what ends an address.
  const isAddress = (text: string): boolean => /^[!-;=?-~]+$/.test(text);
  const isLine = (text: string): boolean => text.length <= LINE_MAX && /^[\t -~]*$/.test(text);
  const lines = message.split('\r\n');
  return isAddress(from) && isAddress(to) && lines.at(-1) === '' && lines.every(isLine);
}

interface Job {
  letter: Letter;
  since: number;
  resolve: () => void;
  reject: (err: unknown) => void;
}

/** One mail server. Its connections are kept for a moment, so a run of mails
    doesn't pay for a new one each time. */
export class MailClient {
  private readonly waiting: Job[] = [];
  private readonly kept: Array<{ connection: Connection; timer: NodeJS.Timeout }> = [];
  private busy = 0;

  private readonly server: MailServer;

  constructor(server: MailServer) {
    this.server = server;
  }

  /** Resolves once the server has taken the mail. */
  send(letter: Letter): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!isSafe(letter)) throw failure('EMESSAGE', 'not a mail that can be sent');
      if (this.waiting.length >= WAITING_MAX) throw failure('EQUEUE', 'too many mails are waiting');
      this.waiting.push({ letter, since: performance.now(), resolve, reject });
      if (this.busy < CONNECTIONS_MAX) void this.work();
    });
  }

  /** Sends what is waiting, one after the other over one connection. */
  private async work(): Promise<void> {
    this.busy++;
    const kept = this.kept.pop();
    clearTimeout(kept?.timer);
    let connection = kept?.connection;
    for (let job = this.waiting.shift(); job; job = this.waiting.shift()) {
      if (performance.now() - job.since > WAITING_MS) {
        job.reject(failure('ETIMEDOUT', 'the mail waited too long'));
        continue;
      }
      try {
        connection = await this.deliver(job.letter, connection);
        job.resolve();
      } catch (err) {
        job.reject(err);
      }
    }
    this.busy--;
    if (connection) this.keep(connection);
  }

  /** Returns the connection that took the mail, for the next one. */
  private async deliver(letter: Letter, used?: Connection): Promise<Connection> {
    if (used) {
      try {
        await used.send(letter);
        return used;
      } catch (err) {
        used.end();
        // It may just have been open for too long, or have had its share of
        // mails. A no for good (5xx) stays a no.
        const { responseCode = 0 } = err as MailError;
        if (used.mayHaveMail || responseCode >= 500) throw err;
      }
    }
    const connection = await Connection.open(this.server);
    try {
      await connection.send(letter);
      return connection;
    } catch (err) {
      connection.end();
      throw err;
    }
  }

  private keep(connection: Connection): void {
    const timer = setTimeout(() => connection.end(), KEEP_IDLE_MS);
    this.kept.push({ connection, timer });
  }
}
