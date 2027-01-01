//! The public key of a passkey, as its device sends it and as it is kept: a
//! COSE_Key (RFC 9052, section 7; apps/api/src/lib/cose.ts).
//!
//! The algorithm that is written in a key settles the rest: what kind it is, the
//! curve and the hash. Another curve with a known algorithm is refused, not
//! tried (WebAuthn, section 5.8.5). What else a key may say, about what it is
//! for, changes nothing about which signatures fit.
//!
//! There are many kinds. These three are offered to whoever makes a passkey, so
//! nobody signs in with another.

mod point;

use super::cbor::{self, Item, Wrong};
use aws_lc_rs::signature::{ECDSA_P256_SHA256_ASN1, ED25519, ParsedPublicKey, RSA_PKCS1_2048_8192_SHA256, RsaPublicKeyComponents, UnparsedPublicKey};
use point::is_point;
use std::ops::RangeInclusive;

const EDDSA: i64 = -8;
const ES256: i64 = -7;
const RS256: i64 = -257;
/// In the order in which they are offered.
pub const ALGORITHMS: [i64; 3] = [EDDSA, ES256, RS256];

/// The only one in use. With a large one each check would take long.
const EXPONENT: &[u8] = &[1, 0, 1];

pub enum Key<'a> {
    /// RFC 9053, sections 2.2 and 7.2.
    Ed25519(&'a [u8]),
    /// RFC 9053, sections 2.1 and 7.1.1.
    P256(ParsedPublicKey),
    /// With `EXPONENT`, and from 2048 to 4096 bits (RFC 8230, section 4, and
    /// RFC 8812, section 2).
    Rsa(&'a [u8]),
}

impl<'a> Key<'a> {
    /// A key that a signature can fit.
    pub fn read(bytes: &'a [u8]) -> Result<Key<'a>, Wrong> {
        let Item::Map(cose) = cbor::only(bytes)? else { return Err("COSE key: not a map") };
        // 1 is its kind and 3 the algorithm. What is below zero depends on the kind.
        let number = |label: i64| if let Some(Item::Number(number)) = cose.get(label) { Some(*number) } else { None };
        let part = |label: i64, size: RangeInclusive<usize>| match cose.get(label) {
            Some(Item::Bytes(part)) if size.contains(&part.len()) => Ok(*part),
            _ => Err("COSE key: part of the wrong size"),
        };
        const NO_POINT: Wrong = "COSE key: not a point to use";
        match (number(3), number(1), number(-1)) {
            (Some(EDDSA), Some(1), Some(6)) => {
                let y = part(-2, 32..=32)?;
                if is_point(y) { Ok(Key::Ed25519(y)) } else { Err(NO_POINT) }
            }
            (Some(ES256), Some(2), Some(1)) => {
                let point = [&[4], part(-2, 32..=32)?, part(-3, 32..=32)?].concat();
                ParsedPublicKey::new(&ECDSA_P256_SHA256_ASN1, point).map(Key::P256).map_err(|_| NO_POINT)
            }
            (Some(RS256), Some(3), _) => {
                let (n, e) = (part(-1, 256..=512)?, part(-2, 3..=3)?);
                let n = &n[n.iter().take_while(|byte| **byte == 0).count()..];
                let is_strong = n.len() > 256 || n.len() == 256 && n[0] >= 0x80;
                if is_strong && e == EXPONENT { Ok(Key::Rsa(n)) } else { Err("COSE key: weak RSA key") }
            }
            _ => Err("COSE key: not a kind that is offered"),
        }
    }

    pub fn algorithm(&self) -> i64 {
        match self {
            Key::Ed25519(_) => EDDSA,
            Key::P256(_) => ES256,
            Key::Rsa(_) => RS256,
        }
    }

    /// Whether `signature` was made over `data` with the other half of this key.
    pub fn fits(&self, data: &[u8], signature: &[u8]) -> bool {
        let checked = match self {
            Key::Ed25519(key) => UnparsedPublicKey::new(&ED25519, key).verify(data, signature),
            // Here it comes in DER.
            Key::P256(key) => key.verify_sig(data, signature),
            Key::Rsa(n) => RsaPublicKeyComponents { n: *n, e: EXPONENT }.verify(&RSA_PKCS1_2048_8192_SHA256, data, signature),
        };
        checked.is_ok()
    }
}

#[cfg(test)]
mod tests {
    use super::super::vectors::{bytes, vectors};
    use super::*;

    #[test]
    fn takes_the_keys_that_node_takes() {
        for (key, nodes) in vectors().keys {
            assert_eq!(Key::read(&bytes(&key)).map_or_else(|why| why, |_| "taken"), nodes, "{key}");
        }
    }

    #[test]
    fn finds_the_signatures_right_that_node_finds_right() {
        for (key, data, signature, fits) in vectors().signatures {
            let (key, data, signature) = (bytes(&key), bytes(&data), bytes(&signature));
            let key = Key::read(&key).unwrap();
            assert_eq!(key.fits(&data, &signature), fits, "{}: {signature:x?}", key.algorithm());
        }
    }

    #[test]
    fn no_signature_fits_once_a_bit_is_changed() {
        for (key, data, signature, _) in vectors().signatures.into_iter().filter(|(.., fits)| *fits) {
            let (key, mut data, mut signature) = (bytes(&key), bytes(&data), bytes(&signature));
            let key = Key::read(&key).unwrap();
            for bit in 0..signature.len() * 8 {
                signature[bit / 8] ^= 1 << (bit % 8);
                assert!(!key.fits(&data, &signature), "{}, bit {bit}", key.algorithm());
                signature[bit / 8] ^= 1 << (bit % 8);
            }
            for bit in 0..data.len() * 8 {
                data[bit / 8] ^= 1 << (bit % 8);
                assert!(!key.fits(&data, &signature), "{}, bit {bit} of the data", key.algorithm());
                data[bit / 8] ^= 1 << (bit % 8);
            }
            assert!(key.fits(&data, &signature));
        }
    }
}
