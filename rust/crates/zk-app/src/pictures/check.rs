//! What kind of picture a file is, and how large it gets when somebody looks at
//! it. Only its bytes count: other people's servers call things what they like.

/// Of a side, and of the whole. A few KB can stand for more than a phone has
/// memory.
const LONGEST: u64 = 8192;
const MOST: u64 = 40_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Wrong {
    NoPicture,
    TooLarge,
}

/// Its type, if it is one to show.
pub fn check(file: &[u8]) -> Result<&'static str, Wrong> {
    let (kind, size): (_, fn(&[u8]) -> Option<[u64; 2]>) = match file {
        [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, ..] => ("image/png", png),
        [0xff, 0xd8, 0xff, ..] => ("image/jpeg", jpeg),
        [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => ("image/gif", gif),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => ("image/webp", webp),
        [0, 0, 1, 0, 1..=64, 0, ..] => ("image/x-icon", ico),
        _ => return Err(Wrong::NoPicture),
    };
    match size(file) {
        None | Some([0, _] | [_, 0]) => Err(Wrong::NoPicture),
        Some([width, height]) if width.max(height) > LONGEST || width * height > MOST => Err(Wrong::TooLarge),
        Some(_) => Ok(kind),
    }
}

/// The number in so many bytes, the smallest one first, or last.
fn small_first<const N: usize>(file: &[u8], at: usize) -> Option<u64> {
    Some(file.get(at..at.checked_add(N)?)?.iter().rev().fold(0, |n, byte| n << 8 | u64::from(*byte)))
}
fn large_first<const N: usize>(file: &[u8], at: usize) -> Option<u64> {
    Some(file.get(at..at.checked_add(N)?)?.iter().fold(0, |n, byte| n << 8 | u64::from(*byte)))
}

fn png(file: &[u8]) -> Option<[u64; 2]> {
    (file.get(12..16)? == b"IHDR").then_some([large_first::<4>(file, 16)?, large_first::<4>(file, 20)?])
}

/// The first head of a frame says it (SOF0 to SOF15, but for three others in
/// between).
fn jpeg(file: &[u8]) -> Option<[u64; 2]> {
    let mut at = 2;
    while at + 9 < file.len() {
        let [0xff, mark] = file[at..at + 2] else { return None };
        match mark {
            0xff => at += 1,
            0x01 | 0xd0..=0xd7 => at += 2,
            0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf => return Some([large_first::<2>(file, at + 7)?, large_first::<2>(file, at + 5)?]),
            // The picture begins, or ends, without one.
            0xd9 | 0xda => return None,
            _ => at += 2 + large_first::<2>(file, at + 2)? as usize,
        }
    }
    None
}

fn webp(file: &[u8]) -> Option<[u64; 2]> {
    match file.get(12..16)? {
        b"VP8 " => Some([small_first::<2>(file, 26)? & 0x3fff, small_first::<2>(file, 28)? & 0x3fff]),
        b"VP8L" => {
            let sizes = small_first::<4>(file, 21)?;
            Some([(sizes & 0x3fff) + 1, (sizes >> 14 & 0x3fff) + 1])
        }
        b"VP8X" => Some([small_first::<3>(file, 24)? + 1, small_first::<3>(file, 27)? + 1]),
        _ => None,
    }
}

/// As far as its frames reach: a browser makes room for one that is larger than
/// the picture says it is.
fn gif(file: &[u8]) -> Option<[u64; 2]> {
    let number = |at| small_first::<2>(file, at);
    let mut size = [number(6)?, number(8)?];
    let colours = |byte: Option<&u8>| byte.filter(|byte| **byte & 0x80 != 0).map_or(0, |byte| 6 << (byte & 7));
    let past_data = |mut at: usize| {
        while let Some(length @ 1..) = file.get(at) {
            at += 1 + usize::from(*length);
        }
        at + 1
    };
    let mut at = 13 + colours(file.get(10));
    loop {
        match file.get(at) {
            Some(0x2c) if at + 10 <= file.len() => {
                for (side, i) in size.iter_mut().zip([at + 1, at + 3]) {
                    *side = (*side).max(number(i)? + number(i + 4)?);
                }
                at = past_data(at + 11 + colours(file.get(at + 9)));
            }
            Some(0x21) => at = past_data(at + 2),
            _ => return Some(size),
        }
    }
}

/// The largest of those in it, by what each says itself: in the list at the
/// beginning there is little room for the truth.
fn ico(file: &[u8]) -> Option<[u64; 2]> {
    let end = 6 + 16 * usize::from(file[4]);
    let list = file.get(6..end)?;
    let mut largest = [0, 0];
    for entry in list.chunks_exact(16) {
        let listed = [entry[0], entry[1]].map(|side| if side == 0 { 256 } else { u64::from(side) });
        let at = small_first::<4>(entry, 12)? as usize;
        let picture = file.get(at..).filter(|picture| at >= end && picture.len() >= 24)?;
        let [width, height] = if picture.starts_with(b"\x89PNG\r\n\x1a\n") {
            png(picture)?
        } else {
            // A bitmap has its mask below it, so it is twice as high. In the
            // oldest kind of head the numbers are shorter.
            let long = |at| Some(u64::from((small_first::<4>(picture, at)? as u32 as i32).unsigned_abs()));
            let is_oldest = small_first::<4>(picture, 0)? == 12;
            let sides = if is_oldest { [small_first::<2>(picture, 4)?, small_first::<2>(picture, 6)?] } else { [long(4)?, long(8)?] };
            [sides[0], sides[1].div_ceil(2)]
        };
        let size = [width.max(listed[0]), height.max(listed[1])];
        if size[0] * size[1] > largest[0] * largest[1] {
            largest = size;
        }
    }
    Some(largest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use zk_core::js;

    #[test]
    fn says_what_node_says() {
        let vectors: Value = serde_json::from_str(include_str!("../../tests/vectors/strange-pictures.json")).unwrap();
        let all = vectors.as_array().unwrap();
        for case in all {
            let file = js::base64(case[0].as_str().unwrap());
            let said = match check(&file) {
                Ok(kind) => kind,
                Err(Wrong::NoPicture) => "not-image",
                Err(Wrong::TooLarge) => "too-large",
            };
            assert_eq!(said, case[1], "{}", case[0]);
        }
        let so_many = |what: &str| all.iter().filter(|case| case[1] == what).count();
        for what in ["image/png", "image/jpeg", "image/gif", "image/webp", "image/x-icon", "not-image", "too-large"] {
            assert!(so_many(what) > 10, "{what}: {}", so_many(what));
        }
    }
}
