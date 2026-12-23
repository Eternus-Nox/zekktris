/**
 * Web Push messages
 * -----------------
 * What a notification for a browser has to be before lib/publicPost.ts can
 * hand it to the browser's push service: encrypted, so that only that browser
 * can read it (RFC 8291, in the content coding of RFC 8188), and with a token
 * saying which server it comes from (VAPID, RFC 8292).
 *
 * Only what services/push.ts sends: one short text, to be kept for four weeks,
 * of normal urgency. Left out on purpose:
 *  - the older "aesgcm" form, and the API key Google asked for before VAPID.
 *    The browsers the web app runs in all read the form used here.
 *  - texts in more than one record. RFC 8291 allows one, and a push service
 *    need not take more than 4096 bytes.
 *  - padding. A push service can tell how long a text is, as it always could.
 */
import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  type ECDH,
} from 'node:crypto';

/** A browser's subscription, as it sent it. */
export interface Subscriber {
  endpoint: string;
  /** Its public key, a point on P-256. */
  p256dh: string;
  /** A secret of its own, so the public key isn't enough to write to it. */
  auth: string;
}

/** The most a push service has to take (RFC 8030, section 7.2). */
const BODY_BYTES_MAX = 4096;
/** What that leaves for the text: a header (salt, record size, length of our
    key, our key) goes before it, a last byte and a checksum after it. */
export const WEB_PUSH_MAX_BYTES = BODY_BYTES_MAX - (16 + 4 + 1 + 65) - (1 + 16);

/** Why a message can't be sent. The name is what push.ts logs, and all it
    logs. */
const refused = (name: 'BadSubscription' | 'MessageTooLong', message: string): Error =>
  Object.assign(new Error(message), { name });

/** A key written as text, or null if it isn't one of that length. The form is
    checked because Buffer.from leaves out whatever it can't read. */
function keyBytes(text: string, form: RegExp, length: number): Buffer | null {
  if (!form.test(text)) return null;
  const key = Buffer.from(text, 'base64url');
  return key.length === length ? key : null;
}

// ── Encryption ─────────────────────────────────────────────────────────────

const hkdf = (secret: Buffer, salt: Buffer, info: string | Buffer, length: number): Buffer =>
  Buffer.from(hkdfSync('sha256', secret, salt, info, length));

/** RFC 8188, for a text that fits one record. Exported for the RFC's example. */
export function encryptRecord(text: Buffer, secret: Buffer, salt: Buffer, keyId: Buffer): Buffer {
  const key = hkdf(secret, salt, 'Content-Encoding: aes128gcm\0', 16);
  const nonce = hkdf(secret, salt, 'Content-Encoding: nonce\0', 12);
  const cipher = createCipheriv('aes-128-gcm', key, nonce);
  const sizes = Buffer.alloc(5);
  sizes.writeUInt32BE(BODY_BYTES_MAX, 0);
  sizes.writeUInt8(keyId.length, 4);
  return Buffer.concat([
    salt,
    sizes,
    keyId,
    cipher.update(text),
    // Says that this record is the last. A 1 would promise another.
    cipher.update(Buffer.from([2])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

/** RFC 8291: a text only the subscriber can read. The sender's key and the
    salt must be new for every message; they are parameters for the sake of the
    RFC's example alone. */
export function encryptFor(to: Subscriber, text: Buffer, sender: ECDH, salt: Buffer): Buffer {
  // Browsers write their keys as base64url without "=". Plain base64 is read
  // too, as it was before this module.
  const form = /^[\w+/-]+={0,2}$/;
  const theirKey = keyBytes(to.p256dh, form, 65);
  const auth = keyBytes(to.auth, form, 16);
  // 4 is for a point written out in full. OpenSSL would read another form of
  // the same length.
  if (theirKey?.[0] !== 4 || !auth) {
    throw refused('BadSubscription', 'a key of the wrong length or form');
  }
  let shared: Buffer;
  try {
    shared = sender.computeSecret(theirKey);
  } catch {
    throw refused('BadSubscription', 'the key is not a point on the curve');
  }
  const ourKey = sender.getPublicKey();
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), theirKey, ourKey]);
  return encryptRecord(text, hkdf(shared, auth, info, 32), salt, ourKey);
}

// ── VAPID ──────────────────────────────────────────────────────────────────

/** The Authorization header for a push service, named by its origin. */
export type Vapid = (origin: string) => string;

/** RFC 8292 allows a token 24 hours. */
const TOKEN_LASTS_S = 12 * 60 * 60;
/** How long one is used again, which the RFC encourages (section 5). A fan-out
    is mostly messages to one or two push services, and signing costs about a
    quarter of what a message does. */
const TOKEN_KEPT_MS = 60 * 60_000;
/** Anyone can name new push services without end. */
export const TOKENS_MAX = 100;

const TOKEN_HEAD = Buffer.from('{"typ":"JWT","alg":"ES256"}').toString('base64url');

/** Speaks for this server with its keys from the environment. `contact` is a
    mailto: or https: address. Throws if a key isn't one. */
export function vapidSigner(contact: string, publicKey: string, privateKey: string): Vapid {
  const form = /^[\w-]+$/;
  if (!keyBytes(publicKey, form, 65)) {
    throw new Error('the public VAPID key must be 65 bytes as base64url, without "="');
  }
  const secret = keyBytes(privateKey, form, 32);
  if (!secret) {
    throw new Error('the private VAPID key must be 32 bytes as base64url, without "="');
  }
  const pair = createECDH('prime256v1');
  pair.setPrivateKey(secret);
  const point = pair.getPublicKey();
  const key = createPrivateKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: point.toString('base64url', 1, 33),
      y: point.toString('base64url', 33),
      d: secret.toString('base64url'),
    },
  });
  const kept = new Map<string, { header: string; at: number }>();

  return (origin) => {
    const now = Date.now();
    const last = kept.get(origin);
    // Before `at` means the clock was wrong then, and so is the token.
    if (last && now >= last.at && now - last.at < TOKEN_KEPT_MS) return last.header;
    const claims = { aud: origin, exp: Math.floor(now / 1000) + TOKEN_LASTS_S, sub: contact };
    const signed = `${TOKEN_HEAD}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}`;
    // JWTs want the two numbers of a signature as they are, not in ASN.1.
    const signature = sign('sha256', Buffer.from(signed), { key, dsaEncoding: 'ieee-p1363' });
    const header = `vapid t=${signed}.${signature.toString('base64url')}, k=${publicKey}`;
    if (kept.size >= TOKENS_MAX) kept.clear();
    kept.set(origin, { header, at: now });
    return header;
  };
}

/** A new key pair, as the environment holds one (scripts/vapid-keys.ts). */
export function generateVapidKeys(): { publicKey: string; privateKey: string } {
  // A JWK's numbers are always written in full. ECDH.getPrivateKey() leaves
  // out leading zeros, and one key in 256 would come out too short.
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y, d } = privateKey.export({ format: 'jwk' }) as Record<'x' | 'y' | 'd', string>;
  const point = [Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')];
  return { publicKey: Buffer.concat(point).toString('base64url'), privateKey: d };
}

// ── The request ────────────────────────────────────────────────────────────

/** What to POST to the subscription's endpoint. Throws if there is no way to
    write to it, or the text is longer than WEB_PUSH_MAX_BYTES. */
export function webPushRequest(
  vapid: Vapid,
  to: Subscriber,
  text: string,
): { headers: Record<string, string>; body: Buffer } {
  const bytes = Buffer.from(text);
  if (bytes.length > WEB_PUSH_MAX_BYTES) throw refused('MessageTooLong', 'the text is too long');
  // Read as postPublic reads it. Two readings can differ in the host, and one
  // server would be handed the token that is for another.
  const address = URL.canParse(to.endpoint) ? new URL(to.endpoint) : null;
  if (address?.protocol !== 'https:') {
    throw refused('BadSubscription', 'the endpoint is not an https address');
  }
  const sender = createECDH('prime256v1');
  sender.generateKeys();
  const body = encryptFor(to, bytes, sender, randomBytes(16));
  return {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'aes128gcm',
      // Four weeks, for a browser that isn't running. FCM keeps none longer.
      TTL: '2419200',
      Urgency: 'normal',
      Authorization: vapid(address.origin),
    },
    body,
  };
}
