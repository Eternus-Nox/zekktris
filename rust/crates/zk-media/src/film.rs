//! Pictures that move: GIF, and WebP and PNG with more than one frame.

use crate::Made;
use crate::gif::Gif;
use crate::picture::{Leave, Picture};
use crate::read::{DAMAGED, check, spread};
use crate::shrink::to_size;
use crate::write::Reel;
use image_webp::{LoopCount, WebPDecoder};
use std::io::Cursor;

/// Pixels in all the frames we write together: some five seconds of work on a
/// fast machine, and as much as a phone should have to load.
const MOST_WRITTEN: usize = 60_000_000;
/// The same for the frames we read. A small file can claim any number.
const MOST_READ: usize = 1_500_000_000;

pub struct Frame<'a> {
    /// All of what is seen now, not just what changed.
    pub pixels: &'a [u8],
    /// 3 or 4, as in a `Picture`.
    pub channels: usize,
    /// In milliseconds.
    pub lasts: u32,
}

pub trait Film {
    /// Width, height, and how many frames there are, going by the file.
    fn size(&self) -> (usize, usize, usize);
    /// How often it plays; 0 is for ever.
    fn plays(&self) -> u32;
    fn next(&mut self) -> Option<Frame<'_>>;
}

/// Browsers take a frame that lasts nothing, or next to it, for one that
/// doesn't say how long.
pub fn lasts(ms: u32) -> u32 {
    if ms <= 10 { 100 } else { ms }
}

/// `None` for a picture that isn't of a kind that moves.
pub fn open(file: &[u8]) -> Result<Option<Box<dyn Film + '_>>, Leave> {
    Ok(match file {
        [b'G', b'I', b'F', b'8', b'7' | b'9', b'a', ..] => Some(Box::new(Gif::open(file)?)),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => Webp::open(file)?.map(|f| Box::new(f) as _),
        [0x89, b'P', b'N', b'G', 13, 10, 26, 10, ..] => Png::open(file)?.map(|f| Box::new(f) as _),
        _ => None,
    })
}

/// The first frame, for one that has no other.
pub fn first(film: &mut dyn Film) -> Result<Picture, Leave> {
    let (width, height, _) = film.size();
    let f = film.next().ok_or(DAMAGED)?;
    Ok(Picture { width, height, channels: f.channels, pixels: f.pixels.to_vec(), turned: 1, colours: None })
}

/// Its middle, `width` × `height` at most, as WebP that moves.
pub fn fit(film: &mut dyn Film, width: usize, height: usize, quality: u8) -> Made {
    let (w, h, frames) = film.size();
    let part = Area::middle(w, h, width, height);
    let (width, height) = affordable(w * h * frames, part.within(width, height), frames)?;
    let mut reel = Reel::new(width, height, film.plays(), quality).ok_or(DAMAGED)?;
    while let Some(f) = film.next() {
        let mut pixels = Vec::with_capacity(part.width * part.height * f.channels);
        for row in f.pixels.chunks_exact(w * f.channels).skip(part.y).take(part.height) {
            pixels.extend_from_slice(&row[part.x * f.channels..(part.x + part.width) * f.channels]);
        }
        let p = Picture { width: part.width, height: part.height, channels: f.channels, pixels, turned: 1, colours: None };
        reel.add(to_size(p, width, height), f.lasts).ok_or(DAMAGED)?;
    }
    Ok((width, height, reel.finish().ok_or(DAMAGED)?))
}

/// A long one gets smaller, down to half as wide, rather than shorter.
fn affordable(read: usize, (width, height): (usize, usize), frames: usize) -> Result<(usize, usize), Leave> {
    let less = ((MOST_WRITTEN / frames) as f64 / (width * height) as f64).sqrt();
    if read > MOST_READ || less < 0.5 {
        return Err(Leave("too long"));
    }
    let to = |n: usize| if less < 1.0 { ((n as f64 * less) as usize).max(1) } else { n };
    Ok((to(width), to(height)))
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Area {
    pub x: usize,
    pub y: usize,
    pub width: usize,
    pub height: usize,
}

impl Area {
    /// The largest part of a picture that has the shape of `width` × `height`,
    /// from its middle.
    pub fn middle(w: usize, h: usize, width: usize, height: usize) -> Area {
        let of = |a: usize, b: usize, c: usize, most: usize| ((a as f64 * b as f64 / c as f64).round() as usize).clamp(1, most);
        let (wide, high) = if w * height > h * width { (of(h, width, height, w), h) } else { (w, of(w, height, width, h)) };
        Area { x: (w - wide) / 2, y: (h - high) / 2, width: wide, height: high }
    }

    /// Its size in a spot of that shape: as large as the spot, but no larger
    /// than it is.
    pub fn within(&self, width: usize, height: usize) -> (usize, usize) {
        if self.width > width || self.height > height { (width.max(1), height.max(1)) } else { (self.width, self.height) }
    }
}

/// What becomes of a frame's part of the canvas before the next one is drawn.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Then {
    Keep,
    Clear,
    Restore,
}

/// What has been drawn so far. The frames of a GIF or a PNG are often only the
/// part that changed.
pub struct Canvas {
    pub width: usize,
    pub height: usize,
    pixels: Vec<u8>,
    last: (Area, Then),
    /// What was there before the last frame, if that is still needed.
    before: Vec<u8>,
}

impl Canvas {
    pub fn new(width: usize, height: usize) -> Canvas {
        let nothing = Area { x: 0, y: 0, width: 0, height: 0 };
        Canvas { width, height, pixels: vec![0; width * height * 4], last: (nothing, Then::Keep), before: Vec::new() }
    }

    /// Where a row of an area is, as far as it lies on the canvas.
    fn row(&self, area: Area, y: usize) -> std::ops::Range<usize> {
        let y = area.y + y;
        if y >= self.height || area.x >= self.width {
            return 0..0;
        }
        let start = (y * self.width + area.x) * 4;
        start..start + area.width.min(self.width - area.x) * 4
    }

    /// To be called before a frame is drawn.
    pub fn begin(&mut self, area: Area, then: Then) {
        let (last, what) = std::mem::replace(&mut self.last, (area, then));
        let mut before = std::mem::take(&mut self.before);
        let mut at = 0;
        for y in 0..last.height {
            let row = self.row(last, y);
            match what {
                Then::Keep => break,
                Then::Clear => self.pixels[row].fill(0),
                Then::Restore => {
                    let n = row.len();
                    self.pixels[row].copy_from_slice(&before[at..at + n]);
                    at += n;
                }
            }
        }
        before.clear();
        if then == Then::Restore {
            for y in 0..area.height {
                before.extend_from_slice(&self.pixels[self.row(area, y)]);
            }
        }
        self.before = before;
    }

    /// One row of the frame. `None` leaves what is there.
    pub fn draw(&mut self, area: Area, y: usize, row: impl Iterator<Item = Option<[u8; 4]>>) {
        let to = self.row(area, y);
        for (to, px) in self.pixels[to].as_chunks_mut::<4>().0.iter_mut().zip(row) {
            if let Some(px) = px {
                *to = px;
            }
        }
    }

    pub fn frame(&self, lasts: u32) -> Frame<'_> {
        Frame { pixels: &self.pixels, channels: 4, lasts }
    }
}

struct Webp<'a> {
    file: WebPDecoder<Cursor<&'a [u8]>>,
    size: (usize, usize, usize),
    left: usize,
    pixels: Vec<u8>,
}

impl<'a> Webp<'a> {
    fn open(file: &'a [u8]) -> Result<Option<Webp<'a>>, Leave> {
        let mut d = WebPDecoder::new(Cursor::new(file)).map_err(|_| DAMAGED)?;
        if !d.is_animated() {
            return Ok(None);
        }
        d.set_memory_limit(1 << 30);
        let (width, height) = d.dimensions();
        let (width, height) = check(width as usize, height as usize)?;
        let left = d.num_frames() as usize;
        if left == 0 {
            return Err(DAMAGED);
        }
        let pixels = vec![0; d.output_buffer_size().ok_or(DAMAGED)?];
        Ok(Some(Webp { file: d, size: (width, height, left), left, pixels }))
    }
}

impl Film for Webp<'_> {
    fn size(&self) -> (usize, usize, usize) {
        self.size
    }

    fn plays(&self) -> u32 {
        match self.file.loop_count() {
            LoopCount::Forever => 0,
            LoopCount::Times(n) => u32::from(n.get()),
        }
    }

    fn next(&mut self) -> Option<Frame<'_>> {
        self.left = self.left.checked_sub(1)?;
        let ms = self.file.read_frame(&mut self.pixels).ok()?;
        let channels = if self.file.has_alpha() { 4 } else { 3 };
        Some(Frame { pixels: &self.pixels, channels, lasts: lasts(ms) })
    }
}

struct Png<'a> {
    file: png::Reader<Cursor<&'a [u8]>>,
    raw: Vec<u8>,
    canvas: Canvas,
    frames: usize,
    plays: u32,
    left: usize,
}

impl<'a> Png<'a> {
    fn open(file: &'a [u8]) -> Result<Option<Png<'a>>, Leave> {
        let mut r = crate::read::png_reader(file)?;
        let info = r.info();
        let (width, height) = (info.width as usize, info.height as usize);
        let Some(film) = info.animation_control.filter(|a| a.num_frames > 1) else { return Ok(None) };
        check(width, height)?;
        let on_its_own = info.frame_control.is_none();
        let mut raw = vec![0; r.output_buffer_size().ok_or(DAMAGED)?];
        if on_its_own {
            // For programs that don't know about frames. It isn't one of them.
            r.next_frame(&mut raw).map_err(|_| DAMAGED)?;
        }
        let frames = film.num_frames as usize;
        Ok(Some(Png { file: r, raw, canvas: Canvas::new(width, height), frames, plays: film.num_plays, left: frames }))
    }
}

impl Film for Png<'_> {
    fn size(&self) -> (usize, usize, usize) {
        (self.canvas.width, self.canvas.height, self.frames)
    }

    fn plays(&self) -> u32 {
        self.plays
    }

    fn next(&mut self) -> Option<Frame<'_>> {
        self.left = self.left.checked_sub(1)?;
        let read = self.file.next_frame(&mut self.raw).ok()?;
        let f = *self.file.info().frame_control()?;
        let [x, y, width, height] = [f.x_offset, f.y_offset, f.width, f.height].map(|n| n as usize);
        let area = Area { x, y, width, height };
        let (channels, pixels) = spread(read.color_type, self.raw[..read.buffer_size()].to_vec())?;
        self.canvas.begin(area, match f.dispose_op {
            png::DisposeOp::None => Then::Keep,
            png::DisposeOp::Background => Then::Clear,
            // There is nothing before the first one.
            png::DisposeOp::Previous if self.left + 1 == self.frames => Then::Clear,
            png::DisposeOp::Previous => Then::Restore,
        });
        let over = f.blend_op == png::BlendOp::Over;
        for (y, row) in pixels.chunks_exact(width * channels).enumerate() {
            let under: Vec<[u8; 4]> = if over { self.canvas.pixels[self.canvas.row(area, y)].as_chunks().0.to_vec() } else { Vec::new() };
            self.canvas.draw(area, y, row.chunks_exact(channels).enumerate().map(|(x, px)| {
                let px = [px[0], px[1], px[2], px.get(3).copied().unwrap_or(255)];
                Some(if over { blend(px, *under.get(x)?) } else { px })
            }));
        }
        let per = if f.delay_den == 0 { 100 } else { u32::from(f.delay_den) };
        Some(self.canvas.frame(lasts(u32::from(f.delay_num) * 1000 / per)))
    }
}

/// One see-through colour in front of another.
fn blend(px: [u8; 4], under: [u8; 4]) -> [u8; 4] {
    let (a, b) = (u32::from(px[3]), u32::from(under[3]));
    if a == 255 || b == 0 {
        return px;
    }
    // In 255ths of 255ths.
    let behind = b * (255 - a);
    let solid = a * 255 + behind;
    if solid == 0 {
        return [0; 4];
    }
    let mix = |i: usize| ((u32::from(px[i]) * a * 255 + u32::from(under[i]) * behind + solid / 2) / solid) as u8;
    [mix(0), mix(1), mix(2), ((solid + 127) / 255) as u8]
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::gif::tests::moving;
    use crate::picture::tests::{alike, plain, scene};

    #[test]
    fn finds_the_middle() {
        let middle = |w, h, width, height| {
            let a = Area::middle(w, h, width, height);
            (a.x, a.y, a.width, a.height)
        };
        assert_eq!(middle(1254, 1254, 512, 512), (0, 0, 1254, 1254));
        assert_eq!(middle(1672, 941, 1440, 810), (0, 0, 1672, 941));
        assert_eq!(middle(4000, 3000, 512, 512), (500, 0, 3000, 3000));
        assert_eq!(middle(3000, 4000, 1440, 810), (0, 1156, 3000, 1688));
        assert_eq!(middle(3, 5000, 16, 9), (0, 2499, 3, 2));
        assert_eq!(middle(1, 1, 16, 9), (0, 0, 1, 1));
        // Not made larger, and always the whole spot otherwise.
        assert_eq!(Area::middle(300, 300, 512, 512).within(512, 512), (300, 300));
        assert_eq!(Area::middle(1672, 941, 1440, 810).within(1440, 810), (1440, 810));
        assert_eq!(Area::middle(1441, 810, 1440, 810).within(1440, 810), (1440, 810));
    }

    #[test]
    fn keeps_moving() {
        let file = moving(160, 90, 12);
        let mut film = open(&file).ok().unwrap().unwrap();
        let (w, h, out) = fit(&mut *film, 80, 45, 90).ok().unwrap();
        assert_eq!((w, h), (80, 45));
        let (mut was, mut is) = (open(&file).ok().unwrap().unwrap(), open(&out).ok().unwrap().unwrap());
        assert_eq!((is.size(), is.plays()), ((80, 45, 12), 0));
        while let Some(f) = was.next() {
            let small = to_size(plain(160, 90, 4, f.pixels.to_vec()), 80, 45);
            let g = is.next().unwrap();
            assert_eq!(g.lasts, f.lasts);
            let seen = plain(80, 45, g.channels, g.pixels.to_vec()).with_alpha();
            assert!(alike(&seen, &small) > 26.0, "{}", alike(&seen, &small));
        }
        assert!(is.next().is_none());
        // And from there once more, as the square in its middle.
        let mut film = open(&out).ok().unwrap().unwrap();
        let (w, h, again) = fit(&mut *film, 32, 32, 90).ok().unwrap();
        assert_eq!((w, h), (32, 32));
        assert_eq!(open(&again).ok().unwrap().unwrap().size().2, 12);
    }

    #[test]
    fn follows_a_slow_fade() {
        // The left half gets brighter, hardly from one frame to the next. On
        // the right something always moves.
        let light = |i: usize| (40 + i * 3 / 2) as u8;
        let mut reel = Reel::new(64, 32, 0, 75).unwrap();
        for i in 0..60 {
            let pixels = (0..64 * 32).flat_map(|at| {
                let (x, y) = (at % 64, at / 64);
                let square = x >= 36 + i % 20 && x < 44 + i % 20 && (12..20).contains(&y);
                // Many colours, or the encoder would do without loss anyway.
                if x < 32 { [light(i); 3] } else if square { [250, 40, 40] } else { [x * 4, y * 8, x * y / 9].map(|v| v as u8) }
            });
            reel.add(plain(64, 32, 3, pixels.collect()), 50).unwrap();
        }
        let file = reel.finish().unwrap();
        let mut film = open(&file).ok().unwrap().unwrap();
        for i in 0..60 {
            let f = film.next().unwrap();
            for (x, y) in [(3, 3), (16, 16), (28, 30)] {
                let is = f.pixels[(y * 64 + x) * f.channels];
                assert!(is.abs_diff(light(i)) <= 5, "frame {i}: {is}, not {}", light(i));
            }
        }
    }

    #[test]
    fn a_long_one_gets_smaller_and_a_very_long_one_is_refused() {
        let banner = (960, 540);
        assert_eq!(affordable(1, banner, 100), Ok(banner));
        let (w, h) = affordable(1, banner, 250).unwrap();
        assert!(w < 700 && w * h * 250 <= MOST_WRITTEN && w * h * 254 > MOST_WRITTEN, "{w} {h}");
        assert_eq!(affordable(1, banner, 500), Err(Leave("too long")));
        assert_eq!(affordable(MOST_READ + 1, (5, 5), 2), Err(Leave("too long")));
        assert_eq!(affordable(1, (5, 5), usize::MAX), Err(Leave("too long")));
    }

    fn apng(plays: u32, own: bool, frames: &[(Area, png::DisposeOp, png::BlendOp, [u8; 4])]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut e = png::Encoder::new(&mut out, 4, 1);
        e.set_color(png::ColorType::Rgba);
        e.set_animated(frames.len() as u32, plays).unwrap();
        e.set_sep_def_img(own).unwrap();
        let mut w = e.write_header().unwrap();
        if own {
            w.write_image_data(&[9; 16]).unwrap();
        }
        for (a, then, how, colour) in frames {
            w.set_frame_dimension(a.width as u32, a.height as u32).unwrap();
            w.set_frame_position(a.x as u32, a.y as u32).unwrap();
            w.set_dispose_op(*then).unwrap();
            w.set_blend_op(*how).unwrap();
            w.set_frame_delay(1, 25).unwrap();
            w.write_image_data(&colour.repeat(a.width * a.height)).unwrap();
        }
        w.finish().unwrap();
        out
    }

    pub fn moving_png() -> Vec<u8> {
        use png::{BlendOp::*, DisposeOp};
        let area = |x, width| Area { x, y: 0, width, height: 1 };
        apng(0, false, &[
            (area(0, 4), DisposeOp::None, Source, [255, 0, 0, 255]),
            (area(1, 2), DisposeOp::Previous, Over, [0, 0, 255, 128]),
            (area(3, 1), DisposeOp::Background, Over, [0, 90, 0, 200]),
        ])
    }

    #[test]
    fn reads_a_png_that_moves() {
        use png::{BlendOp::*, DisposeOp};
        let whole = Area { x: 0, y: 0, width: 4, height: 1 };
        let part = |x, width| Area { x, y: 0, width, height: 1 };
        let (red, half) = ([255, 0, 0, 255], [0, 0, 255, 128]);
        for own in [false, true] {
            let file = apng(3, own, &[
                (whole, DisposeOp::None, Source, red),
                (part(1, 2), DisposeOp::Previous, Over, half),
                (part(0, 1), DisposeOp::Background, Source, half),
                (part(3, 1), DisposeOp::None, Over, half),
            ]);
            let mut f = open(&file).ok().unwrap().unwrap();
            assert_eq!((f.size(), f.plays()), ((4, 1, 4), 3));
            let mut next = || f.next().map(|f| (f.pixels.as_chunks::<4>().0.to_vec(), f.lasts)).unwrap();
            let mixed = [127, 0, 128, 255];
            assert_eq!(next(), (vec![red, red, red, red], 40));
            assert_eq!(next().0, [red, mixed, mixed, red]);
            assert_eq!(next().0, [half, red, red, red]);
            assert_eq!(next().0, [[0; 4], red, red, mixed]);
        }
        // One frame is no film.
        assert!(open(&crate::write::png(&scene(5, 5, 3)).unwrap()).ok().unwrap().is_none());
    }

    #[test]
    fn blends_like_light_through_glass() {
        assert_eq!(blend([10, 20, 30, 255], [1, 2, 3, 4]), [10, 20, 30, 255]);
        assert_eq!(blend([10, 20, 30, 0], [1, 2, 3, 200]), [1, 2, 3, 200]);
        assert_eq!(blend([200, 0, 0, 128], [0, 0, 200, 128]), [134, 0, 66, 192]);
    }
}
