//! A newer version on Linux: how it comes here, and how it takes the place of the file that people have started.

use super::start;
use crate::engine;
use std::io::{self, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;
use std::{env, fs};
use zekktris_desktop::update::Version;

/// When nothing comes for this long, nothing comes any more.
const SILENCE: Duration = Duration::from_secs(30);

/// Fetches a file of this size. Not for the main thread.
pub fn fetch(address: &str, to: &Path, size: u64) -> io::Result<()> {
    let (mut file, mut left) = (fs::File::create(to)?, size);
    let answered = engine::ask_for(address, SILENCE, |part| {
        // More is coming than was signed. That is another file, and it may never end.
        let fits = part.len() as u64 <= left;
        left = left.saturating_sub(part.len() as u64);
        fits && file.write_all(part).is_ok()
    });
    match answered {
        Ok((_, 200)) if left == 0 => file.sync_all(),
        Ok((_, status)) => Err(io::Error::other(format!("the server answers {status}, and {left} bytes are missing"))),
        Err(why) => Err(io::Error::other(format!("{why:?}"))),
    }
}

/// Puts the new file in the place of the one that runs, and starts it. It waits until this program has ended.
pub fn take(new: &Path, _: Version) -> io::Result<()> {
    let old = place()?;
    exchange(new, &old)?;
    start(&old, &[crate::UPDATED])
}

/// The one file that everything is in. Linux goes on with what is open, also when something else lies there.
fn place() -> io::Result<PathBuf> {
    let file = env::var_os("APPIMAGE").map(PathBuf::from).filter(|file| file.is_file());
    file.ok_or_else(|| io::Error::other("it doesn't run from one file"))
}

/// Within one folder a file takes the place of another one all at once: there is always a whole one.
fn exchange(new: &Path, old: &Path) -> io::Result<()> {
    let beside = beside(old);
    let ready = || {
        fs::copy(new, &beside)?;
        fs::set_permissions(&beside, fs::Permissions::from_mode(0o755))?;
        fs::File::open(&beside)?.sync_all()?;
        runs_here(&beside)?;
        fs::rename(&beside, old)
    };
    ready().inspect_err(|_| drop(fs::remove_file(&beside)))
}

/// One that can't start on this computer would leave nothing that does.
fn runs_here(program: &Path) -> io::Result<()> {
    let ended = Command::new(program).arg(crate::WORKS).status()?;
    if ended.success() { Ok(()) } else { Err(io::Error::other("it doesn't start on this computer")) }
}

fn beside(file: &Path) -> PathBuf {
    let name = file.file_name().unwrap_or_default().to_string_lossy().into_owned();
    file.with_file_name(format!(".{name}.new"))
}

/// Deletes what an update has left that was broken off.
pub fn tidy() {
    let _ = place().and_then(|file| fs::remove_file(beside(&file)));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let folder = env::temp_dir().join(format!("zekktris-take-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&folder);
        fs::create_dir_all(&folder).unwrap();
        folder
    }

    #[test]
    fn the_new_one_lies_where_the_old_one_was() {
        let folder = folder("good");
        let (old, new) = (folder.join("My Zekktris.AppImage"), folder.join("fetched"));
        fs::write(&old, "old").unwrap();
        fs::write(&new, "#!/bin/sh\n[ \"$1\" = --works ]\n").unwrap();
        exchange(&new, &old).unwrap();
        assert!(fs::read_to_string(&old).unwrap().contains("--works"));
        assert_eq!(fs::metadata(&old).unwrap().permissions().mode() & 0o777, 0o755);
        assert!(!beside(&old).exists() && new.exists());
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn one_that_doesnt_start_here_changes_nothing() {
        let folder = folder("bad");
        let (old, new) = (folder.join("Zekktris.AppImage"), folder.join("fetched"));
        fs::write(&old, "old").unwrap();
        fs::write(&new, "#!/bin/sh\nexit 1\n").unwrap();
        assert!(exchange(&new, &old).is_err());
        assert_eq!(fs::read_to_string(&old).unwrap(), "old");
        assert!(!beside(&old).exists());
        fs::remove_dir_all(folder).unwrap();
    }
}
