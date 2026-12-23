//! The one thing we want from a photo's EXIF block: which way up it goes.

/// 1 to 8; 1 if the block doesn't say, or can't be read.
pub fn orientation(block: &[u8]) -> u8 {
    find(block).filter(|o| (1..=8).contains(o)).map_or(1, |o| o as u8)
}

fn find(block: &[u8]) -> Option<u16> {
    // Some writers keep JPEG's marker in front of it.
    let tiff = block.strip_prefix(b"Exif\0\0").unwrap_or(block);
    let little = match tiff.get(..4)? {
        b"II*\0" => true,
        b"MM\0*" => false,
        _ => return None,
    };
    let u16_at = |at: usize| {
        let b = tiff.get(at..at.checked_add(2)?)?.try_into().ok()?;
        Some(if little { u16::from_le_bytes(b) } else { u16::from_be_bytes(b) })
    };
    let u32_at = |at: usize| {
        let b = tiff.get(at..at.checked_add(4)?)?.try_into().ok()?;
        Some(if little { u32::from_le_bytes(b) } else { u32::from_be_bytes(b) })
    };
    let list = u32_at(4)? as usize;
    let entries = u16_at(list)? as usize;
    (0..entries).find_map(|i| {
        let entry = list + 2 + i * 12;
        // Tag 0x0112, one 16-bit number, which then stands in the entry itself.
        let ours = u16_at(entry)? == 0x0112 && u16_at(entry + 2)? == 3 && u32_at(entry + 4)? == 1;
        ours.then(|| u16_at(entry + 8)).flatten()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn block(little: bool, value: u16) -> Vec<u8> {
        let mut b = if little { b"II*\0".to_vec() } else { b"MM\0*".to_vec() };
        let two = |v: u16| if little { v.to_le_bytes() } else { v.to_be_bytes() };
        let four = |v: u32| if little { v.to_le_bytes() } else { v.to_be_bytes() };
        b.extend(four(8));
        b.extend(two(2));
        for (tag, value) in [(0x010fu16, 9u16), (0x0112, value)] {
            b.extend(two(tag));
            b.extend(two(3));
            b.extend(four(1));
            b.extend(two(value));
            b.extend([0, 0]);
        }
        b.extend(four(0));
        b
    }

    #[test]
    fn reads_both_byte_orders() {
        for little in [true, false] {
            for o in 1..=8 {
                assert_eq!(orientation(&block(little, o)), o as u8);
                assert_eq!(orientation(&[b"Exif\0\0".to_vec(), block(little, o)].concat()), o as u8);
            }
            assert_eq!(orientation(&block(little, 0)), 1);
            assert_eq!(orientation(&block(little, 9)), 1);
        }
    }

    #[test]
    fn takes_nonsense_as_upright() {
        let good = block(true, 6);
        for n in 0..good.len() - 6 {
            assert_eq!(orientation(&good[..n.min(28)]), 1, "cut at {n}");
        }
        assert_eq!(orientation(b"II*\0\xff\xff\xff\xff"), 1);
        assert_eq!(orientation(b"II*\0\x08\0\0\0\xff\xff"), 1);
        assert_eq!(orientation(b""), 1);
    }
}
