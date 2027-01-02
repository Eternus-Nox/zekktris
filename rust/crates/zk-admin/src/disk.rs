//! Files that are written anew while others load them, or change them.

use crate::refusal::{Refusal, internal};
use std::fs::{self, File, Metadata};
use std::io::{self, Write as _};
use std::os::unix::fs::MetadataExt as _;
use std::path::Path;
use tokio::task::spawn_blocking;

/// The disk can take its time.
pub async fn on_disk<T: Send + 'static>(work: impl FnOnce() -> io::Result<T> + Send + 'static) -> Result<T, Refusal> {
    spawn_blocking(work).await.map_err(internal)?.map_err(internal)
}

/// Puts at `new` what was made from the file at `old`; that can be the same place.
/// Whoever loads it gets the one or the other, and never half of it. `false`: `old`
/// isn't what it was when it was read.
pub fn replace(old: &Path, was: &Metadata, new: &Path, data: &[u8]) -> io::Result<bool> {
    let which = |about: &Metadata| (about.ino(), about.len(), about.mtime(), about.mtime_nsec());
    if !fs::metadata(old).is_ok_and(|now| which(&now) == which(was)) {
        return Ok(false);
    }
    let half = new.with_file_name(".smaller");
    // All of it is on the disk before it takes the place of the only copy: or
    // a power cut leaves an empty file there.
    let written = File::create(&half).and_then(|mut file| file.write_all(data).and_then(|()| file.sync_all()));
    let done = written.and_then(|()| fs::rename(&half, new));
    if done.is_err() {
        fs::remove_file(half).ok();
    }
    done.map(|()| true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn takes_the_place_only_of_what_it_was_made_from() {
        let folder = std::env::temp_dir().join(zk_core::random::hex());
        fs::create_dir(&folder).unwrap();
        let there = || -> BTreeSet<String> { fs::read_dir(&folder).unwrap().map(|one| one.unwrap().file_name().into_string().unwrap()).collect() };
        let (old, other) = (folder.join("a b.PNG"), folder.join("a b.webp"));
        for (new, both) in [(&old, vec!["a b.PNG"]), (&other, vec!["a b.PNG", "a b.webp"])] {
            fs::write(&old, "large").unwrap();
            let was = fs::metadata(&old).unwrap();
            fs::write(&old, "other").unwrap();
            assert!(!replace(&old, &was, new, b"x").unwrap());
            // The same in every way, but another one.
            fs::rename(&old, folder.join("else.png")).unwrap();
            assert!(!replace(&old, &was, new, b"x").unwrap());
            assert_eq!(there(), ["else.png".to_owned()].into());

            fs::rename(folder.join("else.png"), &old).unwrap();
            let was = fs::metadata(&old).unwrap();
            // It can't be written: nothing of it stays, and the old one does.
            fs::create_dir(folder.join(".smaller")).unwrap();
            assert!(replace(&old, &was, new, b"x").is_err());
            fs::remove_dir(folder.join(".smaller")).unwrap();
            assert_eq!((fs::read(&old).unwrap(), there().len()), (b"other".to_vec(), 1));

            assert!(replace(&old, &was, new, b"x").unwrap());
            assert_eq!(fs::read(new).unwrap(), b"x");
            assert_eq!(there(), both.into_iter().map(String::from).collect());
            fs::remove_file(new).unwrap();
        }
        fs::remove_dir_all(folder).unwrap();
    }
}
