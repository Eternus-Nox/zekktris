/**
 * A passkey's public key
 * ----------------------
 * An authenticator sends it as a COSE_Key (RFC 9052, section 7), and it is
 * stored as it came. There are many kinds. These three are offered when a
 * passkey is made, so no other can sign in:
 *   EdDSA  Ed25519                     RFC 9053, sections 2.2 and 7.2
 *   ES256  P-256, uncompressed         RFC 9053, sections 2.1 and 7.1.1
 *   RS256  RSA, 2048 to 4096 bits      RFC 8230, section 4; RFC 8812, section 2
 *
 * The algorithm written in the key settles everything else about it: the kind
 * of key, the curve and the hash. Another curve with a known algorithm is
 * refused (WebAuthn, section 5.8.5), not tried. What else a key may say, about
 * its uses for example, is ignored: none of it changes which signatures fit.
 */
import { createPublicKey, verify, type KeyObject, type webcrypto } from 'node:crypto';
import { decodeCbor, type CborMap } from './cbor';

const EDDSA = -8;
const ES256 = -7;
const RS256 = -257;
/** What a new passkey may use, in the order it is offered. */
export const ALGORITHMS = [EDDSA, ES256, RS256] as const;

export interface CoseKey {
  alg: number;
  key: KeyObject;
}

/** The bytes under a label, as a JWK writes them. */
function octets(cose: CborMap, label: number, least: number, most = least): string {
  const value = cose.get(label);
  if (!Buffer.isBuffer(value) || value.length < least || value.length > most) {
    throw new Error('COSE key: part of the wrong size');
  }
  return value.toString('base64url');
}

function toJwk(cose: CborMap): webcrypto.JsonWebKey {
  // Labels: 1 the kind of key, 3 the algorithm, below zero what the kind needs.
  const kind = cose.get(1);
  const curve = cose.get(-1);
  switch (cose.get(3)) {
    case EDDSA:
      if (kind !== 1 || curve !== 6) break;
      return { kty: 'OKP', crv: 'Ed25519', x: octets(cose, -2, 32) };
    case ES256:
      if (kind !== 2 || curve !== 1) break;
      return { kty: 'EC', crv: 'P-256', x: octets(cose, -2, 32), y: octets(cose, -3, 32) };
    case RS256:
      if (kind !== 3) break;
      return { kty: 'RSA', n: octets(cose, -1, 256, 512), e: octets(cose, -2, 3) };
  }
  throw new Error('COSE key: not a kind that is offered');
}

/** Reads a stored or a new key. Throws if it isn't one a signature could fit. */
export function readCoseKey(bytes: Buffer): CoseKey {
  const cose = decodeCbor(bytes);
  if (!(cose instanceof Map)) throw new Error('COSE key: not a map');
  const jwk = toJwk(cose);
  // OpenSSL refuses a P-256 point that isn't on the curve, but takes any 32
  // bytes for Ed25519 and any numbers for RSA.
  const key = createPublicKey({ key: jwk, format: 'jwk' });
  if (jwk.kty === 'OKP' && !isEd25519Point(cose.get(-2) as Buffer)) {
    throw new Error('COSE key: not a point to use');
  }
  if (jwk.kty === 'RSA') {
    const { modulusLength = 0, publicExponent } = key.asymmetricKeyDetails ?? {};
    // 65537 is the only exponent in use. A large one would make each check slow.
    if (modulusLength < 2048 || publicExponent !== 65537n) {
      throw new Error('COSE key: weak RSA key');
    }
  }
  return { alg: cose.get(3) as number, key };
}

/** Whether `signature` was made with this key's other half over `data`. */
export function verifySignature({ alg, key }: CoseKey, data: Buffer, signature: Buffer): boolean {
  // Ed25519 does its own hashing. An ES256 signature comes in DER, which is
  // what OpenSSL expects.
  return verify(alg === EDDSA ? null : 'sha256', data, key, signature);
}

/** The prime and the constant d of Ed25519 (RFC 8032, section 5.1). */
const P = 2n ** 255n - 19n;
const D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;

/** Whether the bytes are a point of the curve (RFC 8032, section 5.1.3), and
    not one of the few of small order: for those, anyone can make signatures
    without a private key. */
function isEd25519Point(bytes: Buffer): boolean {
  // y, lowest byte first. The top bit is the sign of x.
  const y = BigInt(`0x${Buffer.from(bytes).reverse().toString('hex')}`) % 2n ** 255n;
  const yy = (y * y) % P;
  if (y >= P || yy <= 1n || (D * yy * yy + 2n * yy - 1n) % P === 0n) return false;
  // x² = (y² - 1) / (d·y² + 1), and that has a root exactly if the product of
  // the two has: if its power (P - 1) / 2 is 1.
  let base = ((yy - 1n) * (D * yy + 1n)) % P;
  let power = 1n;
  for (let left = (P - 1n) / 2n; left > 0n; left >>= 1n) {
    if (left & 1n) power = (power * base) % P;
    base = (base * base) % P;
  }
  return power === 1n;
}
