/**
 * Whoever a server sends notifications to: Apple, Google, the push services of
 * the browsers. And LiveKit, which it tells who has to leave a call, the mail
 * server, and whatever people's links lead to. It has all of their names, so
 * nothing leaves this computer. It opens every letter, looks at the signature,
 * and says what they would say.
 */
import { createDecipheriv, createECDH, createHmac, createPublicKey, generateKeyPairSync, hkdfSync, randomBytes, verify, type KeyObject } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createSecureServer, type Http2SecureServer, type Http2ServerRequest, type Http2ServerResponse } from 'node:http2';
import { createServer as createDoor, type AddressInfo, type Server as Door, type Socket } from 'node:net';
import { createSecureContext } from 'node:tls';
import { makeAuthority, makeCertificate } from '../test/certificates';
import { startMailServer, type Talk, type TestMailServer } from '../test/helpers/mailServer';
import { readMail } from '../test/helpers/readMail';
import { generateVapidKeys } from '../src/lib/webPush';
import { parse, type Json } from './json';

/** Vouches for all of them. */
export const authority = makeAuthority('The twin run');

const vapid = generateVapidKeys();
const pem = { type: 'pkcs8', format: 'pem' } as const;
const apple = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const google = generateKeyPairSync('rsa', { modulusLength: 2048 });
/** What a server has to know to send anything. The keys as people have put them
 *  into `.env`: with the shell's next line behind the base64, and with the end
 *  of the line in Google's file. */
export const settings: Record<string, string> = {
  VAPID_PUBLIC_KEY: vapid.publicKey,
  VAPID_PRIVATE_KEY: vapid.privateKey,
  VAPID_CONTACT_EMAIL: 'twin@example.test',
  APNS_KEY_P8: `${Buffer.from(apple.privateKey.export(pem)).toString('base64')}root@Tower:~#`,
  APNS_KEY_ID: 'KEYOFTWIN1',
  APNS_TEAM_ID: 'TEAMOFTWIN',
  APNS_BUNDLE_ID: 'test.example.twin',
  FCM_PROJECT_ID: 'twin-run',
  FCM_CLIENT_EMAIL: 'twin@twin-run.example.test',
  FCM_PRIVATE_KEY: `${(google.privateKey.export(pem) as string).replaceAll('\n', '\\n')}",`,
  LIVEKIT_API_KEY: 'twin',
  LIVEKIT_API_SECRET: randomBytes(32).toString('hex'),
};

/** The browser of everyone in a story. */
const browser = createECDH('prime256v1');
browser.generateKeys();
const auth = randomBytes(16);
export const subscriber = { p256dh: browser.getPublicKey('base64url'), auth: auth.toString('base64url') };

/** What each bot with an address of its own shares with the server. */
export const SECRET_OF_BOTS = 'only a bot and its server know';

/** The headers that say something to one of them. */
const SAYS_SOMETHING = /^(content-type|content-encoding|ttl|urgency|topic|apns-.*)$/;

/** What somebody finds who follows a link, or gets from LiveKit. */
export interface Page {
  /** 0: it hangs up. */
  status?: number;
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** It breaks off after that. */
  cut?: boolean;
  /** It takes its time, in milliseconds. */
  after?: number;
}

export class PostOffice {
  /** Every letter so far, in no order: a server writes to many at once. */
  readonly letters: Array<{ [key: string]: Json }> = [];
  /** Changes while something is going on. */
  activity = 0;
  underWay = 0;
  /** What LiveKit says to all it is told: it did it, there is no such person,
   *  or not a word. */
  livekitSays: 'yes' | 'not_found' | 'nothing' = 'yes';
  /** What it says instead to one question: `ListRooms`, or `ListParticipants`
   *  and the name of the room. */
  readonly livekitPages = new Map<string, Page>();
  /** By address, without the `https://`. */
  readonly pages = new Map<string, Page>();
  /** Who is in which of its rooms, and what they may send there. */
  private readonly rooms = new Map<string, Map<string, Json>>();
  private readonly door: Door;
  private readonly livekit: Server;
  private readonly mail: TestMailServer;
  /** The connections over which a mail is on its way. */
  private readonly mailing = new Set<number>();
  private readonly sockets = new Set<Socket>();

  private constructor(door: Door, livekit: Server, mail: TestMailServer) {
    this.door = door;
    this.livekit = livekit;
    this.mail = mail;
  }

  static async open(): Promise<PostOffice> {
    const certificates = new Map<string, ReturnType<typeof createSecureContext>>();
    const server = createSecureServer({
      allowHTTP1: true,
      ...makeCertificate(authority, { dns: 'nobody.test' }),
      SNICallback: (name, done) => {
        if (!certificates.has(name)) certificates.set(name, createSecureContext(makeCertificate(authority, { dns: name })));
        done(null, certificates.get(name));
      },
    });
    const plain = createServer();
    const door = createDoor((socket) => {
      socket.once('readable', () => {
        const first = socket.read(1) as Buffer | null;
        if (!first) return;
        socket.unshift(first);
        // That is how TLS begins, and no HTTP.
        (first[0] === 22 ? server : plain).emit('connection', socket);
      });
      socket.on('error', () => undefined);
    });
    const livekit = createServer();
    const mail = await startMailServer({ answer: (line, talk) => office.hearMail(line, talk) });
    const office: PostOffice = new PostOffice(door, livekit, mail);
    server.on('request', (request, response) => void office.take(request, response));
    plain.on('request', (request, response) => void office.take(request, response));
    livekit.on('request', (request, response) => void office.takeForLivekit(request, response));
    for (const one of [door, livekit]) {
      one.on('connection', (socket: Socket) => {
        office.activity++;
        office.sockets.add(socket.once('close', () => office.sockets.delete(socket)));
      });
      one.listen(0, '127.0.0.1');
      await once(one, 'listening');
    }
    return office;
  }

  get address(): string {
    return addressOf(this.door);
  }

  /** Their app goes into a room of LiveKit's, with a pass for everything. */
  enter(room: string, identity: string): void {
    if (!this.rooms.has(room)) this.rooms.set(room, new Map());
    this.rooms.get(room)!.set(identity, { canPublish: true });
  }

  /** Where the API finds LiveKit: next door, so without TLS. */
  get livekitAddress(): string {
    return addressOf(this.livekit);
  }

  /** Where it takes mails: next door as well. */
  get mailPort(): number {
    return this.mail.port;
  }

  async close(): Promise<void> {
    const servers = [this.door, this.livekit];
    const closed = servers.map((one) => once(one, 'close'));
    for (const one of servers) one.close();
    for (const socket of this.sockets) socket.destroy();
    await Promise.all([...closed, this.mail.close()]);
  }

  /** Its body. Null: it changed its mind. */
  private async read(request: Http2ServerRequest | IncomingMessage, response: Http2ServerResponse | ServerResponse): Promise<Buffer | null> {
    this.activity++;
    this.underWay++;
    (response as ServerResponse).once('close', () => {
      this.activity++;
      this.underWay--;
    });
    const parts: Buffer[] = [];
    try {
      for await (const part of request) parts.push(part as Buffer);
    } catch {
      return null;
    }
    return Buffer.concat(parts);
  }

  /** To an address that begins with a number it says that: `550.sam@…`. */
  private hearMail(line: string, { connection, socket }: Talk): string | undefined {
    const isOver = () => void (this.mailing.delete(connection) && this.underWay--);
    this.activity++;
    if (line === '') socket.once('close', isOver);
    if ((line === '' || line.startsWith('MAIL ')) && !this.mailing.has(connection)) {
      this.mailing.add(connection);
      this.underWay++;
    }
    if (line === '.') this.letters.push(this.mailRead());
    const no = /^RCPT TO:<(\d{3})\./.exec(line)?.[1];
    if (no || line === '.' || line === 'QUIT') isOver();
    return no && `${no} no`;
  }

  /** The last one that came. Its secret stands by itself, so that a story can use
   *  it, and the two servers' can be told apart from the text around them. */
  private mailRead(): { [key: string]: Json } {
    const { from, to, message, encrypted, user } = this.mail.mails.at(-1)!;
    const { fields, text, html } = readMail(message);
    const token = /\?token=([\w%-]+)/.exec(text)?.[1];
    const same = (what: string) => (token ? what.replaceAll(token, '…') : what);
    const known = fields.map(([name, value]) => {
      const isNow = name === 'Date' && Math.abs(Date.parse(value) - Date.now()) < 5000;
      return `${name}: ${isNow ? 'now' : value.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|=_[0-9a-f]{32}/, 'of its own')}`;
    });
    return { to: 'mail', path: to, from, known, text: same(text), html: html && same(html), token: token ?? null, encrypted, user, wrongs: this.mail.wrongs.splice(0) };
  }

  private async takeForLivekit(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const read = await this.read(request, response);
    if (!read) return;
    const body = json(read);
    const [head = '', claims = '', signature = ''] = String(request.headers.authorization).replace(/^Bearer /, '').split('.');
    const checked = signature === createHmac('sha256', settings.LIVEKIT_API_SECRET!).update(`${head}.${claims}`).digest('base64url');
    const { room = '', identity = '', permission } = body as { room?: string; identity?: string; permission?: Json };
    const there = this.rooms.get(room) ?? new Map<string, Json>();
    const what = request.url!.split('/').at(-1);
    // It is asked who is there at moments of each server's own, and as often as
    // it likes. That is no letter if it is well put.
    const asks = what === 'ListRooms' || what === 'ListParticipants';
    if (!asks || !checked) {
      this.letters.push({
        to: 'livekit', method: request.method!, path: request.url!, type: request.headers['content-type'] ?? null, device: `${room} ${identity}`, body,
        authorization: { checked, head: json(Buffer.from(head, 'base64url')), claims: json(Buffer.from(claims, 'base64url')) },
      });
    }
    if (what === 'RemoveParticipant') there.delete(identity);
    if (what === 'UpdateParticipant') there.set(identity, permission ?? null);
    const page = this.livekitPages.get([what, room].filter(Boolean).join(' '));
    if (page) return show(page, response);
    if (this.livekitSays === 'nothing') return;
    const found = asks || this.livekitSays === 'yes';
    response.writeHead(found ? 200 : 404, { 'content-type': 'application/json' });
    // For whoever looks for old passes: nobody in a story has come in with one.
    if (what === 'ListRooms') response.end('{"rooms":[]}');
    else if (what === 'ListParticipants') response.end(JSON.stringify({ participants: [...there].map(([person, may]) => ({ identity: person, permission: inItsWords(may) })) }));
    else response.end(found ? '{}' : JSON.stringify({ code: 'not_found', msg: 'participant does not exist' }));
  }

  private giveOut(letter: { [key: string]: Json }, { headers, socket }: IncomingMessage, response: ServerResponse): void {
    // Only Node says how long the connection is to stay.
    const { host: _host, connection: _connection, ...said } = headers;
    this.letters.push({ ...letter, secure: 'encrypted' in socket, headers: said as Json });
    void show(this.pages.get(`${letter.to}${letter.path}`) ?? { status: 404 }, response);
  }

  private async take(request: Http2ServerRequest | IncomingMessage, response: Http2ServerResponse | ServerResponse): Promise<void> {
    const body = await this.read(request, response);
    if (!body) return;
    const to = (('authority' in request && request.authority) || String(request.headers.host)).replace(/:443$/, '');
    const headers: { [name: string]: Json } = {};
    for (const [name, value] of Object.entries(request.headers)) if (SAYS_SOMETHING.test(name)) headers[name] = String(value);
    const [method, url] = [request.method!, request.url!];
    const letter: { [key: string]: Json } = { to, by: `HTTP/${request.httpVersion}`, method, path: url, headers };
    if (method === 'GET') return this.giveOut(letter, request as IncomingMessage, response as ServerResponse);
    const authorization = String(request.headers.authorization ?? '');
    const answer = (status: number, said?: Json) => {
      (response as ServerResponse).writeHead(status, said === undefined ? {} : { 'content-type': 'application/json' });
      response.end(said === undefined ? '' : JSON.stringify(said));
    };

    if (to === 'oauth2.googleapis.com') {
      // Each process asks for a token of its own when it needs one, so this is
      // no letter. It has to be right all the same.
      const form = new URLSearchParams(body.toString());
      const { assertion, ...rest } = Object.fromEntries(form);
      const token = signed(assertion ?? '', google.publicKey) as { [key: string]: { [key: string]: Json } };
      const right =
        JSON.stringify([method, url, headers['content-type'], rest]) ===
          JSON.stringify(['POST', '/token', 'application/x-www-form-urlencoded', { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer' }]) &&
        token.checked && token.claims!.iss === settings.FCM_CLIENT_EMAIL && token.claims!.aud === 'https://oauth2.googleapis.com/token' &&
        token.claims!.scope === 'https://www.googleapis.com/auth/firebase.messaging' && Number(token.claims!.exp) - Number(token.claims!.iat) === 3600;
      if (!right) this.letters.push({ ...letter, wrong: { rest, token } as Json });
      return answer(right ? 200 : 400, { access_token: 'ya29.twin', expires_in: 3600, token_type: 'Bearer' });
    }
    if (to === 'api.push.apple.com') {
      const device = url.split('/').at(-1)!;
      this.letters.push({ ...letter, authorization: signed(authorization.replace(/^bearer /, ''), apple.publicKey), body: json(body) });
      const [, status, reason] = APPLE_SAYS.find(([start]) => device.startsWith(start)) ?? [];
      return answer(status ?? 200, reason === undefined ? undefined : { reason });
    }
    if (to === 'fcm.googleapis.com' && url.startsWith('/v1/')) {
      const message = json(body) as { message?: { token?: string } };
      const device = message.message?.token ?? '';
      this.letters.push({ ...letter, device, authorization, body: message as Json });
      const [, status, error] = GOOGLE_SAYS.find(([start]) => device.startsWith(start)) ?? [];
      return answer(status ?? 200, error ? { error: { code: status!, ...error } } : { name: `projects/twin-run/messages/${this.letters.length}` });
    }
    const { accept, 'user-agent': agent, 'x-zekktris-event': event, 'x-zekktris-signature': signature } = request.headers;
    const from = { ...letter, accept: accept ?? null, agent: agent ?? null };
    if (event === undefined) {
      const [, token, key] = /^vapid t=(\S+), k=(\S+)$/.exec(authorization) ?? [];
      this.letters.push({ ...from, authorization: { ...(signed(token ?? '', vapidKey) as object), k: key ?? '' }, body: opened(body) });
    } else {
      const checked = signature === createHmac('sha256', SECRET_OF_BOTS).update(body).digest('hex');
      this.letters.push({ ...from, event: String(event), checked, body: json(body) });
    }
    const [, says = '201', after] = /^\/(\d{3})(?:-after-(\d+))?\//.exec(url) ?? [];
    if (after) await new Promise((resolve) => setTimeout(resolve, Number(after)));
    answer(Number(says));
  }
}

async function show({ status = 200, headers = {}, body = '', cut, after }: Page, response: ServerResponse): Promise<void> {
  if (after) await new Promise((done) => setTimeout(done, after));
  if (!status) return void response.socket?.destroy();
  response.writeHead(status, headers);
  if (cut) response.write(body, () => response.socket?.destroy());
  else response.end(body);
}

/** LiveKit takes `canPublish`, and answers with `can_publish`. */
const inItsWords = (permission: Json): Json =>
  Object.fromEntries(Object.entries(permission ?? {}).map(([name, value]) => [name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`), value as Json]));

const addressOf = (server: { address(): unknown }): string => `127.0.0.1:${(server.address() as AddressInfo).port}`;

/** How the token of an iPhone starts, and what Apple says to it. */
const APPLE_SAYS: Array<[string, number, string?]> = [
  ['dead', 410, 'Unregistered'],
  ['bad0', 400, 'BadDeviceToken'],
  ['bad1', 400, 'DeviceTokenNotForTopic'],
  ['bad2', 413, 'PayloadTooLarge'],
  ['bad3', 503, 'ServiceUnavailable'],
  ['bad4', 500],
];
/** The same for Google and a phone with Android. */
const about = (description: string, field = 'message.token'): Json => [{ '@type': 'type.googleapis.com/google.rpc.BadRequest', fieldViolations: [{ field, description }] }];
const GOOGLE_SAYS: Array<[string, number, { status: string; message: string; details?: Json }]> = [
  ['gone:', 404, { status: 'NOT_FOUND', message: 'Requested entity was not found.' }],
  ['gone2:', 400, { status: 'FAILED_PRECONDITION', message: 'x', details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }] }],
  ['bad0:', 400, { status: 'INVALID_ARGUMENT', message: 'The registration token is not a valid FCM registration token' }],
  ['bad1:', 400, { status: 'INVALID_ARGUMENT', message: 'Request contains an invalid argument.', details: about('x') }],
  ['bad2:', 400, { status: 'INVALID_ARGUMENT', message: 'Android message is too big', details: about('x', 'message.data') }],
  ['bad3:', 503, { status: 'UNAVAILABLE', message: 'The service is currently unavailable.' }],
];

const vapidKey = ((): KeyObject => {
  const point = Buffer.from(vapid.publicKey, 'base64url');
  const spki = Buffer.concat([Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex'), point]);
  return createPublicKey({ key: spki, format: 'der', type: 'spki' });
})();

export const json = (body: Buffer): Json => {
  try {
    return parse(body.toString());
  } catch {
    return `no JSON: ${body.toString()}`;
  }
};

/** What a token says, and whether the key it should be of has signed it. */
function signed(token: string, key: KeyObject): Json {
  const [head = '', claims = '', signature = ''] = token.split('.');
  const checked = verify('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'));
  const [readHead, readClaims] = [head, claims].map((part) => json(Buffer.from(part, 'base64url')));
  return { checked, head: readHead!, claims: readClaims! };
}

/** As the browser opens it (RFC 8291 and 8188). */
function opened(body: Buffer): Json {
  try {
    const salt = body.subarray(0, 16);
    const [record, length] = [body.readUInt32BE(16), body.readUInt8(20)];
    const theirs = body.subarray(21, 21 + length);
    const sealed = body.subarray(21 + length);
    const hkdf = (secret: Uint8Array, by: Uint8Array, info: string | Buffer, bytes: number) => Buffer.from(hkdfSync('sha256', secret, by, info, bytes));
    const secret = hkdf(browser.computeSecret(theirs), auth, Buffer.concat([Buffer.from('WebPush: info\0'), browser.getPublicKey(), theirs]), 32);
    const decipher = createDecipheriv('aes-128-gcm', hkdf(secret, salt, 'Content-Encoding: aes128gcm\0', 16), hkdf(secret, salt, 'Content-Encoding: nonce\0', 12));
    decipher.setAuthTag(sealed.subarray(-16));
    const text = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
    // A 2 ends the last record.
    return { record, end: text.at(-1)!, text: json(text.subarray(0, -1)) };
  } catch (why) {
    return `cannot be opened: ${(why as Error).message}`;
  }
}
