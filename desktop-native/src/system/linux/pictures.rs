//! Icons for the desktop, and small pictures of what somebody can share.

use super::x11::Dots;
use cef::*;

/// The website's icon in its first colours, for as long as it hasn't drawn one.
pub const BUILT_IN: &[u8] = include_bytes!("../../../pack/icon.png");

const RED: [u8; 3] = [0xff, 0x45, 0x3a];

/// As Chromium takes it for a window.
pub fn for_a_window(png: &[u8]) -> Option<Image> {
    let image = image_create()?;
    (image.add_png(1.0, Some(png)) != 0).then_some(image)
}

/// A square. Of each dot it holds red, green, blue, and how much of it can be seen.
#[derive(Clone)]
pub struct Picture {
    pub wide: usize,
    pub dots: Vec<u8>,
}

impl Picture {
    /// Chromium reads it. `None`: it is no PNG, or not a square.
    pub fn of(png: &[u8]) -> Option<Picture> {
        let (mut wide, mut high) = (0, 0);
        let bytes = for_a_window(png)?.as_bitmap(1.0, ColorType::RGBA_8888, AlphaType::POSTMULTIPLIED, Some(&mut wide), Some(&mut high))?;
        let (wide, mut dots) = (usize::try_from(wide).ok()?, vec![0; bytes.size()]);
        bytes.data(Some(&mut dots), 0);
        (wide > 0 && high as usize == wide && dots.len() == wide * wide * 4).then_some(Picture { wide, dots })
    }

    pub fn scaled(&self, wide: usize) -> Picture {
        // What can't be seen mustn't give its colour to the dots beside it.
        let weighed: Vec<u8> = self.dots.chunks_exact(4).flat_map(|dot| dot_times(dot, |colour, seen| colour * seen / 255)).collect();
        let small = shrink(&weighed, (self.wide, self.wide), (wide, wide));
        let dots = small.chunks_exact(4).flat_map(|dot| dot_times(dot, |colour, seen| (colour * 255 / seen.max(1)).min(255))).collect();
        Picture { wide, dots }
    }

    /// With a red dot in the upper right corner, and a thin gap around it, so that it stands out from every theme.
    pub fn with_dot(mut self) -> Picture {
        let wide = self.wide as f32;
        let (radius, gap) = (wide * 0.22, (wide / 16.0).max(1.0));
        for (n, dot) in self.dots.chunks_exact_mut(4).enumerate() {
            let (across, down) = ((n % self.wide) as f32 + 0.5, (n / self.wide) as f32 + 0.5);
            let far = (across - (wide - radius)).hypot(down - radius);
            // How much of this dot lies in a circle: otherwise its edge has steps.
            let inside = |radius: f32| (radius - far + 0.5).clamp(0.0, 1.0);
            if inside(radius) > 0.0 {
                dot[..3].copy_from_slice(&RED);
                dot[3] = (inside(radius) * 255.0) as u8;
            } else {
                dot[3] = (f32::from(dot[3]) * (1.0 - inside(radius + gap))) as u8;
            }
        }
        self
    }
}

fn dot_times(dot: &[u8], how: impl Fn(u32, u32) -> u32) -> [u8; 4] {
    let seen = u32::from(dot[3]);
    let colour = |n: usize| how(dot[n].into(), seen) as u8;
    [colour(0), colour(1), colour(2), dot[3]]
}

/// Each new dot is the middle of all those it takes the place of. `dots` has four bytes for each.
fn shrink(dots: &[u8], (wide, high): (usize, usize), (new_wide, new_high): (usize, usize)) -> Vec<u8> {
    let mut all = Vec::with_capacity(new_wide * new_high * 4);
    let part = |n: usize, new: usize, old: usize| n * old / new..((n + 1) * old).div_ceil(new);
    for row in 0..new_high {
        for column in 0..new_wide {
            let (mut sum, mut count) = ([0_u32; 4], 0);
            for y in part(row, new_high, high) {
                for x in part(column, new_wide, wide) {
                    let dot = &dots[(y * wide + x) * 4..][..4];
                    sum.iter_mut().zip(dot).for_each(|(sum, part)| *sum += u32::from(*part));
                    count += 1;
                }
            }
            all.extend(sum.map(|sum| (sum / count) as u8));
        }
    }
    all
}

/// A picture of a screen or a window, no larger than `most`, as an address for a page. A BMP is nothing but the dots and a
/// head, so nobody has to pack anything.
pub fn address_of(of: &Dots, (wide, high): (usize, usize)) -> Option<String> {
    if of.width == 0 || of.height == 0 {
        return None;
    }
    let scale = (wide as f64 / of.width as f64).min(high as f64 / of.height as f64).min(1.0);
    let side = |long: usize| ((long as f64 * scale) as usize).max(1);
    let (width, height) = (side(of.width), side(of.height));
    let dots = shrink(&of.bytes, (of.width, of.height), (width, height));
    let mut bmp = b"BM".to_vec();
    // The size of the file, nothing, where the dots begin, the size of this head, and that the first row is the top one.
    for number in [54 + dots.len() as i32, 0, 54, 40, width as i32, -(height as i32)] {
        bmp.extend(number.to_le_bytes());
    }
    // One layer, 32 bits for each dot, and nothing that has to be said about the rest.
    bmp.extend([1, 0, 32, 0]);
    bmp.extend([0; 24]);
    bmp.extend(dots);
    Some(format!("data:image/bmp;base64,{}", base64(&bmp)))
}

fn base64(bytes: &[u8]) -> String {
    const LETTERS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut text = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for three in bytes.chunks(3) {
        let number = three.iter().fold(0_u32, |all, byte| all << 8 | u32::from(*byte)) << (8 * (3 - three.len()));
        for n in 0..4 {
            let letter = LETTERS[(number >> (18 - 6 * n) & 63) as usize] as char;
            text.push(if n > three.len() { '=' } else { letter });
        }
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use zekktris_desktop::bridge;

    impl Picture {
        fn at(&self, across: usize, down: usize) -> [u8; 4] {
            self.dots[(down * self.wide + across) * 4..][..4].try_into().unwrap()
        }
    }

    const BLUE: [u8; 4] = [0, 0, 255, 255];
    const RED_DOT: [u8; 4] = [RED[0], RED[1], RED[2], 255];

    #[test]
    fn a_dot_sits_in_the_upper_right_corner_with_a_gap_around_it() {
        for wide in [16, 22, 24, 32, 48] {
            let it = Picture { wide, dots: BLUE.repeat(wide * wide) }.with_dot();
            let (radius, gap) = (wide as f32 * 0.22, (wide as f32 / 16.0).max(1.0));
            // Straight down from its middle.
            let below = |far: f32| it.at(wide - 1 - radius as usize, (radius + far) as usize);
            assert_eq!(below(0.0), RED_DOT, "{wide}");
            assert!(below(radius + gap / 2.0)[3] < 40, "{wide}");
            assert_eq!(below(radius + gap + 1.0), BLUE, "{wide}");
            assert_eq!([it.at(0, 0), it.at(0, wide - 1), it.at(wide - 1, wide - 1)], [BLUE; 3], "{wide}");
        }
    }

    #[test]
    fn what_cant_be_seen_gives_no_colour() {
        // A red dot, a green one that nobody can see, and two blue ones.
        let four = Picture { wide: 2, dots: [[255, 0, 0, 255], [0, 255, 0, 0], BLUE, BLUE].concat() };
        let [red, green, blue, seen] = four.scaled(1).at(0, 0);
        assert!(green == 0 && red > 60 && blue > red && (185..=192).contains(&seen), "{red} {green} {blue} {seen}");
        assert_eq!(four.scaled(2).at(0, 1), BLUE);
    }

    #[test]
    fn a_picture_of_a_window_fits_and_keeps_its_shape() {
        let window = Dots { width: 640, height: 200, bytes: [1, 2, 3, 0].repeat(640 * 200) };
        let address = address_of(&window, (320, 200)).unwrap();
        let bmp = bridge::base64(address.strip_prefix("data:image/bmp;base64,").unwrap()).unwrap();
        let number = |at: usize| i32::from_le_bytes(bmp[at..at + 4].try_into().unwrap());
        assert_eq!((number(18), number(22), bmp.len()), (320, -100, 54 + 320 * 100 * 4));
        assert_eq!((number(2) as usize, &bmp[54..58]), (bmp.len(), &[1, 2, 3, 0][..]));
        // A small one stays small.
        let small = Dots { width: 3, height: 1, bytes: vec![9; 12] };
        assert!(address_of(&small, (320, 200)).unwrap().len() < 130);
        assert_eq!(address_of(&Dots { width: 0, height: 5, bytes: vec![] }, (320, 200)), None);
    }

    #[test]
    fn letters_for_any_bytes() {
        for (bytes, text) in [(&b""[..], ""), (b"M", "TQ=="), (b"Ma", "TWE="), (b"Man", "TWFu"), (&[255; 4], "/////w==")] {
            assert_eq!(base64(bytes), text);
        }
    }
}
