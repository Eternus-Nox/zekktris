//! How large a picture says it is (apps/api/src/lib/imageHeader.ts).
//!
//! No pixel is decoded, so a file that claims 60,000 × 60,000 costs nothing to
//! look at, and there is no decoder here for it to attack.

use memchr::memmem;
use std::io;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Png,
    Jpeg,
    Gif,
    Webp,
    /// Or HEIC, which is built the same way.
    Avif,
    Bmp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Header {
    /// Going by the file itself, whatever its name says.
    pub format: Format,
    /// As it is shown: a photo taken with the camera on its side is turned.
    pub width: u32,
    pub height: u32,
    /// More than one when it moves.
    pub frames: u32,
}

/// `None`: it is something else, or stops before it has said. `read` fills a
/// buffer from there on, as far as the file goes.
pub fn header(read: impl Fn(&mut [u8], u64) -> io::Result<usize>) -> Option<Header> {
    let mut b = Look { read, part: Vec::new(), from: 0 };
    let start: [u8; 12] = b.get(0)?;
    let found = match &start {
        [0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n', ..] => png(&mut b),
        [0xff, 0xd8, 0xff, ..] => jpeg(&mut b),
        [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => gif(&mut b),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P'] => webp(&mut b),
        [_, _, _, _, b'f', b't', b'y', b'p', ..] => avif(&b.up_to(0, 64 * 1024)),
        [b'B', b'M', ..] => bmp(&mut b),
        _ => None,
    };
    found.filter(|h| h.width > 0 && h.height > 0)
}

/// A file of which a part is in memory.
struct Look<F> {
    read: F,
    part: Vec<u8>,
    from: u64,
}

impl<F: Fn(&mut [u8], u64) -> io::Result<usize>> Look<F> {
    const PART: usize = 64 * 1024;

    /// `None`: the file stops before that.
    fn get<const N: usize>(&mut self, at: u64) -> Option<[u8; N]> {
        let there = |look: &Self| look.part.get(usize::try_from(at.checked_sub(look.from)?).ok()?..)?.first_chunk().copied();
        there(self).or_else(|| {
            (self.part, self.from) = (self.up_to(at, Self::PART), at);
            there(self)
        })
    }

    /// Less, where the file stops.
    fn up_to(&self, at: u64, most: usize) -> Vec<u8> {
        let mut bytes = vec![0; most];
        let mut len = 0;
        while let Ok(more @ 1..) = (self.read)(&mut bytes[len..], at + len as u64) {
            len += more;
        }
        bytes.truncate(len);
        bytes
    }

    fn byte(&mut self, at: u64) -> Option<u8> {
        self.get(at).map(|[b]| b)
    }
}

fn png(b: &mut Look<impl Fn(&mut [u8], u64) -> io::Result<usize>>) -> Option<Header> {
    let (width, height) = (u32::from_be_bytes(b.get(16)?), u32::from_be_bytes(b.get(20)?));
    // An animated one says how many frames before the first pixel.
    let (mut frames, mut at) = (1, 8);
    while let Some([s0, s1, s2, s3, k0, k1, k2, k3, f0, f1, f2, f3]) = b.get(at) {
        match &[k0, k1, k2, k3] {
            b"acTL" => frames = u32::from_be_bytes([f0, f1, f2, f3]).max(1),
            b"IDAT" | b"IEND" => {}
            _ => {
                at += 12 + u64::from(u32::from_be_bytes([s0, s1, s2, s3]));
                continue;
            }
        }
        break;
    }
    Some(Header { format: Format::Png, width, height, frames })
}

fn jpeg(b: &mut Look<impl Fn(&mut [u8], u64) -> io::Result<usize>>) -> Option<Header> {
    let (mut turned, mut at) = (false, 2);
    loop {
        let [0xff, marker] = b.get(at)? else { return None };
        if marker == 0xff {
            at += 1; // padding
            continue;
        }
        let size = u16::from_be_bytes(b.get(at + 2)?);
        match marker {
            0xc4 | 0xc8 | 0xcc => {}
            0xc0..=0xcf => {
                let (height, width) = (u16::from_be_bytes(b.get(at + 5)?).into(), u16::from_be_bytes(b.get(at + 7)?).into());
                let (width, height) = if turned { (height, width) } else { (width, height) };
                return Some(Header { format: Format::Jpeg, width, height, frames: 1 });
            }
            // The picture began, or ended.
            0xd9 | 0xda => return None,
            0xe1 => turned = turned || is_on_its_side(&b.up_to(at + 4, usize::from(size).saturating_sub(2))),
            _ => {}
        }
        at += 2 + u64::from(size);
    }
}

/// Whether an EXIF block says that width and height are swapped: orientation
/// (tag 0x0112) 5 to 8. One that is cut off counts as if it weren't there.
fn is_on_its_side(block: &[u8]) -> bool {
    let Some(t) = block.strip_prefix(b"Exif\0\0") else { return false };
    let little = t.starts_with(b"II");
    let u16 = |at: usize| t.get(at..)?.first_chunk().map(|b| if little { u16::from_le_bytes(*b) } else { u16::from_be_bytes(*b) });
    let turned = || {
        let list = t.get(4..)?.first_chunk().map(|b| if little { u32::from_le_bytes(*b) } else { u32::from_be_bytes(*b) })? as usize;
        let mut entries = (0..usize::from(u16(list)?)).map(|i| list + 2 + i * 12);
        let entry = entries.find(|entry| u16(*entry).is_none_or(|tag| tag == 0x0112))?;
        Some((5..=8).contains(&u16(entry + 8)?))
    };
    turned().unwrap_or(false)
}

fn gif(b: &mut Look<impl Fn(&mut [u8], u64) -> io::Result<usize>>) -> Option<Header> {
    let table = |flags: u8| if flags & 0x80 == 0 { 0 } else { 3 << ((flags & 7) + 1) };
    let size = |[w0, w1, h0, h1]: [u8; 4]| (u16::from_le_bytes([w0, w1]), u16::from_le_bytes([h0, h1]));
    let (mut width, mut height) = size(b.get(6)?);
    let (mut frames, mut at) = (0, 13 + table(b.byte(10)?));
    loop {
        at = match b.byte(at) {
            Some(0x2c) => {
                frames += 1;
                if let Some(frame) = b.get(at + 5) {
                    // It may be larger than the picture says, and is decoded all
                    // the same.
                    let (its_width, its_height) = size(frame);
                    (width, height) = (width.max(its_width), height.max(its_height));
                }
                at + 11 + table(b.byte(at + 9).unwrap_or(0))
            }
            Some(0x21) => at + 2,
            // The end, or not a GIF any more.
            _ => break,
        };
        // Blocks of up to 255 bytes, each after its length, until an empty one.
        while let Some(size @ 1..) = b.byte(at) {
            at += u64::from(size) + 1;
        }
        at += 1;
    }
    Some(Header { format: Format::Gif, width: width.into(), height: height.into(), frames: frames.max(1) })
}

fn webp(b: &mut Look<impl Fn(&mut [u8], u64) -> io::Result<usize>>) -> Option<Header> {
    let of = |width, height, frames| Some(Header { format: Format::Webp, width, height, frames });
    match &b.get(12)? {
        b"VP8 " => of(u32::from(u16::from_le_bytes(b.get(26)?) & 0x3fff), u32::from(u16::from_le_bytes(b.get(28)?) & 0x3fff), 1),
        b"VP8L" => {
            let bits = u32::from_le_bytes(b.get(21)?);
            of((bits & 0x3fff) + 1, (bits >> 14 & 0x3fff) + 1, 1)
        }
        b"VP8X" => {
            let (mut frames, mut at) = (0, 12);
            while let Some([k0, k1, k2, k3, s0, s1, s2, s3]) = b.get(at) {
                frames += u32::from([k0, k1, k2, k3] == *b"ANMF");
                let size = u64::from(u32::from_le_bytes([s0, s1, s2, s3]));
                at += 8 + size + size % 2;
            }
            let [w0, w1, w2, h0, h1, h2] = b.get(24)?;
            of(u32::from_le_bytes([w0, w1, w2, 0]) + 1, u32::from_le_bytes([h0, h1, h2, 0]) + 1, frames.max(1))
        }
        _ => None,
    }
}

/// The sizes stand in `ispe` boxes near the start. A large picture is stored
/// in tiles, each with a size of its own, so the largest is the picture's.
fn avif(start: &[u8]) -> Option<Header> {
    let mut largest = (0, 0);
    for at in memmem::find_iter(start, b"ispe") {
        let [w0, w1, w2, w3, h0, h1, h2, h3] = *start.get(at + 8..)?.first_chunk()?;
        let (width, height) = (u32::from_be_bytes([w0, w1, w2, w3]), u32::from_be_bytes([h0, h1, h2, h3]));
        if u64::from(width) * u64::from(height) > u64::from(largest.0) * u64::from(largest.1) {
            largest = (width, height);
        }
    }
    Some(Header { format: Format::Avif, width: largest.0, height: largest.1, frames: 1 })
}

fn bmp(b: &mut Look<impl Fn(&mut [u8], u64) -> io::Result<usize>>) -> Option<Header> {
    let (width, height) = (i32::from_le_bytes(b.get(18)?).unsigned_abs(), i32::from_le_bytes(b.get(22)?).unsigned_abs());
    Some(Header { format: Format::Bmp, width, height, frames: 1 })
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use serde_json::{Value, json};

    /// The file, in reads of at most so many bytes.
    fn told(file: &[u8], at_once: usize) -> Value {
        let read = |into: &mut [u8], at: u64| {
            let rest = file.get(at as usize..).unwrap_or_default();
            let n = rest.len().min(into.len()).min(at_once);
            into[..n].copy_from_slice(&rest[..n]);
            Ok(n)
        };
        header(read).map_or(Value::Null, |h| json!([format!("{:?}", h.format).to_lowercase(), h.width, h.height, h.frames]))
    }

    #[test]
    fn reads_what_node_reads() {
        let vectors: Value = serde_json::from_str(include_str!("../tests/vectors/headers.json")).unwrap();
        let mut wrong = Vec::new();
        for [file, expected] in vectors.as_array().unwrap().iter().map(|v| [&v[0], &v[1]]) {
            let bytes = STANDARD.decode(file.as_str().unwrap()).unwrap();
            for at_once in [5, usize::MAX] {
                let here = told(&bytes, at_once);
                if here != *expected {
                    wrong.push(format!("{file} at {at_once}\n  node {expected}\n  here {here}"));
                }
            }
        }
        assert!(vectors.as_array().unwrap().len() > 300 && wrong.is_empty(), "{} are wrong\n{}", wrong.len(), wrong[..wrong.len().min(10)].join("\n"));
    }

    #[test]
    fn finds_what_is_far_behind() {
        // 100,000 blocks of 255 bytes, then a second picture.
        let mut gif = b"GIF89a\x05\0\x06\0\0\0\0,\0\0\0\0\x05\0\x06\0\0\x02".to_vec();
        for _ in 0..100_000 {
            gif.push(255);
            gif.extend([7; 255]);
        }
        gif.extend(b"\0,\0\0\0\0\x05\0\x06\0\0\x02\0;");
        assert_eq!(told(&gif, usize::MAX), json!(["gif", 5, 6, 2]));
    }
}
