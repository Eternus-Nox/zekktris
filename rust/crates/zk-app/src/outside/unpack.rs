//! Undoing what a server did to a body to make it smaller
//! (https://www.rfc-editor.org/rfc/rfc9110#section-8.4).

use bytes::Bytes;
use flate2::read::{DeflateDecoder, MultiGzDecoder, ZlibDecoder};
use std::io::{ErrorKind, Read};

pub const WE_CAN: &str = "gzip, deflate";
/// Each works on what the one before has made of it.
const MOST: usize = 5;

/// What was done to a body, the last thing first. Empty if there is something
/// among it that we can't undo: then it stays as it came. `None`: nobody means
/// that well.
pub fn codings(said: &str) -> Option<Vec<Coding>> {
    let all: Vec<&str> = said.split(',').map(str::trim).collect();
    let known = |name: &&str| match name.to_ascii_lowercase().as_str() {
        "gzip" | "x-gzip" => Some(Coding::Gzip),
        "deflate" => Some(Coding::Deflate),
        _ => None,
    };
    (all.len() <= MOST).then(|| all.iter().rev().map(known).collect::<Option<_>>().unwrap_or_default())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Coding {
    Gzip,
    Deflate,
}

/// What `body` was before, and whether that is all of it. It never has more
/// than `longest` bytes, nor has anything on the way there: a few KB can stand
/// for gigabytes.
pub fn unpack(body: Bytes, codings: &[Coding], longest: usize) -> (Bytes, bool) {
    codings.iter().fold((body, true), |(packed, is_all), coding| {
        let (unpacked, is_all_of_it) = one(&packed, *coding, longest);
        (unpacked.into(), is_all && is_all_of_it)
    })
}

fn one(packed: &[u8], coding: Coding, longest: usize) -> (Vec<u8>, bool) {
    let mut reader: Box<dyn Read> = match coding {
        Coding::Gzip => Box::new(MultiGzDecoder::new(packed)),
        // It stands for zlib's format, but some servers send the bare data that
        // belongs inside it. The first byte tells.
        Coding::Deflate if packed.first().is_some_and(|byte| byte & 15 == 8) => Box::new(ZlibDecoder::new(packed)),
        Coding::Deflate => Box::new(DeflateDecoder::new(packed)),
    };
    let mut unpacked = Vec::new();
    let read = reader.by_ref().take(longest as u64 + 1).read_to_end(&mut unpacked);
    // Without its last bytes it is as good as it goes.
    let is_all = read.map_or_else(|e| e.kind() == ErrorKind::UnexpectedEof, |_| true) && unpacked.len() <= longest;
    unpacked.truncate(longest);
    (unpacked, is_all)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::Compression;
    use flate2::read::{DeflateEncoder, GzEncoder, ZlibEncoder};

    fn all(mut reader: impl Read) -> Vec<u8> {
        let mut all = Vec::new();
        reader.read_to_end(&mut all).unwrap();
        all
    }
    fn gzip(text: &[u8]) -> Vec<u8> {
        all(GzEncoder::new(text, Compression::default()))
    }
    fn zlib(text: &[u8]) -> Vec<u8> {
        all(ZlibEncoder::new(text, Compression::default()))
    }
    fn bare(text: &[u8]) -> Vec<u8> {
        all(DeflateEncoder::new(text, Compression::default()))
    }
    fn undone(packed: &[u8], said: &str, longest: usize) -> (Bytes, bool) {
        unpack(Bytes::copy_from_slice(packed), &codings(said).unwrap(), longest)
    }
    fn hello(packed: &[u8], said: &str) -> bool {
        undone(packed, said, 100_000) == (Bytes::from("hello"), true)
    }

    /// "hello", by Python's zlib.
    #[test]
    fn undoes_what_others_did() {
        let bytes = |hex: &str| zk_core::hex::read(hex).unwrap();
        assert!(hello(&bytes("1f8b08000000000002ffcb48cdc9c9070086a6103605000000"), "gzip"));
        assert!(hello(&bytes("1f8b08000000000002ffcb48cdc9c9070086a6103605000000"), " X-GZip "));
        assert!(hello(&bytes("789ccb48cdc9c90700062c0215"), "deflate"));
        assert!(hello(&bytes("cb48cdc9c90700"), "Deflate"));
        assert!(hello(&[gzip(b"he"), gzip(b"llo")].concat(), "gzip"));
        for said in ["", "br", "identity", "gzip, br", "zstd, gzip"] {
            assert!(hello(b"hello", said), "{said}");
        }
        for said in ["gzip", "deflate"] {
            assert_eq!(undone(b"", said, 9).0, "", "{said}");
            assert_eq!(undone(b"xhello, sam", said, 9), (Bytes::new(), false), "{said}");
        }
    }

    #[test]
    fn undoes_one_after_the_other_up_to_five() {
        let five = gzip(&bare(&zlib(&gzip(&gzip(b"hello")))));
        assert!(hello(&five, "gzip, gzip,deflate , deflate, gzip"));
        assert_eq!(codings("gzip,gzip,gzip,gzip,gzip,gzip"), None);
    }

    /// An unfinished page still has its beginning.
    #[test]
    fn goes_as_far_as_it_can() {
        // Nothing that could be made much smaller.
        let numbers = std::iter::successors(Some(1u32), |n| Some(n.wrapping_mul(1_664_525).wrapping_add(1_013_904_223)));
        let text: Vec<u8> = numbers.take(30_000).map(|n| (n >> 24) as u8).collect();
        for (packed, said) in [(gzip(&text), "gzip"), (zlib(&text), "deflate"), (bare(&text), "deflate")] {
            let (half, _) = undone(&packed[..packed.len() / 2], said, 100_000);
            assert!(half.len() > 5000 && text.starts_with(&half), "{said}: {}", half.len());
        }
    }

    #[test]
    fn never_makes_more_than_it_may() {
        let zeros = vec![0; 4 << 20];
        for (pack, said) in [(gzip as fn(&[u8]) -> Vec<u8>, "gzip"), (zlib, "deflate"), (bare, "deflate")] {
            let get = |size: usize| {
                let (unpacked, is_all) = undone(&pack(&zeros[..size]), said, 100_000);
                (unpacked.len(), is_all)
            };
            assert_eq!((get(100_000), get(100_001), get(4 << 20)), ((100_000, true), (100_000, false), (100_000, false)), "{said}");
        }
        // What it comes to is short, but something on the way isn't.
        let (unpacked, is_all) = undone(&gzip(&gzip(&zeros)), "gzip, gzip", 1000);
        assert!(!is_all && unpacked.len() <= 1000);
    }
}
