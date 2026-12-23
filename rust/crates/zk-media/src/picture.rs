//! A picture in memory.

use crate::colour::Colours;
use crate::film::Area;
use crate::shrink::{shrink, to_size};

/// Better left as it is, and why.
#[derive(Debug, PartialEq, Eq)]
pub struct Leave(pub &'static str);

#[derive(Debug, Clone, PartialEq)]
pub struct Picture {
    pub width: usize,
    pub height: usize,
    /// 3 (red, green, blue) or 4 (and how solid it is).
    pub channels: usize,
    pub pixels: Vec<u8>,
    /// How the camera was held (EXIF): 1 is upright, 2 to 8 are not.
    pub turned: u8,
    /// What the numbers mean, if that isn't sRGB.
    pub colours: Option<Colours>,
}

impl Picture {
    /// Ready to be written without anything but its pixels: no side longer
    /// than `side`, turned the right way up, in the colours every screen
    /// expects. Small first, because the rest costs by the pixel.
    pub fn upright(self, side: usize) -> Picture {
        shrink(self, side).finish()
    }

    /// The same for a spot of a certain shape: the middle of the picture, as
    /// large as the spot, or as it is if it is smaller.
    pub fn fit(self, width: usize, height: usize) -> Picture {
        // The spot is upright, the pixels may not be yet.
        let (width, height) = if self.turned >= 5 { (height, width) } else { (width, height) };
        let part = Area::middle(self.width, self.height, width, height);
        let (width, height) = part.within(width, height);
        to_size(self.cut(part), width, height).finish()
    }

    fn cut(mut self, part: Area) -> Picture {
        let c = self.channels;
        let row = part.width * c;
        for y in 0..part.height {
            // Never further back than what is still to be moved.
            let from = ((part.y + y) * self.width + part.x) * c;
            self.pixels.copy_within(from..from + row, y * row);
        }
        self.pixels.truncate(part.height * row);
        Picture { width: part.width, height: part.height, ..self }
    }

    fn finish(mut self) -> Picture {
        if let Some(colours) = self.colours.take() {
            colours.to_srgb(&mut self.pixels, self.channels);
        }
        if self.turned == 1 { self } else { self.turn() }
    }

    fn turn(self) -> Picture {
        let (w, h, c) = (self.width, self.height, self.channels);
        let (width, height) = if self.turned >= 5 { (h, w) } else { (w, h) };
        let mut pixels = Vec::with_capacity(self.pixels.len());
        for y in 0..height {
            for x in 0..width {
                // Where the pixel that belongs here is now.
                let (from_x, from_y) = match self.turned {
                    2 => (w - 1 - x, y),
                    3 => (w - 1 - x, h - 1 - y),
                    4 => (x, h - 1 - y),
                    5 => (y, x),
                    6 => (y, h - 1 - x),
                    7 => (w - 1 - y, h - 1 - x),
                    8 => (w - 1 - y, x),
                    _ => (x, y),
                };
                let at = (from_y * w + from_x) * c;
                pixels.extend_from_slice(&self.pixels[at..at + c]);
            }
        }
        Picture { width, height, pixels, turned: 1, ..self }
    }

    #[cfg(test)]
    pub fn with_alpha(self) -> Picture {
        if self.channels == 4 {
            return self;
        }
        let pixels = self.pixels.as_chunks().0.iter().flat_map(|[r, g, b]| [*r, *g, *b, 255]).collect();
        Picture { channels: 4, pixels, ..self }
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    pub fn plain(width: usize, height: usize, channels: usize, pixels: Vec<u8>) -> Picture {
        assert_eq!(pixels.len(), width * height * channels);
        Picture { width, height, channels, pixels, turned: 1, colours: None }
    }

    /// Something with soft and hard edges. With an alpha channel the left
    /// half can't be seen.
    pub fn scene(width: usize, height: usize, channels: usize) -> Picture {
        let mut pixels = Vec::new();
        for y in 0..height {
            for x in 0..width {
                let (fx, fy) = (x as f32 / width as f32, y as f32 / height as f32);
                let ring = ((fx - 0.6).hypot(fy - 0.5) * 14.0).sin() * 60.0;
                let block = if fx > 0.7 && fy > 0.7 { 90.0 } else { 0.0 };
                pixels.push((fx * 180.0 + block) as u8);
                pixels.push((120.0 + ring) as u8);
                pixels.push((200.0 - fy * 150.0) as u8);
                if channels == 4 {
                    pixels.push(if x < width / 2 { 0 } else { 255 });
                }
            }
        }
        plain(width, height, channels, pixels)
    }

    /// How close two pictures are, in decibels. Above 30 hardly anyone sees a
    /// difference.
    pub fn alike(a: &Picture, b: &Picture) -> f64 {
        assert_eq!((a.width, a.height, a.channels), (b.width, b.height, b.channels));
        let sum: f64 = a.pixels.iter().zip(&b.pixels).map(|(x, y)| (f64::from(*x) - f64::from(*y)).powi(2)).sum();
        10.0 * (65025.0 / (sum / a.pixels.len() as f64).max(1e-9)).log10()
    }

    #[test]
    fn turns_the_right_way_up() {
        // The letter F, as each orientation stores it. All of them show the F.
        let f = ["##", "# ", "##", "# "];
        let stored = [
            (1, vec!["##", "# ", "##", "# "]),
            (2, vec!["##", " #", "##", " #"]),
            (3, vec![" #", "##", " #", "##"]),
            (4, vec!["# ", "##", "# ", "##"]),
            (5, vec!["####", "# # "]),
            (6, vec!["# # ", "####"]),
            (7, vec![" # #", "####"]),
            (8, vec!["####", " # #"]),
        ];
        let make = |rows: &[&str]| {
            let pixels = rows.iter().flat_map(|r| r.bytes()).flat_map(|b| [b, b, b]).collect();
            plain(rows[0].len(), rows.len(), 3, pixels)
        };
        for (turned, rows) in stored {
            let p = Picture { turned, ..make(&rows) }.upright(100);
            assert_eq!(p, make(&f), "orientation {turned}");
        }
    }
}
