//! Writes `desktop.json`, by which the installed apps learn of a new version (`src/update/`). Only for whoever
//! releases the app, and it runs where the secret key is, never on the server.
//!
//! ```text
//! cargo run --example sign-feed -- new-key <file for the secret key>
//! cargo run --example sign-feed -- <key> <folder> <version> <share> [mac=<file>] [windows=<file>] [--dry-run]
//! ```
//!
//! The folder holds the programs, and the `desktop.json` that is out now, if there is one. `share` is for how many of
//! a hundred computers it is. To send the same version to more of them, give the same files and a higher number.

use serde_json::json;
use std::{env, error::Error, fs, io::Read, io::Write, path::Path};
use zekktris_desktop::update::{self, FILE, Secret, Source, Version};

type Done<T = ()> = Result<T, Box<dyn Error>>;

fn main() {
    let given: Vec<String> = env::args().skip(1).collect();
    let (options, words): (Vec<&str>, Vec<&str>) = given.iter().map(String::as_str).partition(|word| word.starts_with("--"));
    let done = match words[..] {
        ["new-key", file] => new_key(Path::new(file)),
        [key, folder, version, share, ref programs @ ..] if !programs.is_empty() => {
            sign(key, Path::new(folder), version, share, programs, &options)
        }
        _ => Err("say what to do: see the first lines of examples/sign-feed.rs".into()),
    };
    if let Err(why) = done {
        eprintln!("Nothing was written: {why}.");
        std::process::exit(1);
    }
}

fn new_key(file: &Path) -> Done {
    let mut bytes = [0; 32];
    fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    // One that is there is never written over, and only its owner can read it.
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut to = options.open(file)?;
    writeln!(to, "{}", update::to_hex(&bytes))?;
    to.sync_all()?;
    println!("The secret key is in {}. Its other half, for `Source::ours` in src/update/mod.rs:", file.display());
    println!("    {:?},", Secret::new(&bytes).public());
    Ok(())
}

fn sign(key: &str, folder: &Path, version: &str, share: &str, programs: &[&str], options: &[&str]) -> Done {
    let secret = fs::read_to_string(key).map_err(|why| format!("the key can't be read ({why})"))?;
    let secret = Secret::new(&update::from_hex(secret.trim()).ok_or("the key file holds no key")?);
    let mut apps = Source::ours();
    if options.contains(&"--for-a-test") {
        apps.keys = vec![secret.public()];
    } else if !apps.keys.contains(&secret.public()) {
        return Err("no app knows this key, so none would take the update".into());
    }
    let version = Version::read(version).ok_or("the version isn't three numbers")?;
    let share: u8 = share.parse().ok().filter(|share| *share <= 100).ok_or("the share isn't a number up to 100")?;
    let mut text = json!({ "version": version.to_string(), "share": share });
    for program in programs {
        let (system, name) = program.split_once('=').filter(|(system, _)| ["mac", "windows"].contains(system)).ok_or("say mac=<file> or windows=<file>")?;
        text[system] = update::describe(name, open(folder, name)?)?;
    }
    let new = secret.sign(&text.to_string());

    // Read it again the way the apps do.
    let place = folder.join(FILE);
    if place.exists() {
        update::may_follow(&fs::read_to_string(&place)?, &new, &apps.keys)?;
    }
    for program in programs {
        let (system, name) = program.split_once('=').expect("looked at above");
        apps.system = if system == "mac" { "mac" } else { "windows" };
        let offer = apps.newer(&new, Version::default())?.ok_or("the apps don't understand it")?;
        if !offer.is(open(folder, name)?)? {
            return Err(format!("{name} changed while it was read").into());
        }
        println!("{system}: {name}, {} bytes, from {}", offer.size, offer.address);
    }
    println!("version {version}, for {share} of 100");
    if options.contains(&"--dry-run") {
        println!("Only tried: nothing was written.");
        return Ok(());
    }
    // The old one is whole until the new one is.
    let fresh = folder.join(format!("{FILE}.new"));
    fs::write(&fresh, new)?;
    fs::rename(fresh, &place)?;
    println!("Written: {}", place.display());
    Ok(())
}

fn open(folder: &Path, name: &str) -> Done<fs::File> {
    fs::File::open(folder.join(name)).map_err(|why| format!("{name} can't be read ({why})").into())
}
