//! A newer version on Windows: how it comes here, and how it takes the place of the app that runs.

use super::{asked, parts, status};
use std::io::{self, Write};
use std::process::Command;
use std::{fs, path::Path};
use zekktris_desktop::update::Version;

/// Fetches a file of this size. WinHTTP gives up when nothing comes for ten seconds. Not for the main thread.
pub fn fetch(address: &str, to: &Path, size: u64) -> io::Result<()> {
    let mut file = fs::File::create(to)?;
    let mut left = size;
    let arrived = asked(address, |request| {
        let good = status(request)? == 200;
        parts(request, |part| {
            // More is coming than was signed. That is another file, and it may never end.
            let fits = part.len() as u64 <= left;
            left = left.saturating_sub(part.len() as u64);
            good && fits && file.write_all(part).is_ok()
        })
    });
    let arrived = arrived.map_err(|why| io::Error::other(format!("{why:?}")))?;
    if arrived && left == 0 { file.sync_all() } else { Err(io::Error::other("it isn't the file that was asked for")) }
}

/// Starts the installer and leaves the rest to it. It waits until this program has ended, exchanges everything, and
/// starts the new one with `--updated`.
pub fn take(installer: &Path, _: Version) -> io::Result<()> {
    Command::new(installer).args(["--updated", "/S", "--force-run"]).spawn().map(drop)
}

/// The installer leaves nothing behind.
pub fn tidy() {}
