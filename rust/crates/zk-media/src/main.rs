//! Makes the pictures people upload smaller.
//!
//! ```text
//! zk-media webp <longest side> <quality>  < picture > "width height\n" + WebP
//! zk-media same <quality>                 < picture > "width height\n" + the same format
//! zk-media fit <width> <height> <quality> <width of one that moves> <its quality>
//! ```
//!
//! `fit` is for a spot of a certain shape, like a profile picture or a banner:
//! the middle of the picture, as WebP. It is the only one that takes pictures
//! that move, and they still do.
//!
//! The API runs it once for each picture and gives it nothing but the bytes: a
//! file made to break a decoder breaks this process, which holds no secrets and
//! ends right after. JPEG, PNG, WebP and GIF are read by Rust code. Only writing WebP
//! is left to Google's C library, which never sees the file, just the pixels.
//!
//! Exit code 3 and a word on stderr: this one is better left as it is (it moves,
//! it is something else, it can't be read). The API keeps the original then, as
//! it does whenever anything goes wrong here.

mod colour;
mod exif;
mod film;
mod gif;
mod picture;
mod read;
mod shrink;
mod write;

use picture::Leave;
use rustix::process::{Resource, Rlimit, setrlimit};
use std::io::{Read, Write};
use std::process::ExitCode;

/// More than the API lets anyone upload.
const MOST_BYTES: u64 = 512 << 20;

fn main() -> ExitCode {
    // A last resort: the picture's size is checked before any of it is read.
    // (macOS doesn't know the first of these.)
    let most = |n| Rlimit { current: Some(n), maximum: Some(n) };
    _ = setrlimit(Resource::As, most(2 << 30));
    _ = setrlimit(Resource::Cpu, most(60));
    // Input, output, errors. Whatever happens in here opens no file and no connection.
    _ = setrlimit(Resource::Nofile, most(3));
    let words: Vec<String> = std::env::args().skip(1).collect();
    let words: Vec<&str> = words.iter().map(String::as_str).collect();
    let mut file = Vec::new();
    if let Err(e) = std::io::stdin().take(MOST_BYTES).read_to_end(&mut file) {
        eprintln!("no input: {e}");
        return ExitCode::FAILURE;
    }
    let made = match words[..] {
        ["webp", side, quality] => match (side.parse(), quality.parse()) {
            (Ok(side), Ok(quality)) if side > 0 && quality <= 100 => webp(&file, side, quality),
            _ => return usage(),
        },
        ["same", quality] => match quality.parse() {
            Ok(quality) if quality <= 100 => same(&file, quality),
            _ => return usage(),
        },
        ["fit", width, height, quality, moving, its_quality] => {
            match (width.parse(), height.parse(), quality.parse(), moving.parse(), its_quality.parse()) {
                (Ok(width), Ok(height), Ok(quality), Ok(moving), Ok(its_quality))
                    if width > 0 && height > 0 && moving > 0 && quality <= 100 && its_quality <= 100 =>
                {
                    fit(&file, width, height, quality, moving, its_quality)
                }
                _ => return usage(),
            }
        }
        _ => return usage(),
    };
    match made {
        Ok((width, height, bytes)) => {
            let mut out = std::io::stdout().lock();
            let sent = writeln!(out, "{width} {height}").and_then(|()| out.write_all(&bytes));
            if sent.is_ok() { ExitCode::SUCCESS } else { ExitCode::FAILURE }
        }
        Err(Leave(why)) => {
            eprintln!("{why}");
            ExitCode::from(3)
        }
    }
}

fn usage() -> ExitCode {
    eprintln!("zk-media webp <longest side> <quality> | same <quality> | fit <width> <height> <quality> <moving width> <quality>");
    ExitCode::from(2)
}

type Made = Result<(usize, usize, Vec<u8>), Leave>;

fn webp(file: &[u8], side: usize, quality: u8) -> Made {
    let p = read::read(file)?.picture.upright(side);
    let bytes = write::webp(&p, quality).ok_or(Leave("too large for WebP"))?;
    Ok((p.width, p.height, bytes))
}

fn same(file: &[u8], quality: u8) -> Made {
    let was = read::read(file)?;
    if was.finer {
        return Err(Leave("finer than we write"));
    }
    let p = was.picture.upright(usize::MAX);
    let bytes = match was.format {
        read::Format::WebP => write::webp(&p, quality),
        read::Format::Jpeg => write::jpeg(&p, quality),
        read::Format::Png => write::png(&p),
    };
    Ok((p.width, p.height, bytes.ok_or(Leave("can't be written"))?))
}

fn fit(file: &[u8], width: usize, height: usize, quality: u8, moving: usize, its_quality: u8) -> Made {
    let picture = match film::open(file)? {
        Some(mut film) if film.size().2 > 1 => {
            let (w, h, _) = film.size();
            let made = film::fit(&mut *film, moving, (moving * height).div_ceil(width), its_quality)?;
            // It fits already, and was packed better.
            let kept = (made.0, made.1) == (w, h) && made.2.len() >= file.len();
            return if kept { Err(Leave("smaller as it is")) } else { Ok(made) };
        }
        Some(mut film) => film::first(&mut *film)?,
        None => read::read(file)?.picture,
    };
    let p = picture.fit(width, height);
    let bytes = write::careful_webp(&p, quality).ok_or(Leave("too large for WebP"))?;
    Ok((p.width, p.height, bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::picture::tests::{alike, scene};
    use proptest::prelude::*;

    #[test]
    fn makes_a_smaller_webp() {
        let p = scene(900, 600, 3);
        let file = write::jpeg(&p, 95).unwrap();
        let (w, h, bytes) = webp(&file, 300, 80).ok().unwrap();
        assert_eq!((w, h), (300, 200));
        let back = read::read(&bytes).ok().unwrap();
        assert_eq!((back.picture.width, back.picture.height), (300, 200));
        assert!(alike(&back.picture, &scene(900, 600, 3).upright(300)) > 30.0);
        // Not made larger.
        assert_eq!(webp(&file, 5000, 80).map(|m| (m.0, m.1)).ok(), Some((900, 600)));
    }

    #[test]
    fn keeps_what_is_transparent() {
        let p = scene(200, 100, 4);
        let file = write::png(&p).unwrap();
        let (_, _, bytes) = webp(&file, 100, 90).ok().unwrap();
        let back = read::read(&bytes).ok().unwrap().picture;
        assert_eq!(back.channels, 4);
        // The left half of the scene is see-through.
        let alpha = |x: usize| back.pixels[(25 * back.width + x) * 4 + 3];
        assert!(alpha(10) < 5 && alpha(90) > 250);
    }

    #[test]
    fn writes_the_same_format_again() {
        for channels in [3, 4] {
            let p = scene(320, 200, channels);
            let png = write::png(&p).unwrap();
            let again = same(&png, 75).ok().unwrap();
            // Without loss, whatever the quality.
            assert_eq!(read::read(&again.2).ok().unwrap().picture.with_alpha(), scene(320, 200, channels).with_alpha());
        }
        let jpeg = write::jpeg(&scene(320, 200, 3), 95).unwrap();
        let again = same(&jpeg, 75).ok().unwrap().2;
        assert!(again.len() < jpeg.len());
        assert!(matches!(read::read(&again).ok().unwrap().format, read::Format::Jpeg));
    }

    fn some_files() -> Vec<Vec<u8>> {
        let (rgb, rgba) = (scene(64, 48, 3), scene(64, 48, 4));
        vec![
            write::jpeg(&rgb, 80).unwrap(),
            write::png(&rgba).unwrap(),
            write::webp(&rgb, 80).unwrap(),
            write::webp(&rgba, 80).unwrap(),
        ]
    }

    #[test]
    fn fits_a_picture_to_its_spot() {
        let file = write::png(&scene(300, 200, 3)).unwrap();
        for ((width, height), becomes) in [((100, 100), (100, 100)), ((160, 90), (160, 90)), ((1600, 900), (300, 169))] {
            let (w, h, bytes) = fit(&file, width, height, 90, 50, 75).ok().unwrap();
            assert_eq!((w, h), becomes);
            let back = read::read(&bytes).ok().unwrap().picture;
            assert!(alike(&back, &scene(300, 200, 3).fit(width, height)) > 32.0);
        }
        // Lying on its side: the spot is meant for the picture as it is shown.
        let mut p = scene(300, 200, 3);
        p.turned = 6;
        let p = p.fit(100, 50);
        assert_eq!((p.width, p.height), (100, 50));
    }

    #[test]
    fn a_gif_of_one_frame_stands_still() {
        let one = gif::tests::moving(60, 40, 1);
        let (w, h, bytes) = fit(&one, 30, 30, 90, 20, 75).ok().unwrap();
        assert_eq!((w, h), (30, 30));
        assert!(film::open(&bytes).ok().unwrap().is_none());
        // And one that moves gets the size of those.
        let (w, h, bytes) = fit(&gif::tests::moving(60, 40, 5), 30, 30, 90, 20, 75).ok().unwrap();
        assert_eq!((w, h), (20, 20));
        assert_eq!(film::open(&bytes).ok().unwrap().unwrap().size().2, 5);
    }

    fn moving_files() -> Vec<Vec<u8>> {
        let gif = gif::tests::moving(48, 32, 6);
        let webp = film::fit(&mut *film::open(&gif).ok().unwrap().unwrap(), 48, 32, 80).ok().unwrap().2;
        vec![gif, webp, film::tests::moving_png()]
    }

    proptest! {
        #![proptest_config(ProptestConfig { cases: 3000, ..ProptestConfig::default() })]
        /// Whatever the file: an answer, no crash.
        #[test]
        fn survives_damaged_files(which in 0usize..4, cuts in prop::collection::vec((any::<prop::sample::Index>(), any::<u8>()), 0..12), end in any::<prop::sample::Index>(), shorten in any::<bool>()) {
            let mut file = some_files().swap_remove(which);
            for (at, byte) in cuts {
                let at = at.index(file.len());
                file[at] = byte;
            }
            if shorten {
                file.truncate(end.index(file.len()) + 1);
            }
            _ = webp(&file, 32, 80);
            _ = same(&file, 75);
        }

        #[test]
        fn survives_damaged_films(which in 0usize..3, cuts in prop::collection::vec((any::<prop::sample::Index>(), any::<u8>()), 0..8), end in any::<prop::sample::Index>(), shorten in any::<bool>()) {
            let mut file = moving_files().swap_remove(which);
            for (at, byte) in cuts {
                // Not the size: a large one is no damage, it just takes long.
                let at = at.index(file.len());
                if !(6..10).contains(&at) && !(16..30).contains(&at) {
                    file[at] = byte;
                }
            }
            if shorten {
                file.truncate(end.index(file.len()) + 1);
            }
            if let Ok((w, h, bytes)) = fit(&file, 40, 30, 80, 20, 75) {
                prop_assert!(w > 0 && h > 0);
                let still = film::open(&bytes).ok().unwrap().is_none();
                prop_assert!(!still || read::read(&bytes).is_ok());
            }
            _ = webp(&file, 32, 80);
        }

        #[test]
        fn survives_noise(start in 0usize..4, noise in prop::collection::vec(any::<u8>(), 0..400)) {
            let mut file = some_files().swap_remove(start);
            file.truncate(20);
            file.extend(noise);
            _ = webp(&file, 32, 80);
        }
    }
}
