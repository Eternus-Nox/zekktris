//! From a picture to a file. `None` when the format can't hold it.

use crate::picture::Picture;
use libwebp_sys::{WebPAnimEncoder, WebPConfig, WebPData, WebPMemoryWriter, WebPPicture};
use std::collections::HashMap;
use std::ptr::null_mut;

/// WebP holds no larger ones.
fn sides(width: usize, height: usize) -> Option<(i32, i32)> {
    let side = |n: usize| i32::try_from(n).ok().filter(|n| (1..=16383).contains(n));
    Some((side(width)?, side(height)?))
}

/// With Google's encoder. Nothing it is given comes from the file as it was.
pub fn webp(p: &Picture, quality: u8) -> Option<Vec<u8>> {
    let (width, height) = sides(p.width, p.height)?;
    assert_eq!(p.pixels.len(), p.width * p.height * p.channels);
    let encode = if p.channels == 4 { libwebp_sys::WebPEncodeRGBA } else { libwebp_sys::WebPEncodeRGB };
    let mut out = null_mut();
    // SAFETY: the buffer holds `height` rows of `stride` bytes, checked above.
    // The function allocates `out` and says how many bytes it wrote there, 0
    // if it failed. They are copied before they are given back.
    unsafe {
        let stride = width * p.channels as i32;
        let n = encode(p.pixels.as_ptr(), width, height, stride, f32::from(quality), &raw mut out);
        let bytes = (n > 0 && !out.is_null()).then(|| std::slice::from_raw_parts(out, n).to_vec());
        libwebp_sys::WebPFree(out.cast());
        bytes
    }
}

/// Slower, for pictures that everyone sees all the time: smaller for the same
/// quality, and with clean edges between strong colours, like gold letters on
/// black.
pub fn careful_webp(p: &Picture, quality: u8) -> Option<Vec<u8>> {
    let mut ours = Ours::new(p)?;
    let mut config = config(quality)?;
    config.method = 6;
    // SAFETY: the writer lives until the encoder is done, and gives its memory
    // back after it was copied.
    unsafe {
        let mut out: WebPMemoryWriter = std::mem::zeroed();
        libwebp_sys::WebPMemoryWriterInit(&raw mut out);
        ours.0.writer = Some(libwebp_sys::WebPMemoryWrite);
        ours.0.custom_ptr = (&raw mut out).cast();
        let done = libwebp_sys::WebPEncode(&raw const config, &raw mut ours.0) != 0;
        let bytes = (done && !out.mem.is_null()).then(|| std::slice::from_raw_parts(out.mem, out.size).to_vec());
        libwebp_sys::WebPMemoryWriterClear(&raw mut out);
        bytes
    }
}

fn config(quality: u8) -> Option<WebPConfig> {
    let mut c = WebPConfig::new().ok()?;
    c.quality = f32::from(quality);
    c.use_sharp_yuv = 1;
    c.thread_level = 1;
    Some(c)
}

/// A picture in the encoder's own memory.
struct Ours(WebPPicture);

impl Ours {
    fn new(p: &Picture) -> Option<Ours> {
        let mut ours = Ours(WebPPicture::new().ok()?);
        (ours.0.width, ours.0.height) = sides(p.width, p.height)?;
        ours.0.use_argb = 1;
        assert_eq!(p.pixels.len(), p.width * p.height * p.channels);
        let import = if p.channels == 4 { libwebp_sys::WebPPictureImportRGBA } else { libwebp_sys::WebPPictureImportRGB };
        // SAFETY: it copies `height` rows of `width` pixels, checked above.
        let done = unsafe { import(&raw mut ours.0, p.pixels.as_ptr(), ours.0.width * p.channels as i32) };
        (done != 0).then_some(ours)
    }
}

impl Drop for Ours {
    fn drop(&mut self) {
        // SAFETY: made by `WebPPicture::new`, which leaves nothing to free
        // until something was imported.
        unsafe { libwebp_sys::WebPPictureFree(&raw mut self.0) }
    }
}

/// A pixel that differs no more than this from what is on the screen stays as
/// it is. Nobody sees it, and it is most of what there is to store.
const UNSEEN: u8 = 2;

/// WebP that moves, one frame after the other.
pub struct Reel {
    encoder: *mut WebPAnimEncoder,
    config: WebPConfig,
    size: (usize, usize),
    /// The last frame as it was given to the encoder.
    shown: Option<Picture>,
    /// When the next frame begins, in milliseconds.
    at: i32,
}

impl Reel {
    /// `plays` is how often; 0 is for ever.
    pub fn new(width: usize, height: usize, plays: u32, quality: u8) -> Option<Reel> {
        let (w, h) = sides(width, height)?;
        // The encoder has a limit like `UNSEEN` of its own, larger at lower
        // qualities. But it forgets what it left out, so a slow fade would
        // stand still. At 100 it is one step, less than ours, and what is
        // stored gets no finer than `qmax`.
        let config = WebPConfig { qmax: i32::from(quality), ..config(100)? };
        // SAFETY: the options are filled in before they are read, and the
        // encoder keeps a copy.
        let encoder = unsafe {
            let mut options = std::mem::zeroed();
            let version = libwebp_sys::WebPGetMuxABIVersion();
            if libwebp_sys::WebPAnimEncoderOptionsInitInternal(&raw mut options, version) == 0 {
                return None;
            }
            options.anim_params.loop_count = i32::from(u16::try_from(plays).unwrap_or(0));
            // Drawings are smaller without loss than with it.
            options.allow_mixed = 1;
            libwebp_sys::WebPAnimEncoderNewInternal(w, h, &raw const options, version)
        };
        (!encoder.is_null()).then_some(Reel { encoder, config, size: (width, height), shown: None, at: 0 })
    }

    pub fn add(&mut self, mut p: Picture, lasts: u32) -> Option<()> {
        assert_eq!((p.width, p.height), self.size);
        if let Some(shown) = self.shown.take().filter(|s| s.channels == p.channels) {
            let c = p.channels;
            for (px, is) in p.pixels.chunks_exact_mut(c).zip(shown.pixels.chunks_exact(c)) {
                let near = (0..3).all(|i| px[i].abs_diff(is[i]) <= UNSEEN) && px[3..] == is[3..];
                if near {
                    px.copy_from_slice(is);
                }
            }
        }
        let mut ours = Ours::new(&p)?;
        self.shown = Some(p);
        // SAFETY: the encoder is ours alone, and copies what it keeps.
        let done = unsafe { libwebp_sys::WebPAnimEncoderAdd(self.encoder, &raw mut ours.0, self.at, &raw const self.config) };
        self.at = self.at.checked_add(i32::try_from(lasts).ok()?)?;
        (done != 0).then_some(())
    }

    pub fn finish(self) -> Option<Vec<u8>> {
        let mut out = WebPData::default();
        // SAFETY: no picture means that the last one ends at this time. The
        // file is copied before its memory is given back.
        unsafe {
            let ended = libwebp_sys::WebPAnimEncoderAdd(self.encoder, null_mut(), self.at, std::ptr::null()) != 0;
            let done = ended && libwebp_sys::WebPAnimEncoderAssemble(self.encoder, &raw mut out) != 0;
            let bytes = (done && !out.bytes.is_null()).then(|| std::slice::from_raw_parts(out.bytes, out.size).to_vec());
            libwebp_sys::WebPDataClear(&mut out);
            bytes
        }
    }
}

impl Drop for Reel {
    fn drop(&mut self) {
        // SAFETY: made in `new`, and nobody else has it.
        unsafe { libwebp_sys::WebPAnimEncoderDelete(self.encoder) }
    }
}

pub fn jpeg(p: &Picture, quality: u8) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut e = jpeg_encoder::Encoder::new(&mut out, quality.max(1));
    e.set_progressive(true);
    e.set_optimized_huffman_tables(true);
    e.set_sampling_factor(jpeg_encoder::SamplingFactor::F_2_2);
    let kind = if p.channels == 4 { jpeg_encoder::ColorType::Rgba } else { jpeg_encoder::ColorType::Rgb };
    e.encode(&p.pixels, p.width.try_into().ok()?, p.height.try_into().ok()?, kind).ok()?;
    Some(out)
}

/// Without loss: with a list of its colours if there are no more than 256.
pub fn png(p: &Picture) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut e = png::Encoder::new(&mut out, p.width.try_into().ok()?, p.height.try_into().ok()?);
    e.set_compression(png::Compression::High);
    let few = colours(p);
    let pixels = if let Some((list, pixels)) = &few {
        e.set_color(png::ColorType::Indexed);
        e.set_palette(list.iter().flat_map(|c| [c[0], c[1], c[2]]).collect::<Vec<_>>());
        if p.channels == 4 {
            e.set_trns(list.iter().map(|c| c[3]).collect::<Vec<_>>());
        }
        // Neighbours in a list have nothing in common that could be left out.
        e.set_filter(png::Filter::NoFilter);
        pixels
    } else {
        e.set_color(if p.channels == 4 { png::ColorType::Rgba } else { png::ColorType::Rgb });
        &p.pixels
    };
    let mut w = e.write_header().ok()?;
    w.write_image_data(pixels).ok()?;
    w.finish().ok()?;
    Some(out)
}

/// Its colours and which of them each pixel has, if they fit in a byte.
fn colours(p: &Picture) -> Option<(Vec<[u8; 4]>, Vec<u8>)> {
    let mut known: HashMap<[u8; 4], u8> = HashMap::new();
    let mut list = Vec::new();
    let mut pixels = Vec::with_capacity(p.width * p.height);
    for px in p.pixels.chunks_exact(p.channels) {
        let colour = [px[0], px[1], px[2], px.get(3).copied().unwrap_or(255)];
        let index = match known.get(&colour) {
            Some(i) => *i,
            None => {
                let i = u8::try_from(list.len()).ok()?;
                known.insert(colour, i);
                list.push(colour);
                i
            }
        };
        pixels.push(index);
    }
    Some((list, pixels))
}
