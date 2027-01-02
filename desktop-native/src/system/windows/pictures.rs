//! Icons the way Windows wants them: as many dots wide as they are on the screen.

use super::with_com;
use std::ptr;
use windows::Win32::Graphics::Imaging::*;
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance};
use windows::Win32::UI::WindowsAndMessaging::{CreateIcon, DestroyIcon, HICON};
use windows::core::{Interface, Result};

/// The icon beside the clock, the same as in the Electron app. Until the website has drawn its own, everything wears it.
pub const BUILT_IN: &[u8] = include_bytes!("../../../pack/windows/tray.png");
/// A red dot, from there as well. It lies on the program's button in the taskbar while something is unread.
pub const UNREAD: &[u8] = include_bytes!("../../../pack/windows/unread.png");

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
    }

    #[test]
    fn windows_takes_it_as_an_icon() {
        for (png, wide) in [(BUILT_IN, 16), (BUILT_IN, 20), (UNREAD, 16), (UNREAD, 32)] {
            assert!(Picture::of(png, wide).unwrap().icon().is_some());
        }
    }
}
