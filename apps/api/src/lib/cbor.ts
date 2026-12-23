/**
 * CBOR, the way passkeys use it
 * -----------------------------
 * A new passkey arrives in CBOR (RFC 8949), and its public key is stored that
 * way. Authenticators may only write a small part of CBOR (CTAP 2.1, section
 * 8): every length given up front and in its shortest form, no tags, no key
 * twice in a map, arrays and maps at most four deep. This reads that part and
 * refuses everything else, because anyone can send these bytes. How many of
 * them there may be is for the caller to say.
 *
 * Floating point numbers, null and undefined are allowed there too, but
 * nothing in a passkey has them, so they are refused as well. Not checked is
 * the order that CTAP asks for in the keys of a map: they are looked up by
 * name here, and an authenticator that sorts them wrongly does no harm.
 */

export type Cbor = number | string | boolean | Buffer | Cbor[] | CborMap;
export type CborMap = Map<number | string, Cbor>;

const MAX_DEPTH = 4;
/** In one array or map. Far more than any in a passkey has. */
const MAX_ITEMS = 100;
/** The smallest number that needs 1, 2, 4 and 8 bytes after the first one. */
const LEAST = [24, 2 ** 8, 2 ** 16, 2 ** 32] as const;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The item that begins at `start`, and where the bytes after it begin. Byte
    strings in it are views of `bytes`, not copies. */
export function readCbor(bytes: Buffer, start = 0): { value: Cbor; end: number } {
  let at = start;

  const take = (length: number): Buffer => {
    if (length > bytes.length - at) throw new Error('CBOR: cut short');
    at += length;
    return bytes.subarray(at - length, at);
  };

  /** What the first byte leads to: a number, a length or a count. */
  const argument = (info: number): number => {
    if (info < 24) return info;
    // 28 to 30 mean nothing, 31 is a length to be found out on the way.
    if (info > 27) throw new Error('CBOR: no length');
    const size = 1 << (info - 24);
    const field = take(size);
    const value = size === 8 ? Number(field.readBigUInt64BE()) : field.readUIntBE(0, size);
    if (value < LEAST[info - 24]!) throw new Error('CBOR: longer than needed');
    if (value > Number.MAX_SAFE_INTEGER) throw new Error('CBOR: number too large');
    return value;
  };

  /** How many items an array or a map at this depth has. */
  const count = (info: number, depth: number): number => {
    if (depth === MAX_DEPTH) throw new Error('CBOR: too deep');
    const items = argument(info);
    if (items > MAX_ITEMS) throw new Error('CBOR: too many items');
    return items;
  };

  const item = (depth: number): Cbor => {
    const first = take(1)[0]!;
    const info = first & 0x1f;
    switch (first >> 5) {
      case 0:
        return argument(info);
      case 1:
        return -1 - argument(info);
      case 2:
        return take(argument(info));
      case 3:
        return utf8.decode(take(argument(info)));
      case 4: {
        const list: Cbor[] = [];
        for (let left = count(info, depth); left > 0; left--) list.push(item(depth + 1));
        return list;
      }
      case 5: {
        const map: CborMap = new Map();
        for (let left = count(info, depth); left > 0; left--) {
          const key = item(depth + 1);
          if (typeof key !== 'number' && typeof key !== 'string') throw new Error('CBOR: odd key');
          if (map.has(key)) throw new Error('CBOR: key twice');
          map.set(key, item(depth + 1));
        }
        return map;
      }
      default:
        if (first === 0xf4) return false;
        if (first === 0xf5) return true;
        throw new Error('CBOR: kind of item no passkey has');
    }
  };

  return { value: item(0), end: at };
}

/** The one item that `bytes` is. */
export function decodeCbor(bytes: Buffer): Cbor {
  const { value, end } = readCbor(bytes);
  if (end !== bytes.length) throw new Error('CBOR: bytes after the end');
  return value;
}
