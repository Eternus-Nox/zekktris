//! Icons the way Windows wants them: as many dots wide as they are on the screen.

use super::with_com;
use std::ptr;
use windows::Win32::Graphics::Imaging::*;
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance};
use windows::Win32::UI::WindowsAndMessaging::{CreateIcon, DestroyIcon, HICON};
use windows::core::{Interface, Result};

/// The website's icon in its first colours, for as long as it hasn't drawn one.
pub const BUILT_IN: &[u8] = include_bytes!("../../../pack/icon.png");

const RED: [u8; 3] = [0xff, 0x45, 0x3a];

/// A square. Of each dot it holds red, green, blue, and how much of it can be seen.
pub struct Picture {
    pub wide: u32,
    pub dots: Vec<u8>,
}

impl Picture {
    /// However many dots the PNG has.
    pub fn of(png: &[u8], wide: u32) -> Option<Picture> {
        with_com(|| dots(&frame(png)?, wide)).ok().map(|dots| Picture { wide, dots })
    }

    /// Nothing but a red dot.
    pub fn dot(wide: u32) -> Picture {
        let middle = wide as f32 / 2.0;
        Picture { wide, dots: vec![0; (wide * wide * 4) as usize] }.with_red((middle, middle), middle * 0.8, 0.0)
    }

    /// With a red dot in the upper right corner, and a thin gap around it, so that it stands out from every theme.
    pub fn with_dot(self) -> Picture {
        let wide = self.wide as f32;
        let (radius, gap) = (wide * 0.22, (wide / 16.0).max(1.0));
        self.with_red((wide - radius, radius), radius, gap)
    }

    fn with_red(mut self, middle: (f32, f32), radius: f32, gap: f32) -> Picture {
        let wide = self.wide as usize;
        for (n, dot) in self.dots.chunks_exact_mut(4).enumerate() {
            let (across, down) = ((n % wide) as f32 + 0.5, (n / wide) as f32 + 0.5);
            let far = (across - middle.0).hypot(down - middle.1);
            // How much of this dot lies in a circle: otherwise its edge has steps.
            let inside = |radius: f32| (radius - far + 0.5).clamp(0.0, 1.0);
            if inside(radius) > 0.0 {
                dot[..3].copy_from_slice(&RED);
                dot[3] = (inside(radius) * 255.0) as u8;
            } else if gap > 0.0 {
                dot[3] = (f32::from(dot[3]) * (1.0 - inside(radius + gap))) as u8;
            }
        }
        self
    }

    pub fn icon(&self) -> Option<Icon> {
        let side = self.wide as i32;
        // Windows wants blue first.
        let blue_first: Vec<u8> = self.dots.chunks_exact(4).flat_map(|dot| [dot[2], dot[1], dot[0], dot[3]]).collect();
        // One bit a dot, each row an even number of bytes. What can be seen stands in the dots themselves.
        let mask = vec![0; (self.wide.div_ceil(16) * 2 * self.wide) as usize];
        // SAFETY: both lists are as long as an icon of this size needs them, and Windows makes copies.
        unsafe { CreateIcon(None, side, side, 1, 32, mask.as_ptr(), blue_first.as_ptr()) }.ok().map(Icon)
    }
}

/// One that Windows has drawn. It goes with this value.
pub struct Icon(pub HICON);

impl Drop for Icon {
    fn drop(&mut self) {
        // SAFETY: it was made here, and nobody uses it any more.
        let _ = unsafe { DestroyIcon(self.0) };
    }
}

/// Windows' own reader of pictures.
fn painter() -> Result<IWICImagingFactory> {
    // SAFETY: COM runs on this thread (`with_com`).
    unsafe { CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER) }
}

fn frame(png: &[u8]) -> Result<IWICBitmapSource> {
    // SAFETY: as above. What is made here reads from `png` later, and `of` has it for longer.
    unsafe {
        let painter = painter()?;
        let stream = painter.CreateStream()?;
        stream.InitializeFromMemory(png)?;
        painter.CreateDecoderFromStream(&stream, ptr::null(), WICDecodeMetadataCacheOnDemand)?.GetFrame(0)?.cast()
    }
}

fn dots(picture: &IWICBitmapSource, wide: u32) -> Result<Vec<u8>> {
    let mut dots = vec![0; (wide * wide * 4) as usize];
    // SAFETY: as above, and it writes into `dots`, which is as long as it says.
    unsafe {
        let scaled = painter()?.CreateBitmapScaler()?;
        // While it makes it smaller, a dot that can't be seen mustn't give its colour to those beside it.
        let weighed = WICConvertBitmapSource(&GUID_WICPixelFormat32bppPRGBA, picture)?;
        scaled.Initialize(&weighed, wide, wide, WICBitmapInterpolationModeFant)?;
        WICConvertBitmapSource(&GUID_WICPixelFormat32bppRGBA, &scaled)?.CopyPixels(ptr::null(), wide * 4, &mut dots)?;
    }
    Ok(dots)
}

#[cfg(test)]
mod tests {
    use super::*;

    impl Picture {
        fn at(&self, across: u32, down: u32) -> [u8; 4] {
            let first = ((down * self.wide + across) * 4) as usize;
            self.dots[first..first + 4].try_into().unwrap()
        }
    }

    const BLUE: [u8; 4] = [0, 0, 255, 255];
    const RED_DOT: [u8; 4] = [RED[0], RED[1], RED[2], 255];

    fn blue(wide: u32) -> Picture {
        Picture { wide, dots: BLUE.repeat((wide * wide) as usize) }
    }

    #[test]
    fn a_dot_sits_in_the_upper_right_corner_with_a_gap_around_it() {
        for wide in [16, 20, 24, 32, 48] {
            let it = blue(wide).with_dot();
            let (radius, gap) = (wide as f32 * 0.22, (wide as f32 / 16.0).max(1.0));
            // Straight down from its middle.
            let below = |far: f32| it.at(wide - 1 - radius as u32, (radius + far) as u32);
            assert_eq!(below(0.0), RED_DOT, "{wide}");
            assert!(below(radius + gap / 2.0)[3] < 40, "{wide}");
            assert_eq!(below(radius + gap + 1.0), BLUE, "{wide}");
            assert_eq!([it.at(0, 0), it.at(0, wide - 1), it.at(wide - 1, wide - 1)], [BLUE; 3], "{wide}");
        }
    }

    #[test]
    fn a_dot_alone_is_round() {
        let it = Picture::dot(16);
        assert_eq!(it.at(8, 8), RED_DOT);
        for (across, down) in [(0, 0), (15, 0), (0, 15), (15, 15)] {
            assert_eq!(it.at(across, down)[3], 0);
        }
        let seen: f32 = it.dots.chunks_exact(4).map(|dot| f32::from(dot[3]) / 255.0).sum();
        let circle = 6.4_f32.powi(2) * std::f32::consts::PI;
        assert!((seen / circle - 1.0).abs() < 0.05, "{seen} of {circle}");
    }

    /// Two dots wide and high: a red one, a green one that nobody can see, and two blue ones.
    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x02\0\0\0\x02\x08\x06\0\0\0r\xb6\r$\0\0\0\x14IDATx\xdac\xf8\xcf\xc0\xf0\x1f\x08A\xe0?\x88\xfd\x1f\x008\xd9\x06\xfa\xe3\xd7v\xe1\0\0\0\0IEND\xaeB`\x82";

    #[test]
    fn a_picture_is_read_and_scaled() {
        let as_it_is = Picture::of(PNG, 2).unwrap();
        assert_eq!([as_it_is.at(0, 0), as_it_is.at(0, 1), as_it_is.at(1, 1)], [[255, 0, 0, 255], BLUE, BLUE]);
        assert_eq!(as_it_is.at(1, 0)[3], 0);
        // All four in one. Of the green one it takes nothing but that it can't be seen.
        let [red, green, blue, seen] = Picture::of(PNG, 1).unwrap().at(0, 0);
        assert!(green == 0 && red > 60 && blue > red && (180..200).contains(&seen), "{red} {green} {blue} {seen}");
        assert_eq!(Picture::of(PNG, 20).unwrap().dots.len(), 1_600);
        assert!(Picture::of(&PNG[..40], 16).is_none() && Picture::of(b"", 16).is_none());
        assert!(Picture::of(BUILT_IN, 16).is_some());
    }

    #[test]
    fn windows_takes_it_as_an_icon() {
        assert!(Picture::dot(16).icon().is_some());
        assert!(blue(20).with_dot().icon().is_some());
    }
}
