//! Writes the files by which the installed apps learn of a new version: `desktop.json` for this app (`src/update/`), and for
//! Windows and Linux also `latest.yml` and `latest-linux.yml`, which the Electron app reads. Only for whoever releases the app.
//!
//! ```text
//! cargo run --example feed -- <folder> <version> <share> [mac=<file>] [windows=<file>] [linux=<file>] [--dry-run]
//! ```
//!
//! The folder holds the programs, and the files that are out now, if there are any. `share` is for how many of a hundred
//! computers it is. To give the same version to more of them, name the same programs and a higher number.

use serde_json::json;
use sha2::{Digest, Sha512};
use std::{env, error::Error, fs, path::Path};
use zekktris_desktop::update::{self, FILE, Source, Version};

type Done<T = ()> = Result<T, Box<dyn Error>>;

/// The systems, and the file that the Electron app reads there. On the Mac it takes nothing but itself.
const SYSTEMS: [(&str, Option<&str>); 3] = [("mac", None), ("windows", Some("latest.yml")), ("linux", Some("latest-linux.yml"))];

/// On an older Linux the new app wouldn't start, because Chromium asks for more than there is. Whoever has one keeps the
/// Electron app, which only knows the version of the kernel. The last ones that are too old, like Ubuntu 20.04, have up to 5.15.
const OLDEST_LINUX: &str = "minimumSystemVersion: 5.16.0\n";

fn main() {
    let given: Vec<String> = env::args().skip(1).collect();
    let (options, words): (Vec<&str>, Vec<&str>) = given.iter().map(String::as_str).partition(|word| word.starts_with("--"));
    let done = match words[..] {
        [folder, version, share, ref programs @ ..] if !programs.is_empty() => {
            write(Path::new(folder), version, share, programs, options.contains(&"--dry-run"))
        }
        _ => Err("say what to do: see the first lines of examples/feed.rs".into()),
    };
    if let Err(why) = done {
        eprintln!("Nothing was written: {why}.");
        std::process::exit(1);
    }
}

fn write(folder: &Path, version: &str, share: &str, programs: &[&str], only_tried: bool) -> Done {
    let version = Version::read(version).ok_or("the version isn't three numbers")?;
    let share: u8 = share.parse().ok().filter(|share| *share <= 100).ok_or("the share isn't a number up to 100")?;
    let mut says = json!({ "version": version.to_string(), "share": share });
    let mut files = vec![];
    for program in programs {
        let (system, electron, name) = parts(program).ok_or("say mac=<file>, windows=<file> or linux=<file>")?;
        says[system] = update::describe(name, open(folder, name)?)?;
        if let Some(electron) = electron {
            let only = if system == "linux" { OLDEST_LINUX } else { "" };
            files.push((electron, for_electron(version, share, name, &fs::read(folder.join(name))?) + only));
        }
    }
    let new = serde_json::to_string_pretty(&says)? + "\n";

    // Read it again the way the apps do.
    let place = folder.join(FILE);
    if place.exists() {
        update::may_follow(&fs::read_to_string(&place)?, &new)?;
    }
    for program in programs {
        let (system, _, name) = parts(program).expect("looked at above");
        let apps = Source { system, ..Source::ours() };
        let offer = apps.newer(&new, Version::default())?.ok_or("the apps don't understand it")?;
        if !offer.is(open(folder, name)?)? {
            return Err(format!("{name} changed while it was read").into());
        }
        println!("{system}: {name}, {} bytes, from {}", offer.size, offer.address);
    }
    println!("version {version}, for {share} of 100");
    if only_tried {
        println!("Only tried: nothing was written.");
        return Ok(());
    }
    files.push((FILE, new));
    for (name, text) in files {
        // The old one is whole until the new one is.
        let (place, fresh) = (folder.join(name), folder.join(format!("{name}.new")));
        fs::write(&fresh, text)?;
        fs::rename(fresh, &place)?;
        println!("Written: {}", place.display());
    }
    Ok(())
}

/// The system, the file for the Electron app there, and the name of the program.
fn parts(program: &str) -> Option<(&'static str, Option<&'static str>, &str)> {
    let (wanted, name) = program.split_once('=')?;
    SYSTEMS.iter().find(|(system, _)| *system == wanted).map(|(system, electron)| (*system, *electron, name))
}

fn open(folder: &Path, name: &str) -> Done<fs::File> {
    fs::File::open(folder.join(name)).map_err(|why| format!("{name} can't be read ({why})").into())
}

/// As electron-builder writes it.
fn for_electron(version: Version, share: u8, name: &str, program: &[u8]) -> String {
    let (hash, size) = (base64(&Sha512::digest(program)), program.len());
    format!(
        "version: {version}\nfiles:\n  - url: {name}\n    sha512: {hash}\n    size: {size}\npath: {name}\nsha512: {hash}\nstagingPercentage: {share}\n"
    )
}

fn base64(bytes: &[u8]) -> String {
    const SIGNS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut text = String::new();
    for three in bytes.chunks(3) {
        let bits = three.iter().fold(0, |bits, byte| bits << 8 | u32::from(*byte)) << (8 * (3 - three.len()));
        for at in 0..4 {
            text.push(if at <= three.len() { SIGNS[(bits >> (18 - 6 * at) & 63) as usize].into() } else { '=' });
        }
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_is_the_one_everybody_else_writes() {
        // From RFC 4648.
        for (text, is) in [("", ""), ("f", "Zg=="), ("fo", "Zm8="), ("foo", "Zm9v"), ("foob", "Zm9vYg=="), ("fooba", "Zm9vYmE="), ("foobar", "Zm9vYmFy")] {
            assert_eq!(base64(text.as_bytes()), is);
        }
        assert_eq!(base64(&[0xfb, 0xff]), "+/8=");
    }
}
