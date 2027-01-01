/**
 * Passkeys (Web Authentication Level 3)
 * -------------------------------------
 * The server's half of it: what a browser or an app is given to make a passkey
 * or to sign in with one, and the checks on what it sends back, in sections
 * 7.1 and 7.2 of https://www.w3.org/TR/webauthn-3/. Between the two requests
 * the challenge waits in auth/webauthn-challenges.
 *
 * A passkey is bound to a host name, the rpID, and a browser says from which
 * page it was used, the origin. Both are the web app's (PUBLIC_URL), so on a
 * developer's machine they are localhost and http://localhost:3000. The iPhone
 * app's passkeys name https:// and the rpID as their origin, which is the same
 * one. The Android app's would name its signing key (android:apk-key-hash:…),
 * and that isn't accepted.
 *
 * Left out on purpose:
 *  - Attestation, which is a manufacturer vouching for the device. None is
 *    asked for: people sign in with whatever they have.
 *  - Being shown inside another site's page. The proxy forbids it already.
 *  - Whether a passkey that couldn't be backed up when it was made suddenly
 *    can. What it said at the time isn't stored.
 *
 * Every error here has a fixed text that names the check and nothing of what
 * was sent, so that it can be logged.
 */
import { createHash, randomBytes } from 'node:crypto';
import { env } from '../env';
import { decodeCbor, readCbor, type CborMap } from './cbor';
import { ALGORITHMS, readCoseKey, verifySignature, type CoseKey } from './cose';

const sha256 = (data: string | Buffer): Buffer => createHash('sha256').update(data).digest();

const site = new URL(env.PUBLIC_URL);
const RP_ID = site.hostname;
const RP_ID_HASH = sha256(RP_ID);
const ORIGIN = site.origin;

/** How long the browser waits for the person. */
const TIMEOUT_MS = 60_000;

const newChallenge = (): string => randomBytes(32).toString('base64url');

/** What a passkey keeps of the account it is for. */
const userHandle = (userId: bigint): Buffer => Buffer.from(userId.toString());

/** How the device can be reached, in the browser's words ("internal", "usb").
    Only the browser reads it again. It may be a word nobody knows yet. */
function cleanTransports(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  return value
    .filter((t): t is string => typeof t === 'string' && /^[a-z-]{1,32}$/.test(t))
    .slice(0, 10);
}

/** For navigator.credentials.create(), in the form its parseCreationOptionsFromJSON
    takes. The Android app hands it to the system as it is. */
export function registrationOptions(
  user: { id: bigint; username: string; displayName: string },
  passkeys: Array<{ credentialId: string; transports: string | null }>,
) {
  return {
    challenge: newChallenge(),
    rp: { name: 'Zekktris', id: RP_ID },
    user: {
      id: userHandle(user.id).toString('base64url'),
      name: user.username,
      displayName: user.displayName,
    },
    pubKeyCredParams: ALGORITHMS.map((alg) => ({ alg, type: 'public-key' })),
    timeout: TIMEOUT_MS,
    attestation: 'none',
    // A device that has one of these offers no second one.
    excludeCredentials: passkeys.map((p) => ({
      id: p.credentialId,
      transports: cleanTransports(JSON.parse(p.transports || 'null')) ?? undefined,
      type: 'public-key',
    })),
    authenticatorSelection: {
      residentKey: 'preferred',
      // As for signing in, where it has to check who holds it.
      userVerification: 'required',
      requireResidentKey: false,
    },
    // Whether the passkey can be found without a name. Nothing reads the answer yet.
    extensions: { credProps: true },
    hints: [],
  };
}

/** For navigator.credentials.get(). It names no passkeys: the device shows
    those it has for this site. */
export function authenticationOptions() {
  return {
    rpId: RP_ID,
    challenge: newChallenge(),
    timeout: TIMEOUT_MS,
    // Makes the device ask for a fingerprint, a face or a PIN.
    // verifyAuthentication insists on it.
    userVerification: 'required',
  };
}

// What a device says about itself and the person (section 6.1).
const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;
const BACKUP_POSSIBLE = 0x08;
const BACKED_UP = 0x10;
const HAS_PASSKEY = 0x40;
const HAS_EXTENSIONS = 0x80;

/** A new passkey, as it is stored. */
interface NewPasskey {
  credentialId: string;
  publicKey: string;
  counter: number;
  transports: string[] | null;
  /** Kept by a password manager, not by one device alone. */
  backedUp: boolean;
}

/** Section 7.1. Throws unless `response` (RegistrationResponseJSON) holds a
    passkey made just now, for this site, in answer to `challenge`. */
export function verifyRegistration(response: unknown, challenge: string): NewPasskey {
  const { id, parts } = readCredential(response);
  const clientDataHash = checkClientData(parts.clientDataJSON, 'webauthn.create', challenge);
  const attestation = decodeCbor(fromBase64url(parts.attestationObject));
  if (!(attestation instanceof Map)) throw new Error('attestation: not a map');
  const authData = attestation.get('authData');
  if (!Buffer.isBuffer(authData)) throw new Error('attestation: no authenticator data');
  const { flags, counter, passkey } = readAuthenticatorData(authData);
  if (!passkey) throw new Error('authenticator data: no passkey');
  if (!passkey.id.equals(fromBase64url(id))) throw new Error('response: ID of another passkey');
  const key = readCoseKey(passkey.publicKey);
  checkAttestation(attestation, key, Buffer.concat([authData, clientDataHash]));
  return {
    credentialId: passkey.id.toString('base64url'),
    publicKey: passkey.publicKey.toString('base64url'),
    counter,
    transports: cleanTransports(parts.transports),
    backedUp: (flags & BACKED_UP) !== 0,
  };
}

/** Section 7.2, for the stored passkey that `response` (AuthenticationResponseJSON)
    names. Returns its new counter, or null when the signature isn't the
    passkey's. Throws when something else is wrong. */
export function verifyAuthentication(
  response: unknown,
  challenge: string,
  stored: { userId: bigint; credentialId: string; publicKey: string; counter: number },
): number | null {
  const { id, parts } = readCredential(response);
  if (id !== stored.credentialId) throw new Error('response: ID of another passkey');
  // The ID has said already whose passkey this is. If the device names the
  // account too, it has to be the same one.
  if (parts.userHandle && !fromBase64url(parts.userHandle).equals(userHandle(stored.userId))) {
    throw new Error('response: for another account');
  }
  const clientDataHash = checkClientData(parts.clientDataJSON, 'webauthn.get', challenge);
  const authData = fromBase64url(parts.authenticatorData);
  const { flags, counter } = readAuthenticatorData(authData);
  // A passkey stands in for the password and the second factor. So having the
  // device is not enough: it has to have checked who holds it.
  if (!(flags & USER_VERIFIED)) throw new Error('authenticator data: person not checked');
  const key = readCoseKey(fromBase64url(stored.publicKey));
  const signature = fromBase64url(parts.signature);
  if (!verifySignature(key, Buffer.concat([authData, clientDataHash]), signature)) return null;
  // A passkey that counts its uses only counts up. If it doesn't, there are two
  // of it. Those that are synced between devices always say 0.
  if ((counter > 0 || stored.counter > 0) && counter <= stored.counter) {
    throw new Error('authenticator data: counter not higher than last time');
  }
  return counter;
}

/** Whether it can be a credential ID at all: base64url, 1023 bytes at most. */
export function isCredentialId(id: unknown): id is string {
  return typeof id === 'string' && /^[\w-]{1,1364}$/.test(id);
}

type Json = Record<string, unknown>;

function toObject(value: unknown): Json {
  if (typeof value !== 'object' || value === null) throw new Error('response: not an object');
  return value as Json;
}

/** What both kinds of response have around them. */
function readCredential(response: unknown): { id: string; parts: Json } {
  const { id, rawId, type, response: parts } = toObject(response);
  if (!isCredentialId(id) || id !== rawId) throw new Error('response: no proper ID');
  if (type !== 'public-key') throw new Error('response: not a passkey');
  return { id, parts: toObject(parts) };
}

/** In characters. Far more than any part of a response has. */
const MAX_LENGTH = 64 * 1024;

function fromBase64url(value: unknown): Buffer {
  if (typeof value !== 'string' || value.length > MAX_LENGTH) {
    throw new Error('response: part missing or too long');
  }
  // Buffer skips what isn't base64url, so see that nothing was. The standard
  // wants no padding, but some software adds it.
  const bytes = Buffer.from(value, 'base64url');
  const text = bytes.toString('base64url');
  if (value !== text && value !== text.padEnd(Math.ceil(text.length / 4) * 4, '=')) {
    throw new Error('response: not base64url');
  }
  return bytes;
}

/** Section 5.8.1: what the browser was asked, and from which page. Returns the
    hash of it, which is what the passkey signs. */
function checkClientData(value: unknown, type: string, challenge: string): Buffer {
  const bytes = fromBase64url(value);
  let clientData: Json;
  try {
    clientData = toObject(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    // JSON.parse's own error would quote the text.
    throw new Error('client data: not a JSON object');
  }
  if (clientData.type !== type) throw new Error('client data: for something else');
  if (clientData.challenge !== challenge) throw new Error('client data: another challenge');
  if (clientData.origin !== ORIGIN) throw new Error('client data: another origin');
  if (clientData.crossOrigin || clientData.topOrigin) {
    throw new Error('client data: inside another site');
  }
  return sha256(bytes);
}

/** Section 6.1: hash of the rpID (32 bytes), flags (1), counter (4), and for a
    new passkey its device model (16), length of the ID (2), ID and public key.
    When signing in it shouldn't have those. If it does, they change nothing. */
function readAuthenticatorData(data: Buffer): {
  flags: number;
  counter: number;
  passkey: { id: Buffer; publicKey: Buffer } | null;
} {
  if (data.length < 37) throw new Error('authenticator data: cut short');
  if (!data.subarray(0, 32).equals(RP_ID_HASH)) throw new Error('authenticator data: another site');
  const flags = data[32]!;
  if (!(flags & USER_PRESENT)) throw new Error('authenticator data: nobody present');
  if (flags & BACKED_UP && !(flags & BACKUP_POSSIBLE)) {
    throw new Error('authenticator data: backed up, which it says it can not be');
  }
  let end = 37;
  let passkey = null;
  if (flags & HAS_PASSKEY) {
    if (data.length < end + 18) throw new Error('authenticator data: cut short');
    const idStart = end + 18;
    const keyStart = idStart + data.readUInt16BE(end + 16);
    end = readCbor(data, keyStart).end;
    passkey = { id: data.subarray(idStart, keyStart), publicKey: data.subarray(keyStart, end) };
  }
  if (flags & HAS_EXTENSIONS) {
    const extensions = readCbor(data, end);
    if (!(extensions.value instanceof Map)) throw new Error('authenticator data: odd extensions');
    end = extensions.end;
  }
  if (end !== data.length) throw new Error('authenticator data: bytes after the end');
  return { flags, counter: data.readUInt32BE(33), passkey };
}

/** What section 7.1 says about attestation, for a site that asks for none. The
    browser then sends an empty statement, or one signed with the new passkey
    itself, which at least shows that it works (section 5.1.3). */
function checkAttestation(attestation: CborMap, key: CoseKey, signed: Buffer): void {
  const format = attestation.get('fmt');
  const statement = attestation.get('attStmt');
  if (typeof format !== 'string') throw new Error('attestation: no format');
  if (format === 'none') {
    if (!(statement instanceof Map) || statement.size > 0) {
      throw new Error('attestation: not empty');
    }
  } else if (format === 'packed' && statement instanceof Map && !statement.has('x5c')) {
    const signature = statement.get('sig');
    if (
      statement.get('alg') !== key.alg ||
      !Buffer.isBuffer(signature) ||
      !verifySignature(key, signed, signature)
    ) {
      throw new Error('attestation: wrong signature');
    }
  }
  // The rest are manufacturers' statements, which the browser should have taken
  // out. They aren't read, as if it had. To refuse them would keep nobody out:
  // whoever sends one can leave it out.
}
