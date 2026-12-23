//! Making a picture smaller without making it jagged or blurred.
//!
//! By whole numbers first, taking the average of blocks of pixels, until it is
//! at most about twice as large as it should be. The rest with a Lanczos
//! filter, whose cost grows with every pixel it looks at.

use crate::picture::Picture;

pub fn shrink(p: Picture, side: usize) -> Picture {
    let longest = p.width.max(p.height);
    if longest <= side {
        return p;
    }
    let to = |n: usize| ((n as f64 * side as f64 / longest as f64).round() as usize).max(1);
    let (width, height) = (to(p.width), to(p.height));
    to_size(p, width, height)
}

/// To a size that is no larger, and has about the same shape.
pub fn to_size(p: Picture, width: usize, height: usize) -> Picture {
    if (p.width, p.height) == (width, height) {
        return p;
    }
    let blocks = p.width.max(p.height) / width.max(height) / 2;
    let p = if blocks >= 2 { average(p, blocks) } else { p };
    lanczos(p, width, height)
}

/// Every pixel weighs as much as it is solid, or the colour of what can't be
/// seen would leak into the edges.
fn average(p: Picture, n: usize) -> Picture {
    let (width, height, c) = (p.width.div_ceil(n), p.height.div_ceil(n), p.channels);
    let mut pixels = Vec::with_capacity(width * height * c);
    for y in 0..height {
        let rows = y * n..((y + 1) * n).min(p.height);
        for x in 0..width {
            let columns = x * n * c..((x + 1) * n).min(p.width) * c;
            let count = (rows.len() * columns.len() / c) as u64;
            let mut sum = [0u64; 4];
            for row in rows.clone() {
                let start = row * p.width * c;
                for px in p.pixels[start + columns.start..start + columns.end].chunks_exact(c) {
                    let solid = if c == 4 { u64::from(px[3]) } else { 1 };
                    (0..3).for_each(|i| sum[i] += u64::from(px[i]) * solid);
                    sum[3] += solid;
                }
            }
            let weight = sum[3].max(1);
            pixels.extend(sum[..3].iter().map(|s| ((s + weight / 2) / weight) as u8));
            if c == 4 {
                pixels.push(((sum[3] + count / 2) / count) as u8);
            }
        }
    }
    Picture { width, height, pixels, ..p }
}

/// Which pixels one new pixel is made of, and how much each of them counts.
struct Mix {
    from: usize,
    weights: Vec<f32>,
}

fn mixes(was: usize, becomes: usize) -> Vec<Mix> {
    let scale = was as f32 / becomes as f32;
    let reach = 3.0 * scale;
    let lanczos = |x: f32| {
        if x == 0.0 {
            return 1.0;
        }
        let a = std::f32::consts::PI * x;
        if x.abs() < 3.0 { 3.0 * a.sin() * (a / 3.0).sin() / (a * a) } else { 0.0 }
    };
    (0..becomes)
        .map(|i| {
            let centre = (i as f32 + 0.5) * scale;
            let from = (centre - reach).ceil().max(0.0) as usize;
            let to = ((centre + reach) as usize + 1).min(was);
            let mut weights: Vec<f32> = (from..to).map(|x| lanczos((x as f32 + 0.5 - centre) / scale)).collect();
            let sum: f32 = weights.iter().sum();
            weights.iter_mut().for_each(|w| *w /= sum);
            Mix { from, weights }
        })
        .collect()
}

fn lanczos(p: Picture, width: usize, height: usize) -> Picture {
    let c = p.channels;
    let across = mixes(p.width, width);
    let mut pixels = Vec::with_capacity(width * height * c);
    // One row at a time, so that no second picture is held in memory.
    let mut row = vec![0f32; p.width * c];
    for down in mixes(p.height, height) {
        row.fill(0.0);
        for (i, weight) in down.weights.iter().enumerate() {
            let start = (down.from + i) * p.width * c;
            let source = &p.pixels[start..start + p.width * c];
            if c == 4 {
                for (sum, px) in row.as_chunks_mut::<4>().0.iter_mut().zip(source.as_chunks::<4>().0) {
                    let w = weight * f32::from(px[3]);
                    (0..3).for_each(|i| sum[i] += w * f32::from(px[i]));
                    sum[3] += w;
                }
            } else {
                for (sum, v) in row.iter_mut().zip(source) {
                    *sum += weight * f32::from(*v);
                }
            }
        }
        for mix in &across {
            let mut sum = [0f32; 4];
            for (w, px) in mix.weights.iter().zip(row[mix.from * c..].chunks_exact(c)) {
                (0..c).for_each(|i| sum[i] += w * px[i]);
            }
            let round = |v: f32| (v + 0.5) as u8; // stays within 0 and 255 by itself
            if c == 4 {
                let solid = sum[3].max(0.25);
                pixels.extend(sum[..3].iter().map(|v| round(v / solid)));
                pixels.push(round(sum[3]));
            } else {
                pixels.extend(sum[..3].iter().map(|v| round(*v)));
            }
        }
    }
    Picture { width, height, pixels, ..p }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::picture::tests::{alike, plain, scene};

    #[test]
    fn keeps_the_shape() {
        for (w, h, side, becomes) in [
            (4000, 3000, 1920, (1920, 1440)),
            (3000, 4000, 1920, (1440, 1920)),
            (100, 100, 100, (100, 100)),
            (50, 20, 100, (50, 20)),
            (10_000, 3, 480, (480, 1)),
            (481, 480, 480, (480, 479)),
        ] {
            let p = shrink(plain(w, h, 3, vec![7; w * h * 3]), side);
            assert_eq!((p.width, p.height), becomes);
            // One colour stays that colour, up to the edges.
            assert!(p.pixels.iter().all(|v| *v == 7));
        }
    }

    #[test]
    fn looks_like_the_picture() {
        // Drawn small, or drawn large and made small: the same to the eye.
        for channels in [3, 4] {
            for (w, h) in [(700, 420), (1000, 600), (3000, 1800)] {
                let p = shrink(scene(w, h, channels), 300);
                assert!(alike(&seen(p), &seen(scene(300, 180, channels))) > 27.0, "{w} {channels}");
            }
        }
    }

    /// In front of black: the colour of what can't be seen doesn't count.
    fn seen(p: Picture) -> Picture {
        let mut p = p.with_alpha();
        p.pixels.chunks_exact_mut(4).for_each(|px| {
            let solid = u16::from(px[3]);
            px[..3].iter_mut().for_each(|v| *v = (u16::from(*v) * solid / 255) as u8);
        });
        p
    }

    #[test]
    fn adds_up_huge_blocks() {
        let p = shrink(plain(60_000, 400, 4, vec![255; 60_000 * 400 * 4]), 60);
        assert_eq!((p.width, p.height), (60, 1));
        assert!(p.pixels.iter().all(|v| *v == 255));
    }

    #[test]
    fn does_not_show_what_cannot_be_seen() {
        // Bright green that is fully see-through, next to solid black.
        for (n, side) in [(200, 20), (30, 20)] {
            let pixels = (0..n * n).flat_map(|i| if i % n < n / 2 { [0, 255, 0, 0] } else { [0, 0, 0, 255] }).collect();
            let p = shrink(plain(n, n, 4, pixels), side);
            for px in p.pixels.chunks_exact(4) {
                assert!(px[3] < 8 || px[1] < 8, "green shines through: {px:?}");
            }
        }
    }
}
