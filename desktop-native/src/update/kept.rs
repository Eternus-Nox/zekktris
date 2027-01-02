//! The folder in which a newer version waits until it is taken: the program, and the file that offered it. Only this person
//! may write here, as in the folder of the app itself. Both are looked at again before they are used: a computer that went
//! off in the middle leaves half a file.

use super::{FILE, Offer, Source, Version};
use std::path::{Path, PathBuf};
use std::{fs, io, thread, time::Duration};

/// What can't be deleted at the start is tried again this often, and for so many times.
const AGAIN: Duration = Duration::from_millis(500);
const TIMES: u32 = 60;

pub struct Kept(PathBuf);

impl Kept {
    /// `data`: the folder with what the app stores, in which only this person may write.
    pub fn new(data: &Path) -> Kept {
        Kept(data.join("update"))
    }

    /// Fetches the program of this offer with `fetch`, which gets its address, where to put it, and its size. If that
    /// doesn't work nothing of it stays.
    pub fn fetch(&self, offer: &Offer, fetch: impl Fn(&str, &Path, u64) -> io::Result<()>) -> io::Result<()> {
        self.clear();
        self.bring(offer, fetch).inspect_err(|_| self.clear())
    }

    fn bring(&self, offer: &Offer, fetch: impl Fn(&str, &Path, u64) -> io::Result<()>) -> io::Result<()> {
        fs::create_dir_all(&self.0)?;
        fetch(&offer.address, &self.0.join(&offer.file), offer.size)?;
        self.program(offer)?;
        // Last: without this one nothing waits here.
        fs::write(self.0.join(FILE), &offer.said)
    }

    /// What waits here, if it is whole and newer than the program that runs. Anything else is thrown away.
    pub fn offer(&self, source: &Source, own: Version) -> Option<Offer> {
        let file = fs::read_to_string(self.0.join(FILE)).unwrap_or_default();
        let offer = source.newer(&file, own).ok().flatten().filter(|offer| self.program(offer).is_ok());
        if offer.is_none() {
            self.clear();
            self.clear_later();
        }
        offer
    }

    /// The program of this offer, if it is here and whole.
    pub fn program(&self, offer: &Offer) -> io::Result<PathBuf> {
        let program = self.0.join(&offer.file);
        let is_whole = offer.is(fs::File::open(&program)?)?;
        if is_whole { Ok(program) } else { Err(io::Error::other("it isn't the program that was offered")) }
    }

    pub fn clear(&self) {
        // Most of the time there is none.
        let _ = fs::remove_dir_all(&self.0);
    }

    /// Windows deletes no program that runs. The installer that has just started this one is still about to end.
    fn clear_later(&self) {
        // Only what is here now: something newer may be fetched in the meantime.
        let mut left: Vec<PathBuf> = fs::read_dir(&self.0).into_iter().flatten().flatten().map(|file| file.path()).collect();
        if left.is_empty() {
            return;
        }
        let folder = self.0.clone();
        thread::spawn(move || {
            for _ in 0..TIMES {
                thread::sleep(AGAIN);
                left.retain(|file| fs::remove_file(file).is_err() && file.exists());
                if left.is_empty() {
                    break;
                }
            }
            let _ = fs::remove_dir(folder);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{OWN, PROGRAM, offered, source};
    use super::*;
    use std::env;

    /// A folder of its own for each test.
    fn kept(name: &str) -> Kept {
        let data = env::temp_dir().join(format!("zekktris-kept-{name}-{}", std::process::id()));
        Kept::new(&data)
    }

    fn brings(bytes: &'static [u8]) -> impl Fn(&str, &Path, u64) -> io::Result<()> {
        move |address, to, size| {
            assert_eq!((address, size), ("https://example.com/Zekktris-2.0.1.zip", PROGRAM.len() as u64));
            fs::write(to, bytes)
        }
    }

    #[test]
    fn what_was_fetched_waits_for_the_next_start() {
        let kept = kept("waits");
        assert_eq!(kept.offer(&source(), OWN), None);
        let offer = offered();
        kept.fetch(&offer, brings(PROGRAM)).unwrap();
        assert_eq!(kept.offer(&source(), OWN).as_ref(), Some(&offer));
        assert_eq!(fs::read(kept.program(&offer).unwrap()).unwrap(), PROGRAM);
        // And then it runs.
        assert_eq!(kept.offer(&source(), offer.version), None);
        assert!(!kept.0.exists());
    }

    #[test]
    fn another_program_is_never_kept() {
        let kept = kept("other");
        assert!(kept.fetch(&offered(), brings(b"a program?")).is_err());
        assert!(!kept.0.exists());
        let half = |_: &str, to: &Path, _: u64| fs::write(to, "a pro").and(Err(io::Error::other("no network")));
        assert!(kept.fetch(&offered(), half).is_err());
        assert!(!kept.0.exists());
        assert_eq!(kept.offer(&source(), OWN), None);
    }

    /// Lets nobody delete what is in this folder until it is called.
    #[cfg(unix)]
    fn hold(kept: &Kept) -> impl FnOnce() {
        use std::os::unix::fs::PermissionsExt;
        let folder = kept.0.clone();
        let may_write = move |may| fs::set_permissions(&folder, fs::Permissions::from_mode(if may { 0o700 } else { 0o500 })).unwrap();
        may_write(false);
        move || may_write(true)
    }

    #[cfg(windows)]
    fn hold(kept: &Kept) -> impl FnOnce() {
        use std::os::windows::fs::OpenOptionsExt;
        // As a program that runs: others may read it.
        let file = fs::File::options().read(true).share_mode(1).open(kept.0.join("Zekktris-2.0.1.zip")).unwrap();
        move || drop(file)
    }

    #[test]
    fn what_is_still_held_goes_as_soon_as_it_can() {
        let kept = kept("held");
        kept.fetch(&offered(), brings(PROGRAM)).unwrap();
        let let_go = hold(&kept);
        // The new one runs, and the installer hasn't ended yet.
        assert_eq!(kept.offer(&source(), offered().version), None);
        let old = kept.0.join("Zekktris-2.0.1.zip");
        assert!(old.exists());
        let_go();
        // Something newer comes in the meantime.
        let newer = kept.0.join("Zekktris-2.0.2.zip");
        fs::write(&newer, "newer").unwrap();
        let end = std::time::Instant::now() + 10 * AGAIN;
        while old.exists() && std::time::Instant::now() < end {
            thread::sleep(Duration::from_millis(20));
        }
        assert!(!old.exists() && newer.exists());
        kept.clear();
    }

    #[test]
    fn what_is_changed_while_it_waits_is_thrown_away() {
        for (name, changes) in [("zip", "Zekktris-2.0.1.zip"), ("json", FILE)] {
            let kept = kept(name);
            kept.fetch(&offered(), brings(PROGRAM)).unwrap();
            fs::write(kept.0.join(changes), "b program").unwrap();
            assert_eq!(kept.offer(&source(), OWN), None, "{name}");
            assert!(!kept.0.exists());
        }
    }

    #[test]
    fn nothing_of_the_one_before_is_left() {
        let kept = kept("before");
        kept.fetch(&offered(), brings(PROGRAM)).unwrap();
        fs::write(kept.0.join("Zekktris-2.0.0.zip"), "older").unwrap();
        kept.fetch(&offered(), brings(PROGRAM)).unwrap();
        assert_eq!(fs::read_dir(&kept.0).unwrap().count(), 2);
        kept.clear();
    }
}
