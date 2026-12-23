/**
 * A small mail server for tests: the receiving half of SMTP (RFC 5321). It is
 * as strict as the strictest real ones, notes every slip in `wrongs`, and
 * keeps the mails. A test can change any of its answers.
 */
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { TLSSocket, type TLSSocketOptions } from 'node:tls';

export interface CaughtMail {
  from: string;
  to: string;
  /** Without the dots SMTP puts in front of others. */
  message: string;
  connection: number;
  encrypted: boolean;
  user: string | null;
}

export interface Talk {
  /** 1 for the first one that came in. */
  connection: number;
  encrypted: boolean;
  /** Mails it took over this connection before. */
  mails: number;
  socket: Socket;
}

export interface MailServerOptions {
  /** Offers STARTTLS with it, or uses it from the first byte with `secure`. */
  tls?: TLSSocketOptions;
  secure?: boolean;
  /** What it offers after AUTH. */
  logins?: string;
  /** The one user it knows. Without a login it takes mail from anyone. */
  user?: { name: string; pass: string };
  /** What to answer in place of the usual: a whole answer without its last
      CRLF, or null to say nothing. A line of '' stands for the connection
      coming in, one of '.' for the end of a message. */
  answer?: (line: string, talk: Talk) => string | null | undefined;
}

export interface TestMailServer {
  port: number;
  mails: CaughtMail[];
  /** Every line it got, each as "<connection> <line>", with a star after the
      number if it came encrypted. */
  heard: string[];
  /** What a strict server would turn down, or a careful one worry about. */
  wrongs: string[];
  /** So many came in, and so many are open. */
  connections: number;
  open: number;
  close: () => Promise<void>;
}

const NAME = 'mx.zekktris.test';

export async function startMailServer(options: MailServerOptions = {}): Promise<TestMailServer> {
  const sockets = new Set<Socket>();
  const state: Omit<TestMailServer, 'port' | 'close'> = {
    mails: [],
    heard: [],
    wrongs: [],
    connections: 0,
    open: 0,
  };

  const server = createServer((plain) => {
    const connection = ++state.connections;
    sockets.add(plain);
    state.open++;
    plain.on('error', () => undefined);
    plain.on('close', () => {
      sockets.delete(plain);
      state.open--;
    });

    let socket: Socket = plain;
    let encrypted = false;
    let buffer = '';
    let user: string | null = null;
    let mails = 0;
    let from: string | null = null;
    let to: string | null = null;
    /** Reads the next line, if it isn't a command. */
    let next: ((line: string) => string) | null = null;
    let inMessage = false;

    const wrong = (what: string): void => void state.wrongs.push(`${connection}: ${what}`);
    /** Answers, and returns what it said. */
    const say = (line: string, usual: string): string => {
      const changed = options.answer?.(line, { connection, encrypted, mails, socket });
      const text = changed === undefined ? usual : (changed ?? '');
      if (text && !socket.destroyed) socket.write(`${text}\r\n`, 'latin1');
      return text;
    };
    const secure = (): void => {
      plain.removeAllListeners('data');
      socket = new TLSSocket(plain, { isServer: true, ...options.tls });
      encrypted = true;
      buffer = '';
      socket.on('error', () => undefined);
      socket.on('data', hear);
    };

    const login = (name: string, pass: string): string => {
      if (name !== options.user?.name || pass !== options.user.pass) return '535 5.7.8 wrong';
      user = name;
      return '235 2.7.0 welcome';
    };
    const plainText = (base64: string): string => Buffer.from(base64, 'base64').toString();
    const loginPlain = (base64: string): string => {
      const [, name = '', pass = ''] = plainText(base64).split('\0');
      return login(name, pass);
    };

    const usual = (line: string): string => {
      const [word = '', rest = ''] = line.split(/ (.*)/);
      switch (word) {
        case 'EHLO': {
          if (!/^(\[\d+\.\d+\.\d+\.\d+\]|[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+)$/.test(rest)) {
            wrong(`called itself ${rest}`);
          }
          const offers = [
            ...(options.tls && !encrypted ? ['STARTTLS'] : []),
            ...(options.logins ? [`AUTH ${options.logins}`] : []),
          ];
          const lines = [
            `${NAME} at your service`,
            'SIZE 1000000',
            ...offers,
            'ENHANCEDSTATUSCODES',
          ];
          return lines.map((l, i) => `250${i < lines.length - 1 ? '-' : ' '}${l}`).join('\r\n');
        }
        case 'HELO':
          return `250 ${NAME}`;
        case 'STARTTLS':
          return options.tls && !encrypted ? '220 2.0.0 ready' : '502 5.5.1 no';
        case 'AUTH': {
          const [way = '', initial] = rest.split(' ');
          if (way === 'PLAIN' && initial) return loginPlain(initial);
          if (way === 'PLAIN') {
            next = loginPlain;
            return '334 ';
          }
          next = (name) => {
            next = (pass) => login(plainText(name), plainText(pass));
            return '334 UGFzc3dvcmQ6';
          };
          return '334 VXNlcm5hbWU6';
        }
        case 'MAIL':
          if (from !== null) return '503 5.5.1 one at a time';
          if (options.user && !user) return '530 5.7.0 log in first';
          from = /^FROM:<([^<>\s]+@[^<>\s]+)>$/.exec(rest)?.[1] ?? null;
          return from === null ? '501 5.5.4 not a sender' : '250 2.1.0 ok';
        case 'RCPT':
          if (from === null) return '503 5.5.1 who from?';
          to = /^TO:<([^<>\s]+@[^<>\s]+)>$/.exec(rest)?.[1] ?? null;
          return to === null ? '501 5.5.4 not a recipient' : '250 2.1.5 ok';
        case 'DATA':
          return to === null ? '503 5.5.1 who to?' : '354 go ahead';
        case 'QUIT':
          return '221 2.0.0 bye';
        default:
          wrong(`not a command: ${line}`);
          return '500 5.5.2 what?';
      }
    };

    const command = (line: string): void => {
      state.heard.push(`${connection}${encrypted ? '*' : ''} ${line}`);
      // Only the answer to a 334 may be longer (RFC 4954 4).
      if (line.length > (next ? 12_286 : 510)) wrong(`a line of ${line.length}`);
      const reader = next;
      next = null;
      const text = say(line, reader ? reader(line) : usual(line));
      if (line === 'STARTTLS' && text.startsWith('220') && options.tls) secure();
      if (line === 'DATA') inMessage = text.startsWith('354');
      if (line === 'QUIT') socket.end();
    };

    const message = (text: string): void => {
      state.heard.push(`${connection}${encrypted ? '*' : ''} .`);
      for (const line of text.split('\r\n')) {
        if (line.length > 998) wrong(`a line of ${line.length} in the message`);
        if (/[^\t\x20-\x7e]/.test(line)) wrong(`${JSON.stringify(line)} in the message`);
      }
      const mail = { from: from!, to: to!, connection, encrypted, user };
      state.mails.push({ ...mail, message: text.replace(/^\./gm, '') });
      from = to = null;
      inMessage = false;
      say('.', '250 2.0.0 taken');
      mails++;
    };

    const hear = (chunk: Buffer): void => {
      buffer += chunk.toString('latin1');
      for (;;) {
        // The end of a message is a line with nothing but a dot, also when it
        // is the first one.
        const end = inMessage ? `\r\n${buffer}`.indexOf('\r\n.\r\n') : buffer.indexOf('\r\n');
        if (end === -1) return;
        const text = buffer.slice(0, end);
        buffer = buffer.slice(end + (inMessage ? 3 : 2));
        if (buffer) wrong(`went on without an answer: ${buffer.slice(0, 40)}`);
        if (inMessage) message(text);
        else command(text);
      }
    };

    if (options.secure) secure();
    else plain.on('data', hear);
    say('', `220 ${NAME} ESMTP`);
  });

  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return Object.assign(state, {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((done) => server.close(done));
    },
  });
}
