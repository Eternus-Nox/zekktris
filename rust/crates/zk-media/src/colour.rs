//! Photos from phones often hold colours in Display P3, cameras' in Adobe RGB:
//! the same numbers mean stronger colours there. The profile that says so is
//! thrown away with the rest of the file, so the numbers are converted to what
//! a picture without a profile is taken for, sRGB.
//!
//! Only profiles made of three curves and a matrix, which is what those are.
//! With another kind the numbers stay as they are.

use std::sync::LazyLock;

/// How red, green and blue come to light, and that light in sRGB's primaries.
#[derive(Debug, Clone, PartialEq)]
pub struct Colours {
    curves: [Vec<f32>; 3],
    matrix: [[f32; 3]; 3],
}

/// From XYZ, as profiles hold it (D50), to sRGB's light.
const TO_SRGB: [[f32; 3]; 3] = [
    [3.133_856, -1.616_866_7, -0.490_614_6],
    [-0.978_768_4, 1.916_141_5, 0.033_454],
    [0.071_945_3, -0.228_991_4, 1.405_242_7],
];

/// sRGB's number for an amount of light, in 65536 steps.
static NUMBERS: LazyLock<Vec<u8>> = LazyLock::new(|| {
    let number = |light: f32| if light <= 0.003_130_8 { light * 12.92 } else { 1.055 * light.powf(1.0 / 2.4) - 0.055 };
    (0..=65535u32).map(|i| (number(i as f32 / 65535.0) * 255.0).round() as u8).collect()
});

impl Colours {
    /// `None` for sRGB itself, and for a profile that isn't of our kind.
    pub fn read(profile: &[u8]) -> Option<Colours> {
        if profile.get(16..20)? != b"RGB " || profile.get(20..24)? != b"XYZ " || profile.get(36..40)? != b"acsp" {
            return None;
        }
        let columns = [xyz(tag(profile, b"rXYZ")?)?, xyz(tag(profile, b"gXYZ")?)?, xyz(tag(profile, b"bXYZ")?)?];
        let curves = [curve(tag(profile, b"rTRC")?)?, curve(tag(profile, b"gTRC")?)?, curve(tag(profile, b"bTRC")?)?];
        let mut matrix = [[0.0; 3]; 3];
        for (row, to) in matrix.iter_mut().zip(TO_SRGB) {
            for (cell, column) in row.iter_mut().zip(columns) {
                *cell = to[0] * column[0] + to[1] * column[1] + to[2] * column[2];
            }
        }
        let colours = Colours { curves, matrix };
        (!colours.is_srgb()).then_some(colours)
    }

    fn is_srgb(&self) -> bool {
        let steps = [0u8, 40, 128, 210, 255];
        let mut probes: Vec<u8> = Vec::new();
        for r in steps {
            for g in steps {
                steps.iter().for_each(|b| probes.extend([r, g, *b]));
            }
        }
        let mut converted = probes.clone();
        self.to_srgb(&mut converted, 3);
        probes.iter().zip(&converted).all(|(a, b)| a.abs_diff(*b) <= 2)
    }

    pub fn to_srgb(&self, pixels: &mut [u8], channels: usize) {
        for p in pixels.chunks_exact_mut(channels) {
            let light = [0, 1, 2].map(|i| self.curves[i][usize::from(p[i])]);
            for (i, row) in self.matrix.iter().enumerate() {
                let l = row[0] * light[0] + row[1] * light[1] + row[2] * light[2];
                p[i] = NUMBERS[(l.clamp(0.0, 1.0) * 65535.0) as usize];
            }
        }
    }
}

fn number(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(b.get(at..at.checked_add(4)?)?.try_into().ok()?))
}

/// The format's fractions: 16 bits before the point, 16 after it.
fn fraction(b: &[u8], at: usize) -> Option<f32> {
    Some(number(b, at)?.cast_signed() as f32 / 65536.0)
}

fn tag<'a>(profile: &'a [u8], name: &[u8; 4]) -> Option<&'a [u8]> {
    let count = number(profile, 128)?.min(200) as usize;
    (0..count).find_map(|i| {
        let entry = profile.get(132 + i * 12..144 + i * 12)?;
        if &entry[..4] != name {
            return None;
        }
        let from = number(entry, 4)? as usize;
        profile.get(from..from.checked_add(number(entry, 8)? as usize)?)
    })
}

fn xyz(tag: &[u8]) -> Option<[f32; 3]> {
    (tag.get(..4)? == b"XYZ ").then_some(())?;
    Some([fraction(tag, 8)?, fraction(tag, 12)?, fraction(tag, 16)?])
}

/// Light for each of the 256 numbers.
fn curve(tag: &[u8]) -> Option<Vec<f32>> {
    let steps = (0..=255u8).map(|i| f32::from(i) / 255.0);
    match tag.get(..4)? {
        b"curv" => {
            let points: Vec<f32> = tag
                .get(12..)?
                .as_chunks()
                .0
                .iter()
                .take(number(tag, 8)? as usize)
                .map(|b| f32::from(u16::from_be_bytes(*b)))
                .collect();
            Some(match points[..] {
                [] => steps.collect(),
                // One number is an exponent, with 8 bits after the point.
                [gamma] => steps.map(|x| x.powf(gamma / 256.0)).collect(),
                _ => steps
                    .map(|x| {
                        let at = x * (points.len() - 1) as f32;
                        let (low, part) = (at as usize, at.fract());
                        let high = points[(low + 1).min(points.len() - 1)];
                        (points[low] * (1.0 - part) + high * part) / 65535.0
                    })
                    .collect(),
            })
        }
        b"para" => {
            let kind = tag.get(8..10)?;
            let n = |i: usize| fraction(tag, 12 + i * 4);
            // Every kind is the last one with some of its numbers left out.
            let (g, a, b, c, d, e, f) = match kind {
                [0, 0] => (n(0)?, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0),
                [0, 1] => (n(0)?, n(1)?, n(2)?, 0.0, -n(2)? / n(1)?, 0.0, 0.0),
                [0, 2] => (n(0)?, n(1)?, n(2)?, 0.0, -n(2)? / n(1)?, n(3)?, n(3)?),
                [0, 3] => (n(0)?, n(1)?, n(2)?, n(3)?, n(4)?, 0.0, 0.0),
                [0, 4] => (n(0)?, n(1)?, n(2)?, n(3)?, n(4)?, n(5)?, n(6)?),
                _ => return None,
            };
            Some(steps.map(|x| if x >= d { (a * x + b).max(0.0).powf(g) + e } else { c * x + f }).collect())
        }
        _ => None,
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// A profile as small as they get. `curve` is one tag's bytes.
    pub fn profile(columns: [[f32; 3]; 3], curve: &[u8]) -> Vec<u8> {
        let fix = |v: f32| ((v * 65536.0).round() as i32).to_be_bytes();
        let mut tags: Vec<(&[u8; 4], Vec<u8>)> = Vec::new();
        for (name, c) in [b"rXYZ", b"gXYZ", b"bXYZ"].into_iter().zip(columns) {
            tags.push((name, [b"XYZ \0\0\0\0".to_vec(), c.into_iter().flat_map(fix).collect()].concat()));
        }
        [b"rTRC", b"gTRC", b"bTRC"].into_iter().for_each(|name| tags.push((name, curve.to_vec())));
        let mut p = vec![0; 128];
        p[16..20].copy_from_slice(b"RGB ");
        p[20..24].copy_from_slice(b"XYZ ");
        p[36..40].copy_from_slice(b"acsp");
        p.extend((tags.len() as u32).to_be_bytes());
        let mut at = 132 + tags.len() * 12;
        for (name, bytes) in &tags {
            p.extend_from_slice(*name);
            p.extend((at as u32).to_be_bytes());
            p.extend((bytes.len() as u32).to_be_bytes());
            at += bytes.len();
        }
        tags.into_iter().for_each(|(_, bytes)| p.extend(bytes));
        p
    }

    /// sRGB's curve, as Apple's profiles write it.
    pub fn srgb_curve() -> Vec<u8> {
        let mut c = b"para\0\0\0\0\0\x03\0\0".to_vec();
        for v in [2.4, 1.0 / 1.055, 0.055 / 1.055, 1.0 / 12.92, 0.04045f32] {
            c.extend(((v * 65536.0).round() as i32).to_be_bytes());
        }
        c
    }

    const SRGB: [[f32; 3]; 3] = [[0.4361, 0.2225, 0.0139], [0.3851, 0.7169, 0.0971], [0.1431, 0.0606, 0.7141]];
    pub const DISPLAY_P3: [[f32; 3]; 3] = [[0.5151, 0.2412, -0.0011], [0.292, 0.6922, 0.0419], [0.1571, 0.0666, 0.7841]];

    #[test]
    fn leaves_srgb_alone() {
        assert_eq!(Colours::read(&profile(SRGB, &srgb_curve())), None);
        // Also when it is written as a table.
        let mut table = b"curv\0\0\0\0\0\0\x04\0".to_vec();
        for i in 0..1024 {
            let x = i as f32 / 1023.0;
            let light = if x <= 0.04045 { x / 12.92 } else { ((x + 0.055) / 1.055).powf(2.4) };
            table.extend(((light * 65535.0).round() as u16).to_be_bytes());
        }
        assert_eq!(Colours::read(&profile(SRGB, &table)), None);
    }

    #[test]
    fn converts_display_p3() {
        let p3 = Colours::read(&profile(DISPLAY_P3, &srgb_curve())).unwrap();
        // From ColorSync and other converters: P3 (200, 100, 50) is sRGB
        // (214, 94, 31) or so. Greys are the same in both.
        let mut px = [200, 100, 50, 128, 128, 128, 255, 255, 255, 0, 0, 0];
        p3.to_srgb(&mut px, 3);
        for (is, should) in px[..3].iter().zip([214u8, 94, 31]) {
            assert!(is.abs_diff(should) <= 3, "{px:?}");
        }
        for (is, should) in px[3..].iter().zip([128u8, 128, 128, 255, 255, 255, 0, 0, 0]) {
            assert!(is.abs_diff(should) <= 1, "{px:?}");
        }
        // How solid a pixel is isn't a colour.
        let mut px = [200, 100, 50, 77];
        p3.to_srgb(&mut px, 4);
        assert_eq!(px[3], 77);
    }

    #[test]
    fn reads_an_exponent() {
        let gamma = b"curv\0\0\0\0\0\0\0\x01\x02\x33".to_vec(); // 2.2
        let adobe = [[0.6097, 0.3111, 0.0195], [0.2053, 0.6257, 0.0609], [0.1492, 0.0632, 0.7446]];
        let c = Colours::read(&profile(adobe, &gamma)).unwrap();
        let mut px = [128, 128, 128, 100, 200, 100];
        c.to_srgb(&mut px, 3);
        assert!(px[0].abs_diff(127) <= 2 && px[0].abs_diff(px[2]) <= 1, "{px:?}");
        assert!(px[3] < 30 && px[4] > 198, "greener than sRGB: {px:?}");
    }

    #[test]
    fn takes_nonsense_as_nothing() {
        let good = profile(DISPLAY_P3, &srgb_curve());
        for n in 0..good.len() {
            _ = Colours::read(&good[..n]);
        }
        assert_eq!(Colours::read(b""), None);
        let mut cmyk = good.clone();
        cmyk[16..20].copy_from_slice(b"CMYK");
        assert_eq!(Colours::read(&cmyk), None);
    }
}
