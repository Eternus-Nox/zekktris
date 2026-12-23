//! From a file to a picture.

use crate::colour::Colours;
use crate::exif::orientation;
use crate::picture::{Leave, Picture};
use std::io::Cursor;
use zune_jpeg::JpegDecoder;
use zune_jpeg::zune_core::bytestream::ZCursor;
use zune_jpeg::zune_core::colorspace::ColorSpace;
use zune_jpeg::zune_core::options::DecoderOptions;

/// The API refuses larger ones when they are uploaded (MAX_INPUT_PIXELS). A
/// small file can claim any size.
const MOST_PIXELS: usize = 100_000_000;

#[derive(Debug, Clone, Copy)]
pub enum Format {
    Jpeg,
    Png,
    WebP,
}

pub struct Read {
    pub format: Format,
    pub picture: Picture,
    /// It has 16 bits for each colour. We keep 8.
    pub finer: bool,
}

/// Going by how the file starts, not by what anyone says it is.
pub fn read(file: &[u8]) -> Result<Read, Leave> {
    let eight_bits = |format, picture| Read { format, picture, finer: false };
    match file {
        [0xff, 0xd8, 0xff, ..] => jpeg(file).map(|p| eight_bits(Format::Jpeg, p)),
        [0x89, b'P', b'N', b'G', 13, 10, 26, 10, ..] => png(file),
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => webp(file).map(|p| eight_bits(Format::WebP, p)),
        _ => Err(Leave("another format")),
    }
}

pub fn check(width: usize, height: usize) -> Result<(usize, usize), Leave> {
    match width.checked_mul(height) {
        Some(1..=MOST_PIXELS) => Ok((width, height)),
        _ => Err(Leave("too many pixels")),
    }
}

pub const DAMAGED: Leave = Leave("can't be read");

fn jpeg(file: &[u8]) -> Result<Picture, Leave> {
    let options = DecoderOptions::default()
        .set_max_width(usize::from(u16::MAX))
        .set_max_height(usize::from(u16::MAX))
        .jpeg_set_out_colorspace(ColorSpace::RGB);
    let mut d = JpegDecoder::new_with_options(ZCursor::new(file), options);
    d.decode_headers().map_err(|_| DAMAGED)?;
    let info = d.info().ok_or(DAMAGED)?;
    let (width, height) = check(usize::from(info.width), usize::from(info.height))?;
    if matches!(d.input_colorspace(), Some(ColorSpace::CMYK | ColorSpace::YCCK)) {
        // How ink looks takes the printer's profile to say. Browsers show it.
        return Err(Leave("colours for print"));
    }
    let pixels = d.decode().map_err(|_| DAMAGED)?;
    if pixels.len() != width * height * 3 {
        return Err(DAMAGED);
    }
    let turned = d.exif().map_or(1, |e| orientation(e));
    let colours = d.icc_profile().and_then(|p| Colours::read(&p));
    Ok(Picture { width, height, channels: 3, pixels, turned, colours })
}

pub fn png_reader(file: &[u8]) -> Result<png::Reader<Cursor<&[u8]>>, Leave> {
    // Room for the rows and for what the file says about itself.
    let mut d = png::Decoder::new_with_limits(Cursor::new(file), png::Limits { bytes: 64 << 20 });
    d.set_transformations(png::Transformations::normalize_to_color8());
    d.read_info().map_err(|_| DAMAGED)
}

/// Grey as red, green and blue. How many numbers a pixel has now, and all of
/// them.
pub fn spread(kind: png::ColorType, raw: Vec<u8>) -> Option<(usize, Vec<u8>)> {
    Some(match kind {
        png::ColorType::Rgb => (3, raw),
        png::ColorType::Rgba => (4, raw),
        png::ColorType::Grayscale => (3, raw.iter().flat_map(|v| [*v; 3]).collect()),
        png::ColorType::GrayscaleAlpha => (4, raw.as_chunks().0.iter().flat_map(|[v, solid]| [*v, *v, *v, *solid]).collect()),
        png::ColorType::Indexed => return None, // was to be expanded
    })
}

fn png(file: &[u8]) -> Result<Read, Leave> {
    let mut r = png_reader(file)?;
    let info = r.info();
    let (width, height) = check(info.width as usize, info.height as usize)?;
    if info.animation_control.is_some_and(|a| a.num_frames > 1) {
        return Err(Leave("it moves"));
    }
    let finer = info.bit_depth == png::BitDepth::Sixteen;
    let turned = info.exif_metadata.as_ref().map_or(1, |e| orientation(e));
    let colours = info.icc_profile.as_ref().and_then(|p| Colours::read(p));
    let mut raw = vec![0; r.output_buffer_size().ok_or(DAMAGED)?];
    let frame = r.next_frame(&mut raw).map_err(|_| DAMAGED)?;
    raw.truncate(frame.buffer_size());
    let (channels, pixels) = spread(frame.color_type, raw).ok_or(DAMAGED)?;
    if pixels.len() != width * height * channels {
        return Err(DAMAGED);
    }
    let picture = Picture { width, height, channels, pixels, turned, colours };
    Ok(Read { format: Format::Png, picture, finer })
}

fn webp(file: &[u8]) -> Result<Picture, Leave> {
    let mut d = image_webp::WebPDecoder::new(Cursor::new(file)).map_err(|_| DAMAGED)?;
    let (width, height) = d.dimensions();
    let (width, height) = check(width as usize, height as usize)?;
    if d.is_animated() {
        return Err(Leave("it moves"));
    }
    d.set_memory_limit(1 << 30);
    let channels = if d.has_alpha() { 4 } else { 3 };
    let turned = d.exif_metadata().ok().flatten().map_or(1, |e| orientation(&e));
    let colours = d.icc_profile().ok().flatten().and_then(|p| Colours::read(&p));
    let mut pixels = vec![0; d.output_buffer_size().ok_or(DAMAGED)?];
    if pixels.len() != width * height * channels {
        return Err(DAMAGED);
    }
    d.read_image(&mut pixels).map_err(|_| DAMAGED)?;
    Ok(Picture { width, height, channels, pixels, turned, colours })
}
