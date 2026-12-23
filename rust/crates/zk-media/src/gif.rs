//! GIF, read by hand: a stack of pictures with at most 256 colours each, from
//! 1989. Files that break the rules a little are shown the way browsers do.

use crate::film::{Area, Canvas, Film, Frame, Then, lasts};
use crate::picture::Leave;
use crate::read::{DAMAGED, check};

pub struct Gif<'a> {
    file: &'a [u8],
    at: usize,
    /// For the frames that bring no colours of their own.
    colours: &'a [u8],
    canvas: Canvas,
    frames: usize,
    plays: u32,
    /// The pixels of the frame at hand, as places in the list of colours.
    places: Vec<u8>,
}

/// What a GIF is made of, after its header.
enum Block<'a> {
    Control { then: Then, delay: u16, unseen: Option<u8> },
    Plays(u32),
    Image(Image<'a>),
}

struct Image<'a> {
    area: Area,
    colours: Option<&'a [u8]>,
    /// Every eighth row first, then the ones between.
    woven: bool,
    /// Bits that a colour takes.
    bits: u8,
    data: &'a [u8],
}

fn u16_at(file: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_le_bytes(file.get(at..at + 2)?.try_into().ok()?))
}

/// A list of colours, if the flags say that one stands here.
fn list<'a>(file: &'a [u8], at: &mut usize, flags: u8) -> Option<&'a [u8]> {
    if flags & 0x80 == 0 {
        return None;
    }
    let list = file.get(*at..*at + (6 << (flags & 7)))?;
    *at += list.len();
    Some(list)
}

/// Data comes in pieces of up to 255 bytes, each after its length. An empty
/// one is the last, unless the file ends first.
fn pieces<'a>(file: &'a [u8], at: &mut usize) -> &'a [u8] {
    let start = (*at).min(file.len());
    while let Some(n) = file.get(*at) {
        *at += 1 + usize::from(*n);
        if *n == 0 {
            break;
        }
    }
    *at = (*at).min(file.len());
    &file[start..*at]
}

/// The bytes in those pieces.
fn joined(mut pieces: &[u8]) -> Vec<u8> {
    let mut all = Vec::with_capacity(pieces.len());
    while let [n, rest @ ..] = pieces {
        let (piece, rest) = rest.split_at(usize::from(*n).min(rest.len()));
        all.extend_from_slice(piece);
        pieces = rest;
    }
    all
}

/// The next block that matters here. `None` at the end of the pictures.
fn block<'a>(file: &'a [u8], at: &mut usize) -> Option<Block<'a>> {
    loop {
        let kind = *file.get(*at)?;
        *at += 1;
        match kind {
            0x2c => {
                let side = |i: usize| u16_at(file, *at + i).map(usize::from);
                let area = Area { x: side(0)?, y: side(2)?, width: side(4)?, height: side(6)? };
                let flags = *file.get(*at + 8)?;
                *at += 9;
                let colours = list(file, at, flags);
                let bits = *file.get(*at)?;
                *at += 1;
                let data = pieces(file, at);
                return Some(Block::Image(Image { area, colours, woven: flags & 0x40 != 0, bits, data }));
            }
            0x21 => {
                let label = *file.get(*at)?;
                *at += 1;
                match (label, pieces(file, at)) {
                    (0xf9, [4, flags, a, b, unseen, ..]) => {
                        let then = match flags >> 2 & 7 {
                            2 => Then::Clear,
                            3 => Then::Restore,
                            _ => Then::Keep,
                        };
                        let unseen = (flags & 1 != 0).then_some(*unseen);
                        return Some(Block::Control { then, delay: u16::from_le_bytes([*a, *b]), unseen });
                    }
                    (0xff, [11, name @ ..]) if name.starts_with(b"NETSCAPE2.0") || name.starts_with(b"ANIMEXTS1.0") => {
                        if let [3, 1, a, b, ..] = name[11..] {
                            // How often it starts again; 0 is for ever.
                            let again = u32::from(u16::from_le_bytes([a, b]));
                            return Some(Block::Plays(if again == 0 { 0 } else { again + 1 }));
                        }
                    }
                    _ => {} // a remark
                }
            }
            _ => return None, // the end, or no GIF any more
        }
    }
}

impl<'a> Gif<'a> {
    pub fn open(file: &'a [u8]) -> Result<Gif<'a>, Leave> {
        let side = |at| u16_at(file, at).map(usize::from).ok_or(DAMAGED);
        let (mut width, mut height) = (side(6)?, side(8)?);
        let flags = *file.get(10).ok_or(DAMAGED)?;
        let mut at = 13;
        let colours = list(file, &mut at, flags).unwrap_or_default();
        // Once through, without looking at a pixel.
        let (mut frames, mut plays) = (0, 1);
        let mut ahead = at;
        while let Some(block) = block(file, &mut ahead) {
            match block {
                Block::Plays(n) => plays = n,
                Block::Control { .. } => {}
                Block::Image(i) => {
                    if frames == 0 {
                        // Some say the whole is smaller than what's in it.
                        width = width.max(i.area.x + i.area.width);
                        height = height.max(i.area.y + i.area.height);
                    }
                    frames += 1;
                }
            }
        }
        if frames == 0 {
            return Err(DAMAGED);
        }
        let (width, height) = check(width, height)?;
        Ok(Gif { file, at, colours, canvas: Canvas::new(width, height), frames, plays, places: Vec::new() })
    }
}

impl Film for Gif<'_> {
    fn size(&self) -> (usize, usize, usize) {
        (self.canvas.width, self.canvas.height, self.frames)
    }

    fn plays(&self) -> u32 {
        self.plays
    }

    fn next(&mut self) -> Option<Frame<'_>> {
        let (mut then, mut delay, mut unseen) = (Then::Keep, 0, None);
        let image = loop {
            match block(self.file, &mut self.at)? {
                Block::Control { then: t, delay: d, unseen: u } => (then, delay, unseen) = (t, d, u),
                Block::Plays(_) => {}
                Block::Image(image) => break image,
            }
        };
        let Image { area, woven, .. } = image;
        let colours = image.colours.unwrap_or(self.colours).as_chunks::<3>().0;
        unpack(&joined(image.data), image.bits, area.width * area.height, &mut self.places);
        self.canvas.begin(area, then);
        let rows = weave(area.height, woven);
        for (y, row) in rows.zip(self.places.chunks(area.width.max(1))) {
            self.canvas.draw(area, y, row.iter().map(|place| {
                let colour = colours.get(usize::from(*place))?;
                (unseen != Some(*place)).then_some([colour[0], colour[1], colour[2], 255])
            }));
        }
        Some(self.canvas.frame(lasts(u32::from(delay) * 10)))
    }
}

/// Which row comes when.
fn weave(height: usize, woven: bool) -> Box<dyn Iterator<Item = usize>> {
    if !woven {
        return Box::new(0..height);
    }
    Box::new([(0, 8), (4, 8), (2, 4), (1, 2)].into_iter().flat_map(move |(first, step)| (first..height).step_by(step)))
}

/// Undoes LZW. Each code stands for a row of pixels that has been written
/// before, so it is enough to remember where in `out` that was.
fn unpack(data: &[u8], bits: u8, wanted: usize, out: &mut Vec<u8>) {
    out.clear();
    // Two bits at least, even for black and white.
    if !(2..=8).contains(&bits) {
        return;
    }
    let clear = 1usize << bits;
    let mut known = [(0usize, 0usize); 4096]; // where it starts, how long it is
    let (mut next, mut size) = (clear + 2, u32::from(bits) + 1);
    let mut last: Option<(usize, usize)> = None;
    let (mut held, mut count) = (0u32, 0);
    let mut bytes = data.iter();
    while out.len() < wanted {
        while count < size {
            let Some(b) = bytes.next() else { return };
            held |= u32::from(*b) << count;
            count += 8;
        }
        let code = held as usize & ((1 << size) - 1);
        held >>= size;
        count -= size;
        if code == clear {
            (next, size, last) = (clear + 2, u32::from(bits) + 1, None);
            continue;
        }
        let start = out.len();
        if code < clear {
            out.push(code as u8);
        } else if code > clear + 1 && code < next {
            let (from, len) = known[code];
            out.extend_from_within(from..from + len);
        } else if let Some((from, len)) = last.filter(|_| code == next && next < 4096) {
            // The one that is just about to be known: the last one and its own
            // first pixel.
            out.extend_from_within(from..from + len);
            out.push(out[from]);
        } else {
            return; // the end, or nonsense
        }
        if let Some((from, len)) = last
            && next < 4096
        {
            known[next] = (from, len + 1);
            next += 1;
            if next == 1 << size && size < 12 {
                size += 1;
            }
        }
        last = Some((start, out.len() - start));
    }
    out.truncate(wanted);
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use proptest::prelude::*;
    use std::collections::HashMap;

    /// The other direction. `patient` waits before it forgets what it knows,
    /// as some programs do.
    fn pack(places: &[u8], bits: u8, patient: bool) -> Vec<u8> {
        let clear = 1u16 << bits;
        let (mut out, mut held, mut count) = (Vec::new(), 0u32, 0u32);
        let mut write = |code: u16, size: u32| {
            held |= u32::from(code) << count;
            count += size;
            while count >= 8 {
                out.push(held as u8);
                held >>= 8;
                count -= 8;
            }
        };
        let mut known: HashMap<(u16, u8), u16> = HashMap::new();
        let (mut next, mut size) = (clear + 2, u32::from(bits) + 1);
        write(clear, size);
        let mut row: Option<u16> = None;
        for place in places {
            let Some(so_far) = row else {
                row = Some(u16::from(*place));
                continue;
            };
            if let Some(longer) = known.get(&(so_far, *place)) {
                row = Some(*longer);
                continue;
            }
            write(so_far, size);
            if next < 4096 {
                known.insert((so_far, *place), next);
                // The reader is one behind.
                if next == 1 << size && size < 12 {
                    size += 1;
                }
                next += 1;
            } else if !patient {
                write(clear, size);
                known.clear();
                (next, size) = (clear + 2, u32::from(bits) + 1);
            }
            row = Some(u16::from(*place));
        }
        if let Some(code) = row {
            write(code, size);
            if next == 1 << size && next < 4096 && size < 12 {
                size += 1;
            }
        }
        write(clear + 1, size);
        write(0, 7);
        out
    }

    fn in_pieces(data: &[u8]) -> Vec<u8> {
        let mut out: Vec<u8> = data.chunks(255).flat_map(|c| [&[c.len() as u8], c].concat()).collect();
        out.push(0);
        out
    }

    pub struct Part {
        pub area: Area,
        pub places: Vec<u8>,
        /// 0 to 7, as the file has it.
        pub then: u8,
        pub delay: u16,
        pub unseen: Option<u8>,
        pub woven: bool,
    }

    /// A GIF with the 8 colours that are off or on in red, green and blue.
    pub fn gif(width: u16, height: u16, again: Option<u16>, parts: &[Part]) -> Vec<u8> {
        let mut out = b"GIF89a".to_vec();
        out.extend(width.to_le_bytes());
        out.extend(height.to_le_bytes());
        out.extend([0x82, 0, 0]);
        out.extend((0..8u8).flat_map(|i| [i & 1, i >> 1 & 1, i >> 2].map(|on| on * 255)));
        if let Some(n) = again {
            out.extend(b"\x21\xff\x0bNETSCAPE2.0\x03\x01");
            out.extend(n.to_le_bytes());
            out.push(0);
        }
        for p in parts {
            out.extend([0x21, 0xf9, 4, p.then << 2 | u8::from(p.unseen.is_some())]);
            out.extend(p.delay.to_le_bytes());
            out.extend([p.unseen.unwrap_or(0), 0, 0x2c]);
            for n in [p.area.x, p.area.y, p.area.width, p.area.height] {
                out.extend((n as u16).to_le_bytes());
            }
            out.extend([if p.woven { 0x40 } else { 0 }, 3]);
            let places: Vec<u8> = if p.woven {
                weave(p.area.height, true).flat_map(|y| p.places[y * p.area.width..][..p.area.width].to_vec()).collect()
            } else {
                p.places.clone()
            };
            out.extend(in_pieces(&pack(&places, 3, false)));
        }
        out.push(0x3b);
        out
    }

    /// A square of each colour in turn, on a white ground, two pixels further
    /// to the right each time.
    pub fn moving(width: usize, height: usize, frames: usize) -> Vec<u8> {
        let mut parts = vec![part([0, 0, width, height], &vec![7; width * height], 1, None)];
        parts.extend((1..frames).map(|i| {
            let side = height / 2;
            Part { delay: 5 + i as u16, ..part([i * 2, height / 4, side, side], &vec![(i % 7) as u8; side * side], 3, None) }
        }));
        gif(width as u16, height as u16, Some(0), &parts)
    }

    fn part(area: [usize; 4], places: &[u8], then: u8, unseen: Option<u8>) -> Part {
        let [x, y, width, height] = area;
        Part { area: Area { x, y, width, height }, places: places.to_vec(), then, delay: 7, unseen, woven: false }
    }

    /// The colours of a frame as places again; 9 where nothing is.
    fn shown(f: &Frame<'_>) -> Vec<u8> {
        f.pixels.as_chunks::<4>().0.iter().map(|[r, g, b, solid]| if *solid == 0 { 9 } else { r & 1 | g & 2 | b & 4 }).collect()
    }

    #[test]
    fn draws_one_frame_over_the_other() {
        // Kept, cleared, put back as it was, kept.
        let file = gif(3, 2, Some(0), &[
            part([0, 0, 3, 2], &[1, 1, 1, 2, 2, 2], 1, None),
            part([1, 0, 2, 1], &[3, 4], 2, Some(4)),
            part([0, 1, 1, 1], &[5], 3, None),
            part([2, 1, 1, 1], &[6], 0, None),
        ]);
        let mut g = Gif::open(&file).ok().unwrap();
        assert_eq!((g.size(), g.plays()), ((3, 2, 4), 0));
        let f = g.next().unwrap();
        assert_eq!((shown(&f), f.lasts), (vec![1, 1, 1, 2, 2, 2], 70));
        assert_eq!(shown(&g.next().unwrap()), [1, 3, 1, 2, 2, 2]);
        assert_eq!(shown(&g.next().unwrap()), [1, 9, 9, 5, 2, 2]);
        assert_eq!(shown(&g.next().unwrap()), [1, 9, 9, 2, 2, 6]);
        assert!(g.next().is_none());
    }

    #[test]
    fn takes_what_others_write_too() {
        // Part of a frame lies outside, the size at the top is too small, it
        // starts again twice, a remark stands between, the end is missing.
        let mut file = gif(1, 1, Some(2), &[part([0, 0, 2, 2], &[1, 2, 3, 4], 0, None), part([1, 1, 2, 2], &[5, 6, 7, 0], 0, None)]);
        file.pop();
        let remark = b"\x21\xfe\x03abc\x00";
        let at = 13 + 24;
        file.splice(at..at, remark.iter().copied());
        let mut g = Gif::open(&file).ok().unwrap();
        assert_eq!((g.size(), g.plays()), ((2, 2, 2), 3));
        assert_eq!(shown(&g.next().unwrap()), [1, 2, 3, 4]);
        assert_eq!(shown(&g.next().unwrap()), [1, 2, 3, 5]);
        // Without a word about it, it plays once.
        assert_eq!(Gif::open(&gif(1, 1, None, &[part([0, 0, 1, 1], &[1], 0, None)])).ok().unwrap().plays(), 1);
        assert!(Gif::open(b"GIF89a\x01\x00\x01\x00\x00\x00\x00\x3b").is_err());
    }

    #[test]
    fn a_frame_may_be_woven() {
        for height in 1..20 {
            let places: Vec<u8> = (0..height * 5).map(|i| (i * i % 8) as u8).collect();
            let file = gif(5, height as u16, None, &[Part { woven: true, ..part([0, 0, 5, height], &places, 0, None) }]);
            assert_eq!(shown(&Gif::open(&file).ok().unwrap().next().unwrap()), places);
        }
    }

    proptest! {
        #[test]
        fn unpacks_what_was_packed(bits in 2u8..=8, seed in any::<u32>(), dull in 1u32..60, len in 0usize..40_000, patient in any::<bool>()) {
            // Runs and noise in turn, enough of it to fill the list of codes.
            let mut n = seed;
            let mut places = Vec::new();
            while places.len() < len {
                n = n.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let run = (n >> 8) % dull + 1;
                places.extend(std::iter::repeat_n((n >> 24) as u8 & ((1u16 << bits) - 1) as u8, run as usize));
            }
            places.truncate(len);
            let mut out = Vec::new();
            unpack(&pack(&places, bits, patient), bits, len, &mut out);
            prop_assert_eq!(out, places);
        }

        #[test]
        fn reads_any_noise(data in prop::collection::vec(any::<u8>(), 0..3000), bits in any::<u8>(), wanted in 0usize..5000) {
            let mut out = Vec::new();
            unpack(&data, bits, wanted, &mut out);
            prop_assert!(out.len() <= wanted);
        }
    }
}
